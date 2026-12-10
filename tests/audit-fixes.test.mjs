// 2026-12-10 自检修复的回归锁：
//   ① 上游白名单/redirect/错误体脱敏确实接进了生产 fetch（不是只在 tests 里调）
//   ② 视频生成模型（seedance，type=chat 但 output=video）不混进 chat 目录
//   ③ 上游展示名不再带倍率后缀时，静态表实测倍率能沿用到 live 目录
//   ④ SSE 空闲看门狗：data: 续期、keepalive 不续期；无 data 不发请求
import test from "node:test"
import assert from "node:assert/strict"

import { LoomyAuthPlugin, _internal } from "../index.mjs"
const { credentialOf } = _internal.pure
import { staticModels, liveModels, parseModels } from "../src/models.mjs"
import { ALLOWED_HOSTS, assertUpstream } from "../src/hardening.mjs"
import { fetchModels, fetchActivation, fetchBalances } from "../src/api.mjs"

const NEW_DATED = "deepseek-v4.1-flash-1017"
const OLD_DATED = "deepseek-v4-flash-1017"

function catalogFetcher(rows) {
  return async (url) => new Response(JSON.stringify({ code: "000000", data: rows }), {
    status: 200, headers: { "Content-Type": "application/json" },
  })
}

test("静态表同时含新旧 dated id 与 Hy4-Flash（上游 2026-12-10 目录）", () => {
  const m = staticModels()
  for (const id of [NEW_DATED, OLD_DATED, "Hy4-Flash", "spark-x2.6", "GLM-5.3-Flash", "qwen3.8-flash"]) {
    assert.ok(m[id], `静态表缺 ${id}`)
  }
  assert.equal(m[NEW_DATED].limit.output, 384_000)
  assert.equal(m["Hy4-Flash"].limit.context, 1_000_000)
})

test("上游展示名去掉倍率后缀后，live 目录仍保留静态表实测倍率", async () => {
  // 上游 2026-12-10 实测：name="DeepSeek V4.1 Flash 1017"，没有 (x2.0)
  const rows = [{
    id: NEW_DATED, name: "DeepSeek V4.1 Flash 1017", type: "chat",
    context_length: 1_048_576, max_output_tokens: 384_000,
    reasoning_efforts: ["none", "low", "high"],
    capabilities: { reasoning: true, vision: true, function_calling: true,
      input_modalities: ["text", "image"], output_modalities: ["text"] },
  }]
  const m = await liveModels("S-rate", staticModels(), catalogFetcher(rows))
  assert.equal(m[NEW_DATED].rate, "x2.0", "上游不给倍率时应沿用静态表实测值")
  assert.equal(m[NEW_DATED].free, false)
})

test("视频生成模型以 type=chat 下发时，不进 chat 目录（output 无 text）", () => {
  const rows = [
    { id: "seedance-2-0-fast", name: "Seedance 2.0 Fast", type: "chat",
      capabilities: { vision: true, function_calling: false,
        input_modalities: ["text", "image", "video", "audio"], output_modalities: ["video"] } },
    { id: "Hy4-Flash", name: "Hy4 Flash", type: "chat", context_length: 1_000_000,
      capabilities: { vision: true, function_calling: true, input_modalities: ["text", "image"], output_modalities: ["text"] } },
    { id: "img-x", name: "Image", type: "image", capabilities: { output_modalities: ["image"] } },
  ]
  const parsed = parseModels({ data: rows })
  assert.equal(parsed.some((r) => r.id.startsWith("seedance")), false, "seedance 必须被过滤")
  assert.equal(parsed.some((r) => r.id === "img-x"), false)
  assert.equal(parsed.some((r) => r.id === "Hy4-Flash"), true)
})

test("凭据形状：顶层 key 与 oauth access 都能解析（skill 两种口径兼容）", () => {
  const s = "b".repeat(32)
  assert.equal(credentialOf({ type: "oauth", access: s, refresh: "" })?.session, s)
  assert.equal(credentialOf({ type: "api", key: s })?.session, s)
  assert.equal(credentialOf({ loomy: { key: s } })?.session, s)
  assert.equal(credentialOf({}), null)
})

test("每个生产 fetch 出口都带 redirect:error、且过白名单（恶意 URL 直接拒）", async () => {
  // chatFetch 的 fetcher 记录 init；URL 不在白名单时 assertUpstream 直接抛。
  const plugin = await LoomyAuthPlugin({ client: {}, magpie: {} })
  const getAuth = async () => ({ type: "oauth", access: "a".repeat(32) })
  const { chatFetch } = await import("../src/chat.mjs")
  let seen
  const fetcher = async (url, init) => {
    seen = { url, init }
    return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } })
  }
  await chatFetch({
    input: "https://loomyad.xunfei.cn/api/v1/chat/completions",
    init: { method: "POST", headers: {}, body: JSON.stringify({ model: "x", messages: [{ role: "user", content: "hi" }] }) },
    credential: { session: "a".repeat(32) }, session: "a".repeat(32),
    usageValue: undefined, dedupe: false, fetcher,
  })
  assert.equal(seen.init.redirect, "error")
  await assert.rejects(
    chatFetch({
      input: "https://evil.example.com/api/v1/chat/completions",
      init: { method: "POST", headers: {}, body: "{}" },
      credential: { session: "a".repeat(32) }, session: "a".repeat(32),
      usageValue: undefined, dedupe: false, fetcher,
    }),
    /白名单|上游/,
  )
})

test("错误出口的 message 过脱敏（session 不原样回显）", async () => {
  const { chatFetch } = await import("../src/chat.mjs")
  const SESSION = "0123456789abcdef0123456789abcdef"
  const fetcher = async () => new Response(JSON.stringify({
    error: { message: `上游拒绝 session=${SESSION}` },
  }), { status: 429, headers: { "Content-Type": "application/json" } })
  const res = await chatFetch({
    input: "https://loomyad.xunfei.cn/api/v1/chat/completions",
    init: { method: "POST", headers: {}, body: JSON.stringify({ model: "x", messages: [{ role: "user", content: "hi" }] }) },
    credential: { session: SESSION }, session: SESSION,
    usageValue: undefined, dedupe: false, fetcher,
  })
  const text = await res.text()
  assert.equal(text.includes(SESSION), false, `错误体里还有 session：${text}`)
})

// ── 第二轮自检（2026-12-10 23:xx）修的 6 个 bug 的回归锁 ──────────────────

test("白名单硬编码：即使环境变量指向恶意 host，assertUpstream 仍拒绝", () => {
  // 0.3.1 曾加 allowedHosts() 从 LOOMY_*_BASE_URL 派生 host，推翻 docs/security.md §2
  // 「硬编码不受环境变量影响」的承诺 → session 可被注入的环境变量外带。
  process.env.LOOMY_POINTS_BASE_URL = "https://attacker.example"
  process.env.LOOMY_ACCOUNT_BASE_URL = "https://attacker.example"
  try {
    assert.equal(ALLOWED_HOSTS.includes("attacker.example"), false)
    assert.throws(() => assertUpstream("https://attacker.example/api"), /白名单/)
    assert.equal(assertUpstream("https://loomyad.xunfei.cn/api").hostname, "loomyad.xunfei.cn")
  } finally {
    delete process.env.LOOMY_POINTS_BASE_URL
    delete process.env.LOOMY_ACCOUNT_BASE_URL
  }
})

test("本地额度闸 429 文案同时命中 creditWords 与 brokeWords（不被网关指数重试）", async () => {
  const { chatFetch } = await import("../src/chat.mjs")
  const fetcher = async () => { throw new Error("本地闸不该发请求") }
  const res = await chatFetch({
    input: "https://loomyad.xunfei.cn/api/v1/chat/completions",
    init: { method: "POST", headers: {}, body: JSON.stringify({ model: "x", messages: [] }) },
    credential: { session: "a".repeat(32) }, session: "a".repeat(32),
    usageValue: { balance: 0, dailyBalance: 0, dailyQuota: 5000, dailyConsumed: 5000,
      windows: [{ used: 100, limit: 5000, amount: 0 }] },
    dedupe: false, fetcher,
  })
  assert.equal(res.status, 429)
  const body = await res.json()
  const msg = body.error.message
  assert.match(msg, /余额|充值|credit|balance/i, "缺 creditWords")
  assert.match(msg, /不足|耗尽|欠费|exhausted/i, "缺 brokeWords")
  assert.ok(res.headers.get("retry-after"), "缺 Retry-After")
})

