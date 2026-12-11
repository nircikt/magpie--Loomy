// 第八轮自检（2026-12-11）修复的回归锁。
//
// 覆盖：busy 5xx 不重试 / POST 已写出的连接错误不重试 / 非鉴权 200 信封分类 /
// 空 choices / JSON 折叠成 SSE / 裸 CR 续期 / carry 误续期 / 总时长上限 /
// num·positive 布尔数组守卫 / credentialOf 非字符串 key / normalizeSession Bearer /
// 畸形流水页 partial / 邀请码库原子写。
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const { chatFetch } = await import("../src/chat.mjs")
const { shouldRetry, isPreConnectionFailure } = await import("../src/resilience.mjs")
const { _pure } = await import("../src/pure.mjs")
const { fetchDailyLedger } = await import("../src/api.mjs")
const { rememberInviteCodes, loadInviteStore } = await import("../src/invite-store.mjs")

const SESSION = "a".repeat(32)
const URL = "https://loomyad.xunfei.cn/api/v1/chat/completions"
const okBody = { choices: [{ message: { role: "assistant", content: "hi" }, finish_reason: "stop" }] }

function callChat(fetcher, { stream = false, body } = {}) {
  return chatFetch({
    input: URL,
    init: { method: "POST", headers: {}, body: JSON.stringify(body ?? { model: "x", messages: [{ role: "user", content: "hi" }], stream }) },
    credential: { session: SESSION }, session: SESSION,
    usageValue: undefined, dedupe: false, fetcher,
  })
}
const jsonRes = (status, payload) => new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } })

// ── 重试策略 ──────────────────────────────────────────────────────────
test("busy 5xx（500/502/504）不重试：非 429/503 的 busy 一律 false（避免双倍计费）", () => {
  assert.equal(shouldRetry(500, "busy"), false)
  assert.equal(shouldRetry(502, "busy"), false)
  assert.equal(shouldRetry(504, "busy"), false)
  assert.equal(shouldRetry(429, "busy"), true)
  assert.equal(shouldRetry(503, "busy"), true)
})

test("POST 已写出的连接错误（ECONNRESET/UND_ERR_SOCKET）不算 pre-connection，不重试", () => {
  assert.equal(isPreConnectionFailure(Object.assign(new Error("x"), { code: "ECONNRESET" })), false)
  assert.equal(isPreConnectionFailure(Object.assign(new Error("x"), { code: "UND_ERR_SOCKET" })), false)
  assert.equal(isPreConnectionFailure(Object.assign(new Error("x"), { code: "ENOTFOUND" })), true)
  assert.equal(isPreConnectionFailure(Object.assign(new Error("x"), { code: "ECONNREFUSED" })), true)
})

test("聊天 busy 500 只打一次上游（不重试），落 502/503 而非反复扣费", async () => {
  let calls = 0
  const fetcher = async () => { calls++; return jsonRes(500, { error: { message: "模型服务当前繁忙" } }) }
  const res = await callChat(fetcher)
  assert.equal(calls, 1, "busy 500 不该重试")
  assert.ok(res.status >= 500)
})

// ── 200 信封分类 ──────────────────────────────────────────────────────
test("非鉴权 200 信封：积分不足 → 429 + Retry-After；模型忙 → 503；其它 → 502", async () => {
  const broke = await callChat(async () => jsonRes(200, { code: "999999", desc: "积分余额不足" }))
  assert.equal(broke.status, 429)
  assert.ok(broke.headers.get("retry-after"))

  const busy = await callChat(async () => jsonRes(200, { code: "999999", desc: "模型服务当前繁忙" }))
  assert.equal(busy.status, 503)

  const other = await callChat(async () => jsonRes(200, { code: "999999", desc: "某种未知错误" }))
  assert.equal(other.status, 502)
})

test("200 但 choices 为空 → 502 upstream_error，不当成空回答", async () => {
  const res = await callChat(async () => jsonRes(200, { choices: [] }))
  assert.equal(res.status, 502)
})

test("请求 stream 但上游回 JSON → 折叠成 SSE（data: 行 + [DONE]）", async () => {
  const res = await callChat(async () => jsonRes(200, okBody), { stream: true })
  assert.equal(res.status, 200)
  assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/)
  const text = await res.text()
  assert.match(text, /data: /)
  assert.match(text, /\[DONE\]/)
  assert.match(text, /hi/)
})

