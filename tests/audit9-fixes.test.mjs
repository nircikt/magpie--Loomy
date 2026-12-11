// Round-9 self-audit (2026-12-11) regression locks. ASCII-only to avoid encoding drift.
// Covers: watchdog renew (B1) / backpressure integrity (B2) / fold tool index (B4) /
// env empty-string (B5) / hasError empty obj-arr (B6) / stream empty choices (B7) /
// secondsUntilReset 00:00-00:05 window (B3) / normalizeSession order / credentialOf bare /
// ensureSuccess+redact +86 phone / ledger complete guard + dedup / dailyBalance null /
// invite case + atomic tmp / quotaToRemember no-downgrade / team optionToggled.
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, existsSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const { chatFetch } = await import("../src/chat.mjs")
const { secondsUntilReset } = await import("../src/resilience.mjs")
const { _pure } = await import("../src/pure.mjs")
const { fetchDailyLedger, fetchBalances } = await import("../src/api.mjs")
const { redact } = await import("../src/hardening.mjs")
const { rememberInviteCodes, loadInviteStore, inviteCandidates, ownerTag } = await import("../src/invite-store.mjs")
const { quotaToRemember } = await import("../src/usage.mjs")
const { createTeamModeController } = await import("../src/team-mode.mjs")

const SESSION = "a".repeat(32)
const URL = "https://loomyad.xunfei.cn/api/v1/chat/completions"
const callChat = (fetcher, { stream = false, body } = {}) => chatFetch({
  input: URL,
  init: { method: "POST", headers: {}, body: JSON.stringify(body ?? { model: "x", messages: [{ role: "user", content: "hi" }], stream }) },
  credential: { session: SESSION }, session: SESSION, usageValue: null, dedupe: false, fetcher,
})
const jsonRes = (status, payload) => new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } })
const enc = new TextEncoder()
const sseRes = (stream) => new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
const frame = (s) => enc.encode(s)

// ── chat B1: healthy long stream must renew (not killed at FIRST) ──────────
test("B1 watchdog: a healthy stream longer than FIRST survives because real data renews", async () => {
  process.env.LOOMY_SSE_FIRST_MS = "100"
  process.env.LOOMY_SSE_IDLE_MS = "100"
  process.env.LOOMY_SSE_TOTAL_MS = "0"
  const { chatFetch: cf } = await import("../src/chat.mjs?b1=1")
  delete process.env.LOOMY_SSE_FIRST_MS; delete process.env.LOOMY_SSE_IDLE_MS; delete process.env.LOOMY_SSE_TOTAL_MS
  const frames = []
  for (let i = 0; i < 12; i++) frames.push('data: {"choices":[{"delta":{"content":"a"}}]}\n')
  frames.push("data: [DONE]\n")
  const stream = new ReadableStream({
    start(c) { let i = 0; const tick = () => { if (i >= frames.length) { c.close(); return } c.enqueue(frame(frames[i++])); setTimeout(tick, 30) }; tick() },
  })
  const res = await cf({
    input: URL, init: { method: "POST", headers: {}, body: JSON.stringify({ model: "x", messages: [{ role: "user", content: "hi" }], stream: true }) },
    credential: { session: SESSION }, session: SESSION, usageValue: null, dedupe: false, fetcher: async () => sseRes(stream),
  })
  const text = await res.text() // 12 frames * 30ms = 360ms > FIRST 100ms; renew must keep it alive
  assert.match(text, /a/)
  assert.match(text, /\[DONE\]/)
})

test("B1 watchdog: after first real data, idle uses IDLE (fast) not FIRST (slow)", async () => {
  process.env.LOOMY_SSE_FIRST_MS = "5000"
  process.env.LOOMY_SSE_IDLE_MS = "80"
  const { chatFetch: cf } = await import("../src/chat.mjs?b1b=1")
  delete process.env.LOOMY_SSE_FIRST_MS; delete process.env.LOOMY_SSE_IDLE_MS
  const stream = new ReadableStream({ start(c) { c.enqueue(frame('data: {"choices":[{"delta":{"content":"a"}}]}\n')); /* then silent, never close */ } })
  const t0 = Date.now()
  const res = await cf({
    input: URL, init: { method: "POST", headers: {}, body: JSON.stringify({ model: "x", messages: [{ role: "user", content: "hi" }], stream: true }) },
    credential: { session: SESSION }, session: SESSION, usageValue: null, dedupe: false, fetcher: async () => sseRes(stream),
  })
  await assert.rejects(() => res.text(), /Loomy/)
  assert.ok(Date.now() - t0 < 1500, "idle after first data must fire at IDLE (~80ms), not FIRST (5000ms)")
})

// ── chat B2: backpressure must not lose data ──────────────────────────────
test("B2 backpressure: slow consumer still receives every chunk intact", async () => {
  const N = 300
  const stream = new ReadableStream({ start(c) { for (let i = 0; i < N; i++) c.enqueue(frame(`data: {"choices":[{"delta":{"content":"x${i}"}}]}\n`)); c.enqueue(frame("data: [DONE]\n")); c.close() } })
  const res = await callChat(async () => sseRes(stream), { stream: true })
  const text = await res.text()
  assert.match(text, /x0/)
  assert.match(text, /x299/)
  assert.match(text, /\[DONE\]/)
})

