// Round-10 regression locks, part 2 (ASCII-only). Each case failed before the fix.
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { busyDelayMs, retryAfterMs } from "../src/resilience.mjs"
import { quotaToRemember } from "../src/usage.mjs"
import { redact } from "../src/hardening.mjs"
import { stripOfficialSoulPrompt, _internal as promptInternal } from "../src/prompt.mjs"
import { fetchDailyLedger, fetchBalances } from "../src/api.mjs"
import { _pure } from "../src/pure.mjs"
import { createTeamModeController, resetTeamModeState } from "../src/team-mode.mjs"

const SESSION = "b".repeat(32)
const TODAY = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
const okJson = (data) => new Response(JSON.stringify({ code: "000000", data }), {
  status: 200, headers: { "content-type": "application/json" },
})

// (1) unset LOOMY_BUSY_DELAYS produced [""] -> [0]; every busy retry fired instantly.
test("R10-1 busy backoff keeps its defaults when LOOMY_BUSY_DELAYS is unset", () => {
  const delays = [0, 1, 2].map((i) => busyDelayMs(i, { jitter: 0 }))
  assert.deepEqual(delays, [700, 1600, 3200])
})

// (9) a negative Retry-After was clamped to 0 -> immediate retry against a busy upstream.
test("R10-9 negative / past Retry-After is ignored, not turned into 0", () => {
  const h = (v) => ({ headers: { get: (k) => (k.toLowerCase() === "retry-after" ? v : null) } })
  assert.equal(retryAfterMs(h("-5")), undefined)
  assert.equal(retryAfterMs(h("0")), undefined)
  assert.equal(retryAfterMs(h(new Date(Date.now() - 60_000).toUTCString())), undefined)
  assert.ok(retryAfterMs(h("3")) >= 2000)
})

// (A1) mergeQuotaReadings labels credential-derived readings "checkin", so the old
// exemption let a slow derived compute overwrite a fresh authoritative quota.
test("R10-A1 a derived quota never downgrades the credential's own reading", () => {
  const cred = { dailyQuota: 600, dailyCycleDate: TODAY }
  const derived = { _quota: { known: true, value: 500, cycleDate: TODAY, source: "checkin" } }
  assert.equal(quotaToRemember(derived, cred), undefined)
})

// (A2) an empty page with no reported total was treated as a complete ledger.
test("R10-A2 empty ledger page without total stays partial", async () => {
  const out = await fetchDailyLedger(SESSION, TODAY, async () => okJson({ list: [] }))
  assert.equal(out.partial, true)
  assert.equal(out.consumed, 0)
})

// (A3) a negative availableBalance was passed through as the display total.
test("R10-A3 negative availableBalance falls back to permanent + daily", async () => {
  const out = await fetchBalances(SESSION, async () => okJson({
    permanentBalance: 500, balance: 500, dailyBalance: 200, availableBalance: -10,
  }))
  assert.equal(out.total, 700)
})

// (5) numeric business codes were dropped, so a 200 + code 100002 looked like success.
test("R10-5 numeric auth code is recognised", () => {
  assert.equal(_pure.businessCode({ code: 100002 }), "100002")
  assert.equal(_pure.businessCode({ code: " 020002 " }), "020002")
  assert.equal(_pure.businessCode({ code: {} }), "")
})

// checkinOutcome fabricated "0/5000" and "+0" when upstream omitted the numbers.
test("R10-checkin no fabricated zero when upstream omits balance/quota", () => {
  const done = _pure.checkinOutcome({ ok: true, alreadyProcessed: true, dailyQuota: 5000 })
  assert.equal(done.outcome, "done")
  assert.doesNotMatch(done.message, /0\/5000/)
  const claimed = _pure.checkinOutcome({ ok: true, alreadyProcessed: false })
  assert.equal(claimed.outcome, "claimed")
  assert.equal(claimed.credit, undefined)
  assert.doesNotMatch(claimed.message, /\+0/)
})

// (7) redact missed prefixed sessions, upper-case key prefixes and +86 / spaced phones.
test("R10-7 redaction covers prefixed tokens and phone variants", () => {
  const hex = "c".repeat(32)
  for (const s of [`sess_${hex}`, `SK-AbCdEf123456`, "Bearer abcdefghijklmnop"]) {
    assert.ok(!redact(s).includes(s.slice(-12)), "leaked: " + s)
  }
  for (const p of ["13812345678", "+8613812345678", "0086 138 1234 5678", "138-1234-5678"]) {
    assert.ok(!/1234/.test(redact("call " + p)), "phone leaked: " + p)
  }
})

