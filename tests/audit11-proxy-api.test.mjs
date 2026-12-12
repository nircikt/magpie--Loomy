// Round-11 (b): the same proxy tri-state must hold on the account/ledger path.
// `tokenRequest` (read) and `rawGet` used `[null, configuredProxy() || null]`, so with
// no LOOMY_PROXY the "DNS retry" replayed the exact same failing request through the
// same dead host proxy. Cover both, plus the write-endpoint no-retry invariant.
import test from "node:test"
import assert from "node:assert/strict"

const { tokenRequest } = await import("../src/api.mjs?r11b=1")

const failDns = () => Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } })
// 成功信封是 `code:"000000"`（本仓 tests/audit10-fixes 的 TEAM fixture 同源）。
const okJson = (body = { code: "000000", data: {} }) => new Response(JSON.stringify(body), {
  status: 200, headers: { "content-type": "application/json" },
})

test("B1 tokenRequest DNS retry pins proxy:'' (direct) when LOOMY_PROXY is unset", async () => {
  delete process.env.LOOMY_PROXY
  const seen = []
  let n = 0
  const fetcher = async (_url, init) => {
    seen.push(Object.prototype.hasOwnProperty.call(init, "proxy") ? init.proxy : "<absent>")
    if (n++ === 0) throw failDns()
    return okJson()
  }
  await tokenRequest("GET", "/api/v1/points/balance", "a".repeat(32), undefined, "测试读取", fetcher, true)
  assert.equal(seen.length, 2, "one bounded retry")
  assert.equal(seen[0], "<absent>", "first attempt leaves the proxy choice to the host")
  assert.equal(seen[1], "", "retry switches to explicit direct")
})

test("B2 tokenRequest retry uses LOOMY_PROXY when configured", async () => {
  process.env.LOOMY_PROXY = "http://127.0.0.1:7890"
  try {
    const seen = []
    let n = 0
    const fetcher = async (_url, init) => {
      seen.push(init.proxy)
      if (n++ === 0) throw failDns()
      return okJson()
    }
    await tokenRequest("GET", "/api/v1/points/balance", "a".repeat(32), undefined, "测试读取", fetcher, true)
    assert.equal(seen[1], "http://127.0.0.1:7890")
  } finally {
    delete process.env.LOOMY_PROXY
  }
})

test("B3 writes keep the default retryDns=false (one delivery only)", async () => {
  delete process.env.LOOMY_PROXY
  let n = 0
  const fetcher = async () => { n += 1; throw failDns() }
  await assert.rejects(() => tokenRequest(
    "POST", "/api/v1/points/first-login", "a".repeat(32), {}, "测试签到", fetcher,
  ))
  assert.equal(n, 1, "写端点默认不重试：first-login/tasks/complete/activation 不能重复投递")
})

test("B4 every write caller in api.mjs leaves retryDns off", async () => {
  const src = await (await import("node:fs/promises")).readFile(
    new URL("../src/api.mjs", import.meta.url), "utf8",
  )
  // tokenRequest 的写调用点必须不传第七参（或显式 false）。
  const writes = [...src.matchAll(/tokenRequest\(\s*"POST"[\s\S]{0,200}?\)/g)].map(m => m[0])
  assert.ok(writes.length > 0, "本仓确实有写端点调用")
  for (const call of writes) {
    const args = call.match(/,\s*(true|false)\s*\)$/)
    assert.ok(!args || args[1] === "false", `写端点不许开 retryDns：${call.slice(0, 60)}`)
  }
})
