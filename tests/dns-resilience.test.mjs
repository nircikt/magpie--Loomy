// 宿主内 DNS 间歇性 ENOTFOUND 的韧性（0.2.1）
//
// 现场（2026-12-03 起，本机 app.log）：magpie 插件宿主进程内对 loomyad.xunfei.cn
// 的解析会间歇性 `getaddrinfo ENOTFOUND`，而同一刻裸 Bun / PowerShell 解析与请求
// 完全正常；单次爆发最长 20 秒 128 条 provider.models 报错。
//
// 这组用例锁 0.2.1 的四条修复：
//   ① 只读 GET 连接层失败 → 有界重试一次（写端点绝不重试）
//   ② 超时不重试（已经等过一轮，重试 = 翻倍耗时）
//   ③ 聊天请求连接层失败 → 重试一次
//   ④ provider.models 缓存优先：缓存命中零网络；团队身份同步失败不致命

process.env.LOOMY_BUSY_DELAYS = "5,5,5"

const { tokenRequest, fetchBalances, claimDailyQuota } = await import("../src/api.mjs")
const { chatFetch } = await import("../src/chat.mjs")
const { isConnectionLayerFailure } = await import("../src/resilience.mjs")
const { LoomyAuthPlugin, _internal } = await import("../index.mjs")

import test from "node:test"
import assert from "node:assert/strict"

const json = (status, payload) =>
  new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } })

const enotfound = () =>
  Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } })

/** 按脚本依次返回：抛错或响应，并记录调用次数。 */
function scripted(steps) {
  const calls = []
  const fetcher = async (url, init) => {
    calls.push({ url: String(url), init })
    const next = steps[Math.min(calls.length - 1, steps.length - 1)]
    if (typeof next === "function") return next(calls.length)
    if (next instanceof Error) throw next
    return next
  }
  return { fetcher, calls }
}

// ── 判据本身 ────────────────────────────────────────────────────────

test("isConnectionLayerFailure：认 DNS/拒连/重置，不认超时", () => {
  assert.equal(isConnectionLayerFailure(enotfound()), true)
  assert.equal(isConnectionLayerFailure(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } })), true)
  assert.equal(isConnectionLayerFailure(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } })), true)
  assert.equal(isConnectionLayerFailure(Object.assign(new Error("timeout"), { name: "TimeoutError" })), false, "超时不重试")
  assert.equal(isConnectionLayerFailure(Object.assign(new Error("aborted"), { code: "ABORT_ERR" })), false)
  assert.equal(isConnectionLayerFailure(new TypeError("something else")), false)
})

// ── ① 只读 GET 有界重试 ─────────────────────────────────────────────

test("只读 GET：第一次 ENOTFOUND、第二次成功 → 重试一次即成功", async () => {
  const { fetcher, calls } = scripted([
    enotfound(),
    json(200, { code: "000000", data: { balance: 14197, dailyBalance: 4899, availableBalance: 19096 } }),
  ])
  const pools = await fetchBalances("S-dns-1", fetcher)
  assert.deepEqual(pools, { permanent: 14197, daily: 4899, total: 19096 })
  assert.equal(calls.length, 2, "ENOTFOUND 是毫秒级失败，一次重试几乎无代价")
})

test("只读 GET：连续两次 ENOTFOUND → 503 upstream_unavailable（不许落 502）", async () => {
  const { fetcher, calls } = scripted([enotfound(), enotfound()])
  await assert.rejects(fetchBalances("S-dns-2", fetcher), (error) => {
    assert.equal(error.status, 503, "连接层失败交给宿主退避/换号")
    assert.match(error.message, /ENOTFOUND/)
    return true
  })
  assert.equal(calls.length, 2, "重试有界：最多两次")
})

test("超时不重试：TimeoutError 直接 504，只发一次", async () => {
  const { fetcher, calls } = scripted([
    Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }),
  ])
  await assert.rejects(fetchBalances("S-dns-3", fetcher), (error) => {
    assert.equal(error.status, 504)
    return true
  })
  assert.equal(calls.length, 1, "已经等过一轮，重试等于翻倍耗时")
})

test("写端点（签到 first-login）连接层失败不重试：宁可失败交给宿主", async () => {
  const { fetcher, calls } = scripted([enotfound()])
  const result = await claimDailyQuota("S-dns-4", { fetcher })
  assert.equal(result.ok, false, "claimDailyQuota 不抛错，返回失败")
  assert.equal(calls.length, 1, "写端点一次失败就交回，绝不重发")
})

// ── ③ 聊天连接层重试 ────────────────────────────────────────────────

const CHAT_URL = "https://loomyad.xunfei.cn/api/v1/chat/completions"
const OK_BODY = {
  id: "cht000d625a",
  object: "chat.completion",
  model: "GLM-5.3-Flash",
  choices: [{ index: 0, message: { role: "assistant", content: "收到" }, finish_reason: "stop" }],
}

const callChat = (fetcher) =>
  chatFetch({
    input: CHAT_URL,
    init: { method: "POST", body: JSON.stringify({ model: "GLM-5.3-Flash" }) },
    credential: null,
    session: "session-under-test",
    usageValue: undefined,
    fetcher,
  })

test("聊天：第一次 ENOTFOUND、第二次成功 → 交回上游 200（用户看不到 503 换号）", async () => {
  const { fetcher, calls } = scripted([enotfound(), json(200, OK_BODY)])
  const res = await callChat(fetcher)
  assert.equal(res.status, 200)
  assert.equal((await res.json()).choices[0].message.content, "收到")
  assert.equal(calls.length, 2, "连接层重试一次")
})

test("聊天：两次都 ENOTFOUND → 503 upstream_unavailable（换号有救）", async () => {
  const { fetcher, calls } = scripted([enotfound(), enotfound()])
  const res = await callChat(fetcher)
  const body = await res.json()
  assert.equal(res.status, 503)
  assert.equal(body.error.code, "upstream_unavailable")
  assert.equal(calls.length, 2, "重试有界：最多两次")
})

test("聊天：超时不重试 → 504", async () => {
  const { fetcher, calls } = scripted([
    Object.assign(new Error("timeout"), { name: "TimeoutError" }),
  ])
  const res = await callChat(fetcher)
  assert.equal(res.status, 504)
  assert.equal(calls.length, 1)
})

// ── ④ provider.models 缓存优先 + 团队身份同步不致命 ─────────────────

const CATALOG = {
  object: "list",
  data: [
    {
      id: "deepseek-v4-flash-1017",
      name: "DeepSeek V4.1 Flash 1017(x2.0)",
      type: "chat",
      context_length: 1_048_576,
      max_output_tokens: 384_000,
      reasoning_efforts: ["none", "low", "medium", "high", "xhigh"],
      capabilities: { reasoning: true, function_calling: true, vision: true },
    },
    {
      id: "GLM-5.3-Flash",
      name: "GLM 5.3 Flash(0.8)",
      type: "chat",
      context_length: 1_048_576,
      reasoning_efforts: ["low", "high"],
    },
  ],
}

const IDENT = { code: "000000", data: { currentTeamId: "", teams: [] } }

/** 全局 fetch 桩：按 URL 分派，返回罐头响应或抛指定错误。 */
function stubGlobalFetch(handlers) {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    calls.push(u)
    for (const [match, handler] of handlers) {
      if (u.includes(match)) return handler(u, init)
    }
    throw new Error(`unexpected url: ${u}`)
  }
  return { calls, restore: () => (globalThis.fetch = original) }
}

test("provider.models 缓存优先：第二次调用零网络请求（团队成员同步不再挡路）", async () => {
  _internal.resetCaches()
  const env = stubGlobalFetch([
    ["/user/identity", () => json(200, IDENT)],
    ["/api/v1/models", () => json(200, CATALOG)],
  ])
  try {
    const logs = []
    const plugin = await LoomyAuthPlugin({
      client: { app: { log: (m) => logs.push(m) } },
      magpie: { option: () => true },
    })
    const auth = { type: "oauth", access: "S-models-cache" }

    const first = await plugin.provider.models({ id: "loomy" }, { auth })
    assert.ok(first["deepseek-v4-flash-1017"], "首次拉取应拿到实时目录")
    const afterFirst = env.calls.length
    assert.ok(afterFirst >= 2, `首次至少 identity + models 两次请求，实际 ${afterFirst}`)

    const second = await plugin.provider.models({ id: "loomy" }, { auth })
    assert.ok(second["GLM-5.3-Flash"])
    assert.equal(env.calls.length, afterFirst, "缓存命中必须零网络请求（旧实现每次都会打 identity）")
    assert.equal(logs.filter((m) => m.level === "error").length, 0)
  } finally {
    env.restore()
  }
})