// ── chat B4: fold tool_calls index null -> numeric ────────────────────────
test("B4 fold: tool_calls index:null becomes numeric positional index", async () => {
  const payload = { choices: [{ message: { role: "assistant", tool_calls: [{ index: null, id: "t1", type: "function", function: { name: "f", arguments: "{}" } }] }, finish_reason: "tool_calls" }] }
  const res = await callChat(async () => jsonRes(200, payload), { stream: true })
  const text = await res.text()
  assert.match(text, /"index":0/)
  assert.doesNotMatch(text, /"index":null/)
})

// ── chat B6: empty error object/array is not an error ─────────────────────
test("B6 hasError: error:{} and error:[] on a 200 success are not treated as errors", async () => {
  const ok = { choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }
  const a = await callChat(async () => jsonRes(200, { ...ok, error: {} }))
  assert.equal(a.status, 200)
  const b = await callChat(async () => jsonRes(200, { ...ok, error: [] }))
  assert.equal(b.status, 200)
})

// ── chat B7: stream:true all-empty choices -> 502 (consistent with non-stream) ──
test("B7 stream empty: stream:true with all-empty choices returns 502, not a fake success SSE", async () => {
  const res = await callChat(async () => jsonRes(200, { choices: [{ message: { role: "assistant", content: "" } }] }), { stream: true })
  assert.equal(res.status, 502)
})

// ── resilience B3: secondsUntilReset 00:00-00:05 window ───────────────────
test("B3 secondsUntilReset: Beijing 00:03 -> ~120s (today reset), 23:00 -> 3900, 00:06 -> 86340", () => {
  const at0003 = Date.UTC(2026, 11, 10, 16, 3, 0) // Beijing 2026-12-11 00:03
  const r1 = secondsUntilReset(at0003)
  assert.ok(r1 >= 60 && r1 <= 180, `00:03 should be ~120s, got ${r1}`)
  const at2300 = Date.UTC(2026, 11, 11, 15, 0, 0) // Beijing 2026-12-11 23:00
  assert.equal(secondsUntilReset(at2300), 3900)
  const at0006 = Date.UTC(2026, 11, 10, 16, 6, 0) // Beijing 2026-12-11 00:06
  assert.equal(secondsUntilReset(at0006), 86340)
})

// ── resilience B5: empty-string env must fall back to default ─────────────
test("B5 num: LOOMY_BUSY_ATTEMPTS='' falls back to default 3 (not 1/disable)", async () => {
  process.env.LOOMY_BUSY_ATTEMPTS = ""
  process.env.LOOMY_BUSY_BUDGET_MS = ""
  const mod = await import("../src/resilience.mjs?b5=1")
  delete process.env.LOOMY_BUSY_ATTEMPTS; delete process.env.LOOMY_BUSY_BUDGET_MS
  assert.equal(mod.BUSY_ATTEMPTS, 3)
  assert.equal(mod.BUSY_BUDGET_MS, 6000)
})

// ── pure B1/B2: normalizeSession order + credentialOf bare string ─────────
test("pure B1 normalizeSession: strips Bearer and quotes in any order", () => {
  assert.equal(_pure.normalizeSession('Bearer "abc123"'), "abc123")
  assert.equal(_pure.normalizeSession('"Bearer abc123"'), "abc123")
  assert.equal(_pure.normalizeSession("'abc123'"), "abc123")
  assert.equal(_pure.normalizeSession("abc123"), "abc123")
})
test("pure B2 credentialOf: bare string form is normalized too", () => {
  const c = _pure.credentialOf('Bearer "' + SESSION + '"')
  assert.equal(c.session, SESSION)
})

// ── pure B6 + hardening B6: redaction coverage ────────────────────────────
test("pure B6 ensureSuccess: thrown message redacts session and +86 phone", () => {
  const payload = { code: "999999", desc: "token " + SESSION + " expired phone 13812345678" }
  try { _pure.ensureSuccess(payload, "quota"); assert.fail("should throw") }
  catch (e) { assert.ok(!e.message.includes(SESSION), "session leaked"); assert.match(e.message, /138\*\*\*\*5678/) }
})
test("hardening B6 redact: masks plain / +86 / 86 prefixed phone numbers", () => {
  assert.match(redact("phone 13812345678 end"), /138\*\*\*\*5678/)
  assert.match(redact("phone +8613812345678 end"), /138\*\*\*\*5678/)
  assert.match(redact("phone 8613812345678 end"), /138\*\*\*\*5678/)
  assert.ok(!redact("+8613812345678").includes("+8613812345678"))
})

