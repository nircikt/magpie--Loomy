// SSE 空闲看门狗回归锁（2026-12-10 自检补）：
//    - 真实 data: 持续到达时不被误杀
//    - 首字后只有 keepalive（无新 data）→ 按时中断，不等 300s 总超时
//    - SSE 头已到但零 data:（只 keepalive）→ 首帧看门狗也要按时中断（C4 盲区）
process.env.LOOMY_SSE_IDLE_MS = "120"
process.env.LOOMY_SSE_FIRST_MS = "120"
const { chatFetch } = await import("../src/chat.mjs")
const test = (await import("node:test")).test
const assert = (await import("node:assert/strict")).default

function sseFetcher(chunks, closeAtEnd) {
  return async () => {
    const stream = new ReadableStream({
      start(c) {
        let i = 0
        const tick = () => {
          if (i >= chunks.length) {
            if (closeAtEnd) c.close() // 否则故意挂住，模拟上游首字后失联
            return
          }
          c.enqueue(new TextEncoder().encode(chunks[i++]))
          setTimeout(tick, 20) // 每次都排下一次：最后一块之后才判断是否 close/挂住
        }
        tick()
      },
    })
    return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } })
  }
}

const base = {
  input: "https://loomyad.xunfei.cn/api/v1/chat/completions",
  init: { method: "POST", headers: {}, body: "{}" },
  credential: { session: "a".repeat(32) },
  session: "a".repeat(32),
  usageValue: undefined,
  dedupe: false,
}

test("真实 data: 持续到达时，看门狗不误杀，流完整读完", async () => {
  const response = await chatFetch({
    ...base,
    fetcher: sseFetcher(["data: one\n\n", "data: two\n\n", "data: [DONE]\n\n"], true),
  })
  const text = await response.text()
  assert.match(text, /data: \[DONE\]/)
  assert.equal(response.status, 200)
})

test("首字后只有 keepalive、无新 data: → 空闲看门狗中断流", async () => {
  const response = await chatFetch({
    ...base,
    fetcher: sseFetcher(["data: first\n\n", ": keepalive\n\n", ": keepalive\n\n"], false),
  })
  const reader = response.body.getReader()
  await assert.rejects(
    (async () => {
      while (true) {
        const { done } = await reader.read()
        if (done) break
      }
    })(),
    /空闲超时/,
  )
})

test("SSE 头已到但零 data:（只 keepalive）→ 首帧看门狗中断流", async () => {
  const response = await chatFetch({
    ...base,
    fetcher: sseFetcher([": keepalive\n\n", ": keepalive\n\n", ": keepalive\n\n"], false),
  })
  const reader = response.body.getReader()
  await assert.rejects(
    (async () => {
      while (true) {
        const { done } = await reader.read()
        if (done) break
      }
    })(),
    /空闲超时/,
  )
})