test("provider.models：团队身份接口 ENOTFOUND 不致命，目录照常返回", async () => {
  _internal.resetCaches()
  const env = stubGlobalFetch([
    ["/user/identity", () => Promise.reject(enotfound())],
    ["/api/v1/models", () => json(200, CATALOG)],
  ])
  try {
    const warns = []
    const plugin = await LoomyAuthPlugin({
      client: { app: { log: (m) => m.level === "warn" && warns.push(m.message) } },
      magpie: { option: () => true },
    })
    const auth = { type: "oauth", access: "S-models-team-down" }
    const models = await plugin.provider.models({ id: "loomy" }, { auth })
    assert.ok(models["deepseek-v4-flash-1017"], "身份接口失败不能把整份目录摔掉")
    assert.ok(warns.some((m) => /团队身份同步失败/.test(m)), "失败要留一条 warn 日志")
  } finally {
    env.restore()
  }
})

test("团队身份失败后 60 秒熔断：另一个账号的目录刷新不再等身份接口", async () => {
  _internal.resetCaches() // globalThis 共享态：清掉上一个用例留下的熔断/缓存
  const env = stubGlobalFetch([
    ["/user/identity", () => Promise.reject(enotfound())],
    ["/api/v1/models", () => json(200, CATALOG)],
  ])
  try {
    const plugin = await LoomyAuthPlugin({
      client: { app: { log: () => {} } },
      magpie: { option: () => true },
    })
    await plugin.provider.models({ id: "loomy" }, { auth: { type: "oauth", access: "S-cb-1" } })
    assert.ok(env.calls.some((u) => u.includes("/user/identity")), "第一次确实试过身份接口")

    const before = env.calls.length
    await plugin.provider.models({ id: "loomy" }, { auth: { type: "oauth", access: "S-cb-2" } })
    const after = env.calls.slice(before)
    assert.equal(after.filter((u) => u.includes("/user/identity")).length, 0, "熔断期内不再打身份接口")
    assert.ok(after.some((u) => u.includes("/api/v1/models")), "目录照常拉")
  } finally {
    env.restore()
  }
})

// ── 免重启兜底：LOOMY_PROXY 让失败的那次重试走代理 ──────────────────

test("只读 GET + LOOMY_PROXY：ENOTFOUND 后带代理重试（代理侧解析域名，绕开宿主 DNS）", async () => {
  const prev = process.env.LOOMY_PROXY
  process.env.LOOMY_PROXY = "http://127.0.0.1:7897"
  try {
    const { fetcher, calls } = scripted([
      enotfound(),
      json(200, { code: "000000", data: { balance: 14197, dailyBalance: 4899, availableBalance: 19096 } }),
    ])
    const pools = await fetchBalances("S-dns-proxy", fetcher)
    assert.equal(pools.total, 19096)
    assert.equal(calls.length, 2)
    assert.equal(calls[0].init.proxy ?? null, null, "第一次是直连（宿主默认路径）")
    assert.equal(calls[1].init.proxy, "http://127.0.0.1:7897", "失败的那次重试走配置的代理")
  } finally {
    if (prev === undefined) delete process.env.LOOMY_PROXY
    else process.env.LOOMY_PROXY = prev
  }
})

test("聊天 + LOOMY_PROXY：ENOTFOUND 后带代理重试成功", async () => {
  const prev = process.env.LOOMY_PROXY
  process.env.LOOMY_PROXY = "http://127.0.0.1:7897"
  try {
    const { fetcher, calls } = scripted([enotfound(), json(200, OK_BODY)])
    const res = await callChat(fetcher)
    assert.equal(res.status, 200)
    assert.equal(calls.length, 2)
    assert.equal(calls[0].init.proxy ?? null, null)
    assert.equal(calls[1].init.proxy, "http://127.0.0.1:7897")
  } finally {
    if (prev === undefined) delete process.env.LOOMY_PROXY
    else process.env.LOOMY_PROXY = prev
  }
})