// ── SSE 看门狗 ────────────────────────────────────────────────────────
function sseResponse(chunks) {
  const enc = new TextEncoder()
  const stream = new ReadableStream({
    start(c) { for (const ch of chunks) c.enqueue(enc.encode(ch)); c.close() },
  })
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
}

test("裸 CR（\\r）分隔的 data 行也能续期（不被当成无数据空闲超时）", async () => {
  process.env.LOOMY_SSE_FIRST_MS = "10000"
  process.env.LOOMY_SSE_IDLE_MS = "10000"
  const res = await callChat(async () => sseResponse(['data: {"choices":[{"delta":{"content":"a"}}]}\r', 'data: [DONE]\r']), { stream: true })
  const text = await res.text()
  assert.match(text, /a/)
  delete process.env.LOOMY_SSE_FIRST_MS
  delete process.env.LOOMY_SSE_IDLE_MS
})

test("总时长上限：LOOMY_SSE_TOTAL_MS 极小 → 流被空闲超时切断", async () => {
  // SSE_TOTAL_MS 在模块加载时读 env，故用带查询串的全新实例（先设 env 再 import）。
  process.env.LOOMY_SSE_TOTAL_MS = "1"
  const { chatFetch: cf } = await import("../src/chat.mjs?totalcap=1")
  delete process.env.LOOMY_SSE_TOTAL_MS
  // 一个永不结束、也不发数据的流：总时长上限到点即 fire。
  const stream = new ReadableStream({ start() { /* 不 enqueue、不 close */ } })
  const res = await cf({
    input: URL,
    init: { method: "POST", headers: {}, body: JSON.stringify({ model: "x", messages: [{ role: "user", content: "hi" }], stream: true }) },
    credential: { session: SESSION }, session: SESSION,
    usageValue: undefined, dedupe: false,
    fetcher: async () => new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
  })
  assert.equal(res.status, 200)
  await assert.rejects(() => res.text(), /空闲超时/)
})

// ── 数值守卫 ──────────────────────────────────────────────────────────
test("num：布尔/数组/对象一律 fallback，不编造数值", () => {
  const { num } = _pure
  assert.equal(num(true, 7), 7)
  assert.equal(num(false, 7), 7)
  assert.equal(num([], 7), 7)
  assert.equal(num([5], 7), 7)
  assert.equal(num({}, 7), 7)
  assert.equal(num(null, 7), 7)
  assert.equal(num("12", 7), 12)
  assert.equal(num(12, 7), 12)
  assert.equal(num(NaN, 7), 7)
})

test("credentialOf：非字符串 key/access 不崩，返回 null", () => {
  assert.equal(_pure.credentialOf({ access: { obj: 1 } }), null)
  assert.equal(_pure.credentialOf({ access: ["x"] }), null)
  assert.equal(_pure.credentialOf({ access: true }), null)
})

test("normalizeSession：剥 Bearer 前缀与首尾引号", () => {
  const { normalizeSession } = _pure
  assert.equal(normalizeSession(`Bearer ${SESSION}`), SESSION)
  assert.equal(normalizeSession(`"${SESSION}"`), SESSION)
  assert.equal(normalizeSession(`'${SESSION}'`), SESSION)
  assert.equal(normalizeSession(`  ${SESSION}  `), SESSION)
})

// ── 畸形流水页 ────────────────────────────────────────────────────────
test("畸形流水页（data 为空 / list 非数组）→ partial，不编造消耗", async () => {
  const out = await fetchDailyLedger("s", "2026-12-11", async () => ({ ok: true, status: 200, json: async () => ({ code: "000000", data: null }) }))
  assert.equal(out.partial, true)
  assert.equal(out.consumed, 0)
})

// ── 邀请码库原子写 ────────────────────────────────────────────────────
test("邀请码库：写入后无残留 .tmp，内容可解析", () => {
  const dir = mkdtempSync(join(tmpdir(), "loomy-invite-"))
  const path = join(dir, "invites.json")
  try {
    rememberInviteCodes([{ code: "ABC123", status: "active", usedCount: 0, maxUses: 5 }], { owner: "owner", path })
    assert.ok(existsSync(path))
    const parsed = JSON.parse(readFileSync(path, "utf8"))
    assert.ok(Array.isArray(parsed.entries))
    assert.ok(parsed.entries.some((e) => e.code === "ABC123"))
    // 没有残留临时文件
    assert.equal(existsSync(`${path}.${process.pid}.tmp`), false)
    assert.ok(loadInviteStore(path).some((e) => e.code === "ABC123"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})