// Round-11 (c): a hung error body must not eat the whole request.
//
// `peekErrorText` used to be `await response.clone().text()` -- it read the body to
// completion and only then sliced by LENGTH. A 429/503 whose body dribbles or never
// closes therefore hung until `CHAT_TIMEOUT_MS` (300s), which is outside both the
// first-byte watchdog and the 2xx SSE watchdog. The fix reads through the stream with
// an idle cap (LOOMY_ERROR_PEEK_MS, default 10s) and cancels as soon as it has enough.
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

process.env.LOOMY_BUSY_DELAYS = "1,1,1"
process.env.LOOMY_BUSY_BUDGET_MS = "50"
process.env.LOOMY_BUSY_MAX_WAIT_MS = "50"
process.env.LOOMY_ERROR_PEEK_MS = "120" // 把 10s 空闲上限压到 120ms，用例才跑得快
process.env.LOOMY_PEEK_TEST_CAP = "256" // 测试专用：把 256KiB 阈值压小

const URL_ = "https://loomyad.xunfei.cn/api/v1/chat/completions"
const SESSION = "d".repeat(32)
const BODY = JSON.stringify({ model: "deepseek-v4.1-flash-1017", messages: [{ role: "user", content: "hi" }] })

const { chatFetch, _peekErrorTextForTest } = await import("../src/chat.mjs?r11c=4")

const call = (fetcher) => chatFetch({
  input: URL_, init: { method: "POST", headers: {}, body: BODY },
  credential: { session: SESSION }, session: SESSION, usageValue: null, dedupe: false, fetcher,
})

/** 只吐一片就再也不结束的流（模拟上游把错误体挂在半空）。 */
const stalledBody = (firstChunk) => {
  let sent = false
  return new ReadableStream({
    pull(controller) {
      if (!sent) {
        sent = true
        controller.enqueue(new TextEncoder().encode(firstChunk))
        return
      }
      return new Promise(() => {}) // 永不 settle
    },
  })
}

/** 无尽流：一直有数据，用来验证按量截断后立刻 cancel。 */
const endlessBody = () => {
  let n = 0
  return new ReadableStream({
    pull(controller) {
      controller.enqueue(new TextEncoder().encode("x".repeat(4096)))
      if (++n > 10_000) controller.close()
    },
  })
}

test("D1 a 429 whose body never closes still settles fast (idle cap)", async () => {
  const started = Date.now()
  const fetcher = async () => new Response(stalledBody('{"error":{"message":"模型服务当前繁忙，请稍候"}'), {
    status: 429, headers: { "content-type": "application/json" },
  })
  const res = await call(fetcher)
  const ms = Date.now() - started
  assert.ok(ms < 5_000, `必须远早于 300s 收手（实际 ${ms}ms）`)
  assert.ok(res.status >= 400, "仍然是一个失败响应")
  // 已经读到的第一片仍然要参与分类：忙 → 503
  assert.equal(res.status, 503, "读到的那部分足以判「忙」，走 503 交回宿主")
})

test("D2 an oversized error body is read only up to the cap, then cancelled", async () => {
  let cancelled = false
  let pulls = 0
  // ⚠ 直接测 peekErrorText，不经过 Response.clone()：clone 会 tee，另一支仍会把
  //   源拉完，cancel 标记落在 tee 的另一侧（技能 X 章的 WHATWG tee 陷阱）。
  //   这里模拟的正是 peekErrorText 自己拿到的那个支流。
  const body = new ReadableStream({
    pull(controller) {
      if (pulls++ >= 8) { controller.close(); return }
      controller.enqueue(new TextEncoder().encode("y".repeat(4096)))
    },
    cancel() { cancelled = true },
  })
  const started = Date.now()
  const text = await _peekErrorTextForTest(body)
  const ms = Date.now() - started
  assert.ok(ms < 5_000, `超大错误体不许拖住请求（实际 ${ms}ms）`)
  assert.equal(text.length, 256, "严格截到测试阈值")
  await new Promise((resolve) => setTimeout(resolve, 0)) // cancel 回调异步派发
  assert.equal(cancelled, true, "到量后必须 cancel 当前 reader")
  assert.ok(pulls < 8, `不应把整份体拉完（pulls=${pulls}）`)
})

test("D3 a normal small error body is still classified exactly as before", async () => {
  const fetcher = async () => new Response(JSON.stringify({ error: { message: "积分余额不足，请获取积分后再试" } }), {
    status: 429, headers: { "content-type": "application/json" },
  })
  const res = await call(fetcher)
  const body = await res.json()
  assert.equal(res.status, 429, "没钱 = 账号级限流，保持 429")
  assert.match(body.error.message, /积分余额不足/, "上游原文保留")
})

// 静态守门：空闲上限的计时器一旦被 unref，遇上看门狗这类「唯一等待物就是定时器」的场景
// 会永不触发（宿主里静默失效，node --test 里表现为 cancelledByParent）。
// 2026-12-13 就是这条在 CI 上炸的，本地 Windows 恰好被别的 handle 掩盖。
test("D4 the idle-cap timer must not be unref'd", () => {
  const src = readFileSync(new URL("../src/chat.mjs", import.meta.url), "utf8")
  const start = src.indexOf("function withinMs(")
  assert.ok(start > 0, "withinMs 仍存在")
  const body = src.slice(start, src.indexOf("\n}", start))
  const code = body.split("\n").filter((line) => !line.trimStart().startsWith("*") && !line.trimStart().startsWith("//")).join("\n")
  assert.ok(!/unref/.test(code), "withinMs 的可执行代码里不许出现 unref")
})