test("auth 失效的 200 信封必须转成 401（否则错误体被当模型回答），且 session 被脱敏", async () => {
  const { chatFetch } = await import("../src/chat.mjs")
  const SESSION = "c".repeat(32)
  // 2026-12-10 实测：上游鉴权失效回 200 + {"code":"100002"}
  const fetcher = async () => new Response(JSON.stringify({
    code: "100002", desc: `登录已失效 session=${SESSION}`,
  }), { status: 200, headers: { "Content-Type": "application/json" } })
  const res = await chatFetch({
    input: "https://loomyad.xunfei.cn/api/v1/chat/completions",
    init: { method: "POST", headers: {}, body: JSON.stringify({ model: "x", messages: [{ role: "user", content: "hi" }] }) },
    credential: { session: SESSION }, session: SESSION,
    usageValue: undefined, dedupe: false, fetcher,
  })
  const text = await res.text()
  assert.equal(res.status, 401, "A1：auth 失效不许以 200 交回，否则错误信封被当正文")
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
  assert.equal(text.includes(SESSION), false)
})

test("too-long 错误体里的 session 被脱敏", async () => {
  const { chatFetch } = await import("../src/chat.mjs")
  const SESSION = "d".repeat(32)
  const fetcher = async () => new Response(JSON.stringify({
    error: { message: `内容太长了 session=${SESSION}`, type: "invalid_request_error" },
  }), { status: 400, headers: { "Content-Type": "application/json" } })
  const res = await chatFetch({
    input: "https://loomyad.xunfei.cn/api/v1/chat/completions",
    init: { method: "POST", headers: {}, body: JSON.stringify({ model: "x", messages: [{ role: "user", content: "a".repeat(100) }] }) },
    credential: { session: SESSION }, session: SESSION,
    usageValue: undefined, dedupe: false, fetcher,
  })
  const text = await res.text()
  assert.equal(text.includes(SESSION), false)
})

test("free 不继承静态表：上游展示名不含「免费」时即使静态表 free=true 也判 false", async () => {
  // 强行继承旧 free=true 会让已涨价模型被 Free-first 路由白烧积分
  const rows = [{
    id: "spark-x", name: "Spark X 正式版", type: "chat",
    context_length: 1_000_000,
    capabilities: { input_modalities: ["text"], output_modalities: ["text"] },
  }]
  const m = await liveModels("S-free", staticModels(), catalogFetcher(rows))
  assert.equal(staticModels()["spark-x"]?.free, true, "前置：静态表该条是 free")
  assert.equal(m["spark-x"].free, false, "上游未声明免费 → 不继承静态表的 free=true")
})

test("重建 Response 时必须摘掉 gzip 头与压缩长度（否则下游读短/二次解压）", async () => {
  const { chatFetch } = await import("../src/chat.mjs")
  const SESSION = "d".repeat(32)
  const GZIP_HEADERS = {
    "Content-Type": "application/json",
    // fetch 自动解压后仍保留这两个头（2026-12-10 实测），重建时若沿用就错
    "Content-Encoding": "gzip",
    "Content-Length": "47",
  }
  let call = 0
  const fetcher = async () => {
    call += 1
    // 第一次忙（429 命中 BUSY_RE）→ 退避后第二次成功，走 withBusyRetryHeader 重建
    if (call === 1) {
      return new Response(JSON.stringify({ error: { message: "模型服务当前繁忙，请稍候" } }), {
        status: 429, headers: { "Content-Type": "application/json" },
      })
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: GZIP_HEADERS })
  }
  const res = await chatFetch({
    input: "https://loomyad.xunfei.cn/api/v1/chat/completions",
    init: { method: "POST", headers: {}, body: JSON.stringify({ model: "Hy4-Flash", messages: [{ role: "user", content: "hi" }] }) },
    credential: { session: SESSION }, session: SESSION,
    usageValue: undefined, dedupe: false, fetcher,
  })
  assert.ok(call >= 2, `前置：应当发生过忙重试（实际 ${call} 次）`)
  assert.equal(res.status, 200)
  assert.equal(res.headers.get("x-loomy-busy-retries"), "1")
  assert.equal(res.headers.get("content-encoding"), null, "解压后的 body 不许再挂 gzip 头")
  assert.equal(res.headers.get("content-length"), null, "压缩长度对解压后的 body 不成立")
  assert.deepEqual(await res.json(), { ok: true })
})

// ── 2026-12-11 第四轮自检：/models 鉴权失效是 200+信封 code，必须归一 ──
// 实测：无效 session 打 GET /api/v1/models → http=200 {"code":"100002","data":{}}；
// 成功响应反而没有 code 字段。fetchModels 以前只判 res.ok，把失效误报成 502「目录为空」
// 且不标 signIn:expired → index.models 判 expired=false → 账号永远不被标记。
const AUTH_FAIL_ENVELOPE = { code: "100002", desc: "缺少 token", data: {} }
const envelopeFetcher = (payload, status = 200) => async () =>
  new Response(JSON.stringify(payload), { status, headers: { "Content-Type": "application/json" } })

test("fetchModels 遇 200+100002 必须抛 signIn:expired/401，而不是 502「目录为空」", async () => {
  await assert.rejects(
    () => fetchModels("a".repeat(32), envelopeFetcher(AUTH_FAIL_ENVELOPE)),
    (e) => e.signIn === "expired" && e.status === 401,
  )
})

test("liveModels 同形态 → index.models 的 expired 判据成立（账号会被标记重登）", async () => {
  await assert.rejects(
    () => liveModels("a".repeat(32), staticModels(), envelopeFetcher(AUTH_FAIL_ENVELOPE)),
    (e) => e?.signIn === "expired" || e?.status === 401,
  )
})

test("fetchModels 成功响应没有 code 字段时照常解析（不误判鉴权）", async () => {
  const rows = [{ id: "Hy4-Flash", name: "Hy4 Flash", type: "chat", context_length: 1_000_000,
    capabilities: { input_modalities: ["text", "image"], output_modalities: ["text"] } }]
  const models = await fetchModels("a".repeat(32), envelopeFetcher({ object: "list", data: rows }))
  assert.ok(models.some((m) => m.id === "Hy4-Flash"))
})

test("fetchModels 连接层失败归 503、超时归 504，绝不落 502（R8）", async () => {
  const dnsFail = async () => { throw Object.assign(new Error("getaddrinfo ENOTFOUND"), { cause: { code: "ENOTFOUND" } }) }
  await assert.rejects(() => fetchModels("a".repeat(32), dnsFail), (e) => e.status === 503)
  const timeout = async () => { throw Object.assign(new Error("timed out"), { name: "TimeoutError" }) }
  await assert.rejects(() => fetchModels("a".repeat(32), timeout), (e) => e.status === 504)
})

test("fetchActivation 回传 appliedInvitationCode（pickInviteFor 的防御分支不再是死代码）", async () => {
  const st = await fetchActivation("a".repeat(32), envelopeFetcher({ code: "000000", data: { activated: false, appliedInvitationCode: "ABC123" } }))
  assert.equal(st.activated, false)
  assert.equal(st.appliedInvitationCode, "ABC123")
})

// ── 2026-12-11 第五轮自检：null/空串是「厂商没给」不是 0（Number(null)===0 陷阱）──
// readNum/num 以前把 null/"" 读成 0，击穿 fetchBalances 的守卫与 total 兜底，
// 会把仍有余额的号误判「积分已耗尽」。真实端点当前回 Int64，但 null 是 JSON 常见缺失表示。
const { windowsOf } = _internal.pure
const R5_NOW = Date.parse("2026-12-11T10:00:00Z") // 北京 18:00 → cycleDate 2026-12-11

test("fetchBalances: availableBalance=null 但 daily>0 → total 兜底 permanent+daily，不误判耗尽", async () => {
  const pools = await fetchBalances("a".repeat(32), envelopeFetcher({ code: "000000", data: { balance: 5000, dailyBalance: 4014, availableBalance: null } }))
  assert.equal(pools.permanent, 5000)
  assert.equal(pools.daily, 4014)
  assert.equal(pools.total, 9014, "total 必须是 5000+4014，而不是被 null 读成的 0")
})

test("fetchBalances: balance=null → permanent===undefined 守卫触发，返回 null（读数异常路径）", async () => {
  assert.equal(await fetchBalances("a".repeat(32), envelopeFetcher({ code: "000000", data: { balance: null, dailyBalance: 4014, availableBalance: 4014 } })), null)
})

test("fetchBalances: 真实 0 余额仍判耗尽（修复只动 null/空串，不动真 0）", async () => {
  const pools = await fetchBalances("a".repeat(32), envelopeFetcher({ code: "000000", data: { balance: 0, dailyBalance: 0, availableBalance: 0 } }))
  assert.equal(pools.total, 0)
})

test("windowsOf: total=null 但 daily>0 → 用 permanent+daily 兜底，不画耗尽窗口", () => {
  const w = windowsOf({ permanent: 0, daily: 4014, total: null }, { known: false }, R5_NOW)
  assert.ok(!w.some((x) => x.used === 100), "有余额不应误判耗尽")
})

