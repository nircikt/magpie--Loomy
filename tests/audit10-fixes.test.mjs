// Round-10 self-audit (2026-12-11) regression locks. ASCII-only to avoid encoding drift.
import test from "node:test"
import assert from "node:assert/strict"

const SESSION = "a".repeat(32)
const URL = "https://loomyad.xunfei.cn/api/v1/chat/completions"
const enc = new TextEncoder()
const sseRes = (stream) => new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })

// ── C1: total cap disabled (LOOMY_SSE_TOTAL_MS=0) + backpressure must not kill ──
// Before the fix, arm() did setTimeout(fire, Infinity) while paused; Node clamps
// Infinity to 1ms, so any slow consumer was killed with "Infinity s" idle error.
test("C1 watchdog: TOTAL=0 + slow consumer completes (no Infinity->1ms clamp kill)", async () => {
  process.env.LOOMY_SSE_TOTAL_MS = "0"
  process.env.LOOMY_SSE_IDLE_MS = "5000"
  process.env.LOOMY_SSE_FIRST_MS = "5000"
  const { chatFetch: cf } = await import("../src/chat.mjs?c1=1")
  delete process.env.LOOMY_SSE_TOTAL_MS; delete process.env.LOOMY_SSE_IDLE_MS; delete process.env.LOOMY_SSE_FIRST_MS
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(enc.encode("data: one\n\n"))
      setTimeout(() => { try { c.enqueue(enc.encode("data: two\n\n")); c.close() } catch { /* cancelled */ } }, 40)
    },
  })
  const res = await cf({
    input: URL, init: { method: "POST", headers: {}, body: JSON.stringify({ model: "x", messages: [{ role: "user", content: "hi" }], stream: true }) },
    credential: { session: SESSION }, session: SESSION, usageValue: null, dedupe: false, fetcher: async () => sseRes(stream),
  })
  // Slow consumer: wait 20ms BEFORE first read so the pump pauses on chunk 1.
  await new Promise(r => setTimeout(r, 20))
  const text = await res.text()
  assert.match(text, /data: one/)
  assert.match(text, /data: two/)
})

// ── C2: toggle-forced refetch must respect the identity circuit breaker ──────
// Before the fix, a flipped team switch kept optionToggled()=true while the identity
// sync was failing (breaker open, optionOn never updated), so EVERY models() call
// bypassed the fresh cache and re-hit /models -- re-introducing the storm the breaker
// exists to prevent. With the fix, the forced refetch is deferred while the breaker is open.
test("C2 models: toggle during identity outage does not bypass cache while breaker open", async () => {
  const { LoomyAuthPlugin, _internal } = await import("../index.mjs")
  _internal.resetCaches()
  const json = (status, payload) => new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } })
  const enotfound = () => Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } })
  const CATALOG = { object: "list", data: [{ id: "GLM-5.3-Flash", name: "GLM", type: "chat", context_length: 1048576 }] }
  const TEAM = { code: "000000", data: { currentTeamId: "T1", teams: [{ teamId: "T1", status: "active" }] } }
  let identityUp = true
  let opt = true
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = String(url); calls.push(u)
    if (u.includes("/user/identity")) return identityUp ? json(200, TEAM) : Promise.reject(enotfound())
    if (u.includes("/api/v1/models")) return json(200, CATALOG)
    throw new Error("unexpected url: " + u)
  }
  try {
    const plugin = await LoomyAuthPlugin({ client: { app: { log: () => {} } }, magpie: { option: () => opt } })
    const auth = { type: "oauth", access: "S-c2-breaker" }
    // 1) healthy first call: sync records optionOn=true, catalog cached
    const first = await plugin.provider.models({ id: "loomy" }, { auth })
    assert.ok(first["GLM-5.3-Flash"])
    // 2) user flips the switch AND identity goes down
    opt = false
    identityUp = false
    // this call forces a refetch (toggle, breaker not yet open): sync fails -> breaker opens
    await plugin.provider.models({ id: "loomy" }, { auth })
    const before = calls.length
    // 3) breaker now open; toggle still reads true. Must serve cache with ZERO network.
    const again = await plugin.provider.models({ id: "loomy" }, { auth })
    assert.ok(again["GLM-5.3-Flash"])
    assert.equal(calls.length, before, "breaker open: toggle must not bypass the fresh cache")
  } finally {
    globalThis.fetch = original
    _internal.resetCaches()
  }
})