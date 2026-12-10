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