// (BUG-5) HTML-escaped markers slipped past the fast path, so the soul prompt survived.
test("R10-prompt escaped marker variants are detected", () => {
  const { MARKERS, VARIANTS } = promptInternal
  assert.ok(VARIANTS.length >= MARKERS.length * 3)
  const escaped = MARKERS.map((m) => m.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"))
  const body = JSON.stringify({ messages: [{ role: "system", content: escaped.join("\n") + "\n" + "x".repeat(400) }] })
  assert.notEqual(stripOfficialSoulPrompt(body), null)
})

// (BUG-2) observation records were instance-private while the catalog cache is shared.
test("R10-team a second controller still sees the recorded team state", async () => {
  resetTeamModeState()
  const json = (data) => new Response(JSON.stringify({ code: "000000", data }))
  const fetcher = async () => json({ currentTeamId: "T1", teams: [{ teamId: "T1", status: "active" }] })
  const a = createTeamModeController({ readOption: () => true })
  await a.sync({ session: "s-r10-team", uid: "u" }, fetcher)
  const b = createTeamModeController({ readOption: () => true })
  assert.equal(b.stateOf({ session: "s-r10-team", uid: "u" }).current, "T1", "reload/dual-instance must not lose the team state")
  resetTeamModeState()
})

// first observation must also cover "previous exists but teams was empty".
test("R10-team empty previous membership still counts as first observation", async () => {
  resetTeamModeState()
  const json = (data) => new Response(JSON.stringify({ code: "000000", data }))
  const cred = { session: "s-r10-first", uid: "u" }
  let teams = []
  let current = ""
  const posts = []
  const fetcher = async (url, init) => {
    const path = new URL(url).pathname
    if (path.endsWith("/identity")) return json({ currentTeamId: current, teams })
    posts.push(init.body)
    current = JSON.parse(init.body).teamId ?? ""
    return json({})
  }
  const c = createTeamModeController({ readOption: () => false })
  await c.sync(cred, fetcher)          // no membership yet
  teams = [{ teamId: "T1", status: "active" }]
  current = "T1"
  await c.sync(cred, fetcher)          // first real observation: must NOT POST
  assert.equal(posts.length, 0, "first real observation must not switch the server identity")
  resetTeamModeState()
})

// (BUG-6) loader returned {} when signed out -> host hit upstream with a placeholder key.
test("R10-6 signed-out loader answers 401 sign_in_required", async () => {
  const { LoomyAuthPlugin } = await import("../index.mjs")
  const plugin = await LoomyAuthPlugin({ client: { app: { log: () => {} } }, magpie: { option: () => true } })
  const loader = await plugin.auth.loader(async () => null, { id: "loomy" })
  const res = await loader.fetch("https://loomyad.xunfei.cn/api/v1/chat/completions", {})
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("X-Magpie-Sign-In"), "expired")
  assert.equal((await res.json()).error.code, "sign_in_required")
})

// (6) caller abort after the SSE was handed back left upstream generating (and billing).
test("R10-6b caller abort cancels the upstream SSE reader", async () => {
  const { chatFetch } = await import("../src/chat.mjs?r10abort=1")
  let cancelled = false
  const enc = new TextEncoder()
  const stream = new ReadableStream({
    start(c) { c.enqueue(enc.encode("data: one\n\n")) },
    cancel() { cancelled = true },
  })
  const ac = new AbortController()
  const res = await chatFetch({
    input: "https://loomyad.xunfei.cn/api/v1/chat/completions",
    init: { method: "POST", headers: {}, signal: ac.signal, body: JSON.stringify({ model: "x", messages: [{ role: "user", content: "hi" }], stream: true }) },
    credential: { session: SESSION }, session: SESSION, usageValue: null, dedupe: false,
    fetcher: async () => new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
  })
  const reader = res.body.getReader()
  await reader.read()
  ac.abort()
  await assert.rejects(reader.read())
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(cancelled, true, "upstream reader must be cancelled when the caller aborts")
})

// (BUG-8) the shipped package could not run its own checks.
test("R10-8 package ships its check scripts and not the publish tool", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  assert.ok(pkg.files.includes("scripts"))
  assert.ok(pkg.files.includes("tests"))
  assert.ok(!pkg.files.includes("publish-npm.mjs"))
})

// (BUG-7) CI never ran the repo's own two gates.
test("R10-7ci CI runs both local gates", () => {
  const yml = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8")
  assert.match(yml, /node scripts\/check\.mjs \./)
  assert.match(yml, /node scripts\/check-ua\.mjs \./)
})