test("windowsOf: consumed=null 且 known=true → 用 ceiling-daily 推消耗，不误报满额", () => {
  const w = windowsOf({ permanent: 0, daily: 4014, total: 4014 }, { value: 5000, consumed: null, cycleDate: "2026-12-11", known: true }, R5_NOW)
  assert.equal(w.find((x) => x.name === "今日积分").used, 19.72) // 986/5000，而非 0
})

// ── 2026-12-11 第六轮自检：too-long 改写必须只动 error.message，不碰回声字段 ──
// 错误体可能把请求内容回声进别的字段，且序列化在 error.message 之前。以前裸
// text.replace 会命中回声、真正的 message 原封不动 → magpie tooLongRe 仍不命中。
test("rewriteTooLongRefusal: 回声字段序列化在前时，仍只改 error.message", async () => {
  const { rewriteTooLongRefusal } = await import("../src/chat.mjs")
  const errBody = JSON.stringify({ echo: "用户说：内容太长了怎么办", error: { message: "内容太长了，请精简输入或开启新对话", type: "invalid_request_error" } })
  const res = new Response(errBody, { status: 400, headers: { "Content-Type": "application/json" } })
  const out = await rewriteTooLongRefusal(res, 2_100_000) // 真超大 → 非 momentary
  assert.equal(out.status, 400)
  const j = await out.json()
  assert.ok(j.error.message.startsWith("上下文超出长度限制"), "error.message 必须被改写成 magpie 认得的写法")
  assert.equal(j.echo, "用户说：内容太长了怎么办", "回声字段必须原样保留，不能被替换命中")
})

test("rewriteTooLongRefusal: 无回声的常规信封照常改写 message", async () => {
  const { rewriteTooLongRefusal } = await import("../src/chat.mjs")
  const res = new Response(JSON.stringify({ error: { message: "内容太长了，请精简输入或开启新对话" } }), { status: 400, headers: { "Content-Type": "application/json" } })
  const out = await rewriteTooLongRefusal(res, 2_100_000)
  assert.ok((await out.json()).error.message.startsWith("上下文超出长度限制"))
})

test("rewriteTooLongRefusal: 小请求体的同款文案仍���瞬时错误 → 502（不改写）", async () => {
  const { rewriteTooLongRefusal } = await import("../src/chat.mjs")
  const res = new Response(JSON.stringify({ error: { message: "内容太长了，请精简输入或开启新对话" } }), { status: 400, headers: { "Content-Type": "application/json" } })
  const out = await rewriteTooLongRefusal(res, 1000)
  assert.equal(out.status, 502)
  assert.equal(out.headers.get("x-loomy-classified"), "momentary")
})

// ── 2026-12-11 第六轮自检：classifyUpstream 不得被错误体里的用户内容回声误判 ──
// 回声本机实测发生过（too-long/图片判定都已锚定防御）。分类裸匹配整个 body 时，
// 用户正文里的「余额不足」会把健康号冷却一整天（money）、「繁忙」白重试 3 次（busy）。
test("classifyUpstream: 回声字段含『余额不足/繁忙』但上游 message 无关 → none，不误判", async () => {
  const { classifyUpstream } = await import("../src/resilience.mjs")
  const echoMoney = JSON.stringify({ echo: "用户在讨论余额不足的问题", error: { message: "请求有误，请重试", type: "invalid_request_error" } })
  const echoBusy = JSON.stringify({ echo: "日志里写着模型服务当前繁忙", error: { message: "请求有误，请重试" } })
  assert.equal(classifyUpstream(400, echoMoney), "none")
  assert.equal(classifyUpstream(400, echoBusy), "none")
  // 裸 429 + 回声 → 仍是 rate（真限流透传），不被回声升级成 money/busy
  assert.equal(classifyUpstream(429, echoMoney), "rate")
})

test("classifyUpstream: 全部真实形态仍命中（message/desc/裸文本/HTML/��器标记）", async () => {
  const { classifyUpstream } = await import("../src/resilience.mjs")
  assert.equal(classifyUpstream(400, JSON.stringify({ error: { message: "积分余额不足" } })), "money")
  assert.equal(classifyUpstream(400, JSON.stringify({ code: "x", desc: "积分余额不足，请获取积分" })), "money")
  assert.equal(classifyUpstream(429, "模型服务当前繁忙，请稍候"), "busy")
  assert.equal(classifyUpstream(503, "<html>503 Service Temporarily Unavailable</html>"), "busy")
  assert.equal(classifyUpstream(503, JSON.stringify({ error: { type: "no_provider_error", metadata: { provider_name: "venus" } } })), "busy")
  // message 存在但机器标记在 type/code 上 → 仍认
  assert.equal(classifyUpstream(503, JSON.stringify({ error: { type: "no_provider_error", message: "失败" } })), "busy")
  assert.equal(classifyUpstream(400, JSON.stringify({ error: { code: "insufficient_points", message: "请求失败" } })), "money")
  // error 是字符串（非信封）→ 整份原文仍命中
  assert.equal(classifyUpstream(429, JSON.stringify({ error: "模型服务当前繁忙" })), "busy")
})

// ── 2026-12-11 上下文丢失报告：同一 Request 重试不得炸 body 锁 ──
// 宿主/SDK 对 group 请求换号重试复用同一个 Request 对象。以前 `new Request(input, init)`
// 把 input.body 标记为已用，第二次就抛 "Body object should not be disturbed or locked"
// → 502 handed_on（实测 group/45 两条），用户看到「切到 Loomy 没接住上下文」。
test("chatFetch: 同一个 Request 对象连续重试三次都成功，body 逐字节完整", async () => {
  const { chatFetch } = await import("../src/chat.mjs")
  const S = "a".repeat(32)
  const body = JSON.stringify({ model: "Hy4-Flash", messages: [{ role: "user", content: "记住代号蓝风筝-7731" }] })
  const seen = []
  const fetcher = async (_url, init) => {
    seen.push(init.body)
    return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200, headers: { "Content-Type": "application/json" } })
  }
  const req = new Request("https://loomyad.xunfei.cn/api/v1/chat/completions", { method: "POST", headers: { "Content-Type": "application/json" }, body })
  for (let i = 0; i < 3; i++) {
    const res = await chatFetch({ input: req, init: undefined, credential: { session: S }, session: S, usageValue: undefined, dedupe: false, fetcher })
    assert.equal(res.status, 200, `第 ${i + 1} 次重试不得抛 body 锁`)
    assert.equal(seen[seen.length - 1], body, `第 ${i + 1} 次 body 必须逐字节完整`)
  }
})

test("chatFetch: init.body 优先于 Request 自带 body，且 header 合并等价", async () => {
  const { chatFetch } = await import("../src/chat.mjs")
  const S = "a".repeat(32)
  const body = JSON.stringify({ model: "Hy4-Flash", messages: [{ role: "user", content: "hi" }] })
  let captured = null
  const fetcher = async (_url, init) => {
    captured = init
    return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200, headers: { "Content-Type": "application/json" } })
  }
  const req = new Request("https://loomyad.xunfei.cn/api/v1/chat/completions", { method: "POST", headers: { "x-base": "1" }, body: JSON.stringify({ model: "stale" }) })
  const res = await chatFetch({ input: req, init: { body, headers: { "x-extra": "2" } }, credential: { session: S }, session: S, usageValue: undefined, dedupe: false, fetcher })
  assert.equal(res.status, 200)
  assert.equal(captured.body, body, "必须发 init.body 而非 Request 里的旧 body")
  assert.equal(captured.headers.get("x-base"), "1", "Request 自带头保留")
  assert.equal(captured.headers.get("x-extra"), "2", "init 头覆盖合并")
})

// ── 2026-12-11 第七轮自检：SMS authorize 在网络失败时不得抛异常 ──
// 注释明示「authorize 不许抛异常」，但 sendSmsCode 以前没包 try/catch ——
// 网络抖动 / 上游限流时 authorize 直接抛，用户拿到一次无说明的失败。
test("SMS authorize: sendSmsCode 连接失败 → 返回 failed 而非抛异常", async () => {
  const plugin = await LoomyAuthPlugin({ client: {} })
  const sms = plugin.auth.methods.find((m) => /短信/.test(m.label))
  const origFetch = globalThis.fetch
  globalThis.fetch = async () => {
    const e = new Error("fetch failed")
    e.cause = { code: "ENOTFOUND" }
    throw e
  }
  try {
    const flow = await sms.authorize({ phone: "13800138000" })
    assert.equal(flow.type, "failed", "必须返回 failed，不能抛异常")
    assert.equal(typeof flow.error, "string")
    assert.ok(flow.error.length > 0, "要给出原因")
  } finally {
    globalThis.fetch = origFetch
  }
})