// ── api B3/B4: ledger complete guard + cross-page dedup ───────────────────
const TODAY = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
const debit = (id, cycle = TODAY) => ({ id, direction: "debit", consumeSource: "daily", dailyCycleDate: cycle, pointsActual: 10 })
const ledgerFetcher = (pages) => async (url) => {
  const m = /pageNo=(\d+)/.exec(String(url)); const p = pages[Number(m[1]) - 1]
  return jsonRes(200, { code: "000000", data: p })
}
test("api B3 ledger: empty list with total>0 is partial, not complete", async () => {
  const r = await fetchDailyLedger(SESSION, TODAY, ledgerFetcher([{ list: [], total: 37 }]))
  assert.equal(r.partial, true)
})
test("api B3 ledger: a full page is not completed by an under-reporting total", async () => {
  const page1 = { list: Array.from({ length: 50 }, (_, i) => debit(i + 1)), total: 10 }
  const r = await fetchDailyLedger(SESSION, TODAY, ledgerFetcher([page1, { list: [], total: 10 }]))
  assert.equal(r.partial, true)
})
test("api B4 ledger: cross-page duplicate ids are deduped (no double counting)", async () => {
  const page1 = { list: Array.from({ length: 50 }, (_, i) => debit(i + 1)), total: 60 }
  const page2 = { list: Array.from({ length: 20 }, (_, i) => debit(i + 41)), total: 60 } // ids 41..60, 10 dup
  const r = await fetchDailyLedger(SESSION, TODAY, ledgerFetcher([page1, page2]))
  assert.equal(r.partial, false)
  assert.equal(r.consumed, 600, "60 unique rows * 10 = 600, not 700")
})

// ── api B5: dailyBalance malformed -> null, absent -> 0 ───────────────────
test("api B5 fetchBalances: malformed dailyBalance returns null; absent defaults to 0", async () => {
  const bad = await fetchBalances(SESSION, async () => jsonRes(200, { code: "000000", data: { balance: 500, dailyBalance: "garbage", availableBalance: 500 } }))
  assert.equal(bad, null)
  const absent = await fetchBalances(SESSION, async () => jsonRes(200, { code: "000000", data: { balance: 500, availableBalance: 500 } }))
  assert.equal(absent.daily, 0)
  const zero = await fetchBalances(SESSION, async () => jsonRes(200, { code: "000000", data: { balance: 500, dailyBalance: 0, availableBalance: 500 } }))
  assert.equal(zero.daily, 0)
})

// ── invite B8/B7: case normalization + atomic tmp ─────────────────────────
test("invite B8: codes stored uppercase; own code not re-added via uppercase fallback", () => {
  const dir = mkdtempSync(join(tmpdir(), "loomy-inv9-")); const path = join(dir, "invites.json")
  try {
    rememberInviteCodes(["j2qc44"], { owner: ownerTag("A"), path })
    assert.equal(loadInviteStore(path)[0].code, "J2QC44")
    const cand = inviteCandidates("A", { path, fallback: ["J2QC44"] })
    assert.ok(!cand.some((c) => c.code === "J2QC44"), "own code must not return via fallback")
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
test("invite B7: repeated writes leave no residual .tmp and store stays parseable", () => {
  const dir = mkdtempSync(join(tmpdir(), "loomy-inv9b-")); const path = join(dir, "invites.json")
  try {
    for (let i = 0; i < 20; i++) rememberInviteCodes(["CODE" + i], { owner: ownerTag("A"), path })
    assert.ok(existsSync(path))
    assert.ok(loadInviteStore(path).length >= 20)
    assert.ok(!readdirSync(dir).some((f) => f.endsWith(".tmp")), "no residual tmp")
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// ── state BUG-1: quotaToRemember must not downgrade an authoritative quota ──
test("state BUG-1 quotaToRemember: derived value does not overwrite credential current-cycle quota", () => {
  const value = { _quota: { known: true, value: 480, cycleDate: TODAY, source: "derived" } }
  const credHas = { dailyQuota: 500, dailyCycleDate: TODAY }
  assert.equal(quotaToRemember(value, credHas), undefined)
  const credEmpty = { dailyQuota: undefined, dailyCycleDate: undefined }
  assert.deepEqual(quotaToRemember(value, credEmpty), { dailyQuota: 480, dailyCycleDate: TODAY })
})

// ── state BUG-2: optionToggled detects a real toggle, ignores no-team accounts ──
test("state BUG-2 optionToggled: true on real toggle, false for no-team / first observation", async () => {
  let opt = true
  const ctrl = createTeamModeController({ readOption: () => opt })
  const cred = { session: SESSION, uid: "u1" }
  const teamIdent = { code: "000000", data: { currentTeamId: "T1", teams: [{ teamId: "T1", status: "active" }] } }
  const fetcher = async () => jsonRes(200, teamIdent)
  assert.equal(ctrl.optionToggled(cred), false, "first observation: no record -> false")
  await ctrl.sync(cred, fetcher) // records optionOn = !!current = true
  assert.equal(ctrl.optionToggled(cred), false, "option matches recorded -> false")
  opt = false
  assert.equal(ctrl.optionToggled(cred), true, "user toggled -> true")
  const personal = createTeamModeController({ readOption: () => true })
  const personalIdent = { code: "000000", data: { currentTeamId: "", teams: [] } }
  await personal.sync(cred, async () => jsonRes(200, personalIdent))
  assert.equal(personal.optionToggled(cred), false, "no teams -> toggle not shown -> false")
})