// 0.5.4 回归：Loomy session 没有服务端 TTL，宿主侧不许伪造 14 天 expires
// 也不许声明只能返回 undefined 的 auth.refresh —— 那会把仍然有效的账号
// 每 2 分钟判成 `lapsed · sign in again`。

import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { LoomyAuthPlugin } from "../index.mjs"
import { NO_EXPIRY } from "../src/constants.mjs"

const root = fileURLToPath(new URL("..", import.meta.url))
const FAKE_SESSION = "a".repeat(32)

function stubFetch() {
  return async (input, init = {}) => {
    const url = typeof input === "string" ? input : String(input?.url ?? "")
    let data = {}
    if (url.includes("/login/phone/sendMsgCode")) data = { msgid: "test-msgid" }
    else if (url.includes("/login/phone/checkCode")) data = { session: FAKE_SESSION, userid: "u-1" }
    else if (url.includes("/api/v1/models")) {
      data = [
        {
          id: "spark-x2.6",
          name: "Spark X2.6",
          type: "chat",
          context_length: 1048576,
          max_output_tokens: 131072,
          capabilities: { input: ["text"], output: ["text"] },
        },
      ]
    } else if (url.includes("/api/v1/points/first-login")) {
      data = { dailyQuota: 5000, dailyBalance: 5000, dailyConsumed: 0, dailyCycleDate: "2026-12-24" }
    }
    return new Response(JSON.stringify({ code: "000000", desc: "成功", data }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })
  }
}

test("NO_EXPIRY 为 0：宿主约定的「凭据无过期时间」", () => {
  assert.equal(NO_EXPIRY, 0)
  const constants = readFileSync(`${root}src/constants.mjs`, "utf8")
  assert.equal(/SESSION_TTL_MS/.test(constants), false, "constants 里不许再伪造 14 天 TTL")
})

test("auth 不声明 refresh / refreshLead，宿主不会把账号标成可续期", async () => {
  const plugin = await LoomyAuthPlugin({ client: {} })
  assert.equal(plugin.auth.refresh, undefined)
  assert.equal(plugin.auth.refreshLead, undefined)
  const source = readFileSync(`${root}index.mjs`, "utf8")
  assert.equal(/async refresh\s*\(/.test(source), false)
  assert.equal(/refreshLead/.test(source), false)
  assert.equal(/Date\.now\(\)\s*\+\s*SESSION_TTL_MS/.test(source), false)
})

test("粘贴 session 登录：oauth 方法给 callback，成功项 expires=0", async () => {
  const orig = globalThis.fetch
  globalThis.fetch = stubFetch()
  try {
    const plugin = await LoomyAuthPlugin({ client: {} })
    const method = plugin.auth.methods.find((m) => m.label.includes("粘贴 session"))
    const flow = await method.authorize({ session: FAKE_SESSION, note: "测试号" })
    assert.equal(flow.type, undefined, "authorize 不许直接返回 success，oauth 方法必须有 callback")
    assert.equal(typeof flow.callback, "function")
    assert.equal(typeof flow.instructions, "string")
    const done = await flow.callback()
    assert.equal(done.type, "success")
    assert.equal(done.access, FAKE_SESSION)
    assert.equal(done.expires, 0)
    assert.equal(done.refresh, "")
    assert.equal(done.accountId, "测试号")
  } finally {
    globalThis.fetch = orig
  }
})

test("短信登录：callback 成功项 expires=0，不伪造 14 天到期", async () => {
  const orig = globalThis.fetch
  globalThis.fetch = stubFetch()
  try {
    const plugin = await LoomyAuthPlugin({ client: {} })
    const method = plugin.auth.methods.find((m) => m.label.includes("短信"))
    const flow = await method.authorize({ phone: "13800138000" })
    assert.equal(typeof flow.callback, "function")
    const done = await flow.callback("123456")
    assert.equal(done.type, "success")
    assert.equal(done.access, FAKE_SESSION)
    assert.equal(done.expires, 0)
    assert.equal(done.refresh, "")
    assert.equal(done.accountId, "138****8000")
  } finally {
    globalThis.fetch = orig
  }
})
