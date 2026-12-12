// Round-11 self-audit (2026-12-13) regression locks. ASCII-only to avoid encoding drift.
//
// The three headers `{X-Loomy-Request-Purpose, InvokeOrigin, loomy-version}` and the
// Electron traceparent/ChatId/MsgId/TurnId set are protocol alignment with the official
// 0.9.39 client (docs/internals.md, AGENTS.md pit #19): they must keep being sent, and a
// slow upstream is NOT fixed by dropping them. What IS a real defect is the retry path
// inheriting a dead host proxy -- see C1 below.
import test from "node:test"
import assert from "node:assert/strict"

const SESSION = "c".repeat(32)
const URL = "https://loomyad.xunfei.cn/api/v1/chat/completions"
const BODY = JSON.stringify({ model: "deepseek-v4.1-flash-1017", messages: [{ role: "user", content: "hi" }], stream: false })
const okJson = () => new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
  status: 200, headers: { "content-type": "application/json" },
})

const call = async (fetcher) => {
  const { chatFetch } = await import("../src/chat.mjs?r11=1")
  return chatFetch({
    input: URL,
    init: { method: "POST", headers: {}, body: BODY },
    credential: { session: SESSION }, session: SESSION, usageValue: null, dedupe: false, fetcher,
  })
}

// -- C1: connection-layer retry must escape a dead host proxy, not inherit it ----------
// Before the fix, `proxy: connRetries > 0 ? proxyRetry : undefined` left the field
// undefined when LOOMY_PROXY was unset, so the retry went straight back through the
// host's (dead) outbound proxy. 2026-12-12 00:23-00:28 produced 114 real records of
// `proxyconnect tcp: dial tcp 127.0.0.1:7897: connection refused`, every one of them a
// hard 502 for the caller. The retry exists precisely to dodge that, so it must pin
// `proxy: ""` (the host's own "direct" spelling) when no LOOMY_PROXY is configured.
test("C1 retry after ECONNREFUSED pins proxy:'' (direct) when LOOMY_PROXY is unset", async () => {
  delete process.env.LOOMY_PROXY
  const seen = []
  let n = 0
  const fetcher = async (_url, init) => {
    seen.push(Object.prototype.hasOwnProperty.call(init, "proxy") ? init.proxy : "<absent>")
    n += 1
    if (n === 1) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } })
    return okJson()
  }
  const res = await call(fetcher)
  assert.equal(res.status, 200, "retry must recover")
  assert.equal(seen.length, 2, "exactly one retry")
  assert.equal(seen[0], "<absent>", "first attempt leaves proxy to the host")
  assert.equal(seen[1], "", "retry pins explicit direct, never the dead host proxy")
})

test("C2 retry uses LOOMY_PROXY when the user configured one", async () => {
  process.env.LOOMY_PROXY = "http://127.0.0.1:7890"
  try {
    const seen = []
    let n = 0
    const fetcher = async (_url, init) => {
      seen.push(init.proxy)
      n += 1
      if (n === 1) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } })
      return okJson()
    }
    const res = await call(fetcher)
    assert.equal(res.status, 200)
    assert.equal(seen[1], "http://127.0.0.1:7890", "an explicitly configured proxy wins over direct")
  } finally {
    delete process.env.LOOMY_PROXY
  }
})

test("C3 a write endpoint is not retried on ECONNRESET (would double-bill)", async () => {
  delete process.env.LOOMY_PROXY
  let n = 0
  const fetcher = async () => {
    n += 1
    throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } })
  }
  const res = await call(fetcher)
  assert.equal(n, 1, "ECONNRESET may arrive after the upstream billed it")
  assert.equal(res.status, 503, "still surfaces as retryable, not a hard 502")
})

// -- C4: protocol alignment must survive. Dropping these headers is not a latency fix. --
test("C4 the official 0.9.39 tracing set is still sent on /chat/completions", async () => {
  let headers
  const fetcher = async (_url, init) => { headers = init.headers; return okJson() }
  await call(fetcher)
  const h = headers instanceof Headers ? headers : new Headers(headers)
  assert.match(h.get("traceparent") ?? "", /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/, "W3C traceparent")
  assert.ok(h.get("ChatId"), "ChatId")
  assert.ok(h.get("MsgId"), "MsgId")
  assert.ok(h.get("TurnId"), "TurnId")
  assert.equal(h.get("X-Loomy-Request-Purpose"), "chat.message", "purpose")
  assert.equal(h.get("InvokeOrigin"), "user", "invoke origin")
  assert.equal(h.get("loomy-version"), "0.9.39", "client version")
  assert.equal(h.get("user-agent"), "Loomy|Desktop|Electron|macOS", "official UA (pit #17)")
})
