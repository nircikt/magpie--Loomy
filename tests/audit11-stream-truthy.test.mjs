// Round-11 (d): stream must be truthy-detected, and stream usage must be requested.
// AI SDK / curl / some gateways send `stream:"true"` or `stream:1`. With the old
// `=== true` check those requests were classified as non-streaming and a JSON
// completion body was returned unchanged -> "did not stream" on the client.
import test from "node:test"
import assert from "node:assert/strict"

process.env.LOOMY_BUSY_DELAYS = "1,1,1"
process.env.LOOMY_BUSY_BUDGET_MS = "50"
process.env.LOOMY_BUSY_MAX_WAIT_MS = "50"

const { chatFetch } = await import("../src/chat.mjs?r11d=2")

const CHAT_URL = "https://loomyad.xunfei.cn/api/v1/chat/completions"
const SESSION = "e".repeat(32)

const COMPLETION = JSON.stringify({
  id: "chatcmpl-x",
  object: "chat.completion",
  created: 1,
  model: "deepseek-v4.1-flash-1017",
  choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "hello" } }],
  usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
})

async function run(streamValue, fetcher) {
  const body = JSON.stringify({
    model: "deepseek-v4.1-flash-1017",
    messages: [{ role: "user", content: "hi" }],
    ...(streamValue === undefined ? {} : { stream: streamValue }),
  })
  return chatFetch({
    input: CHAT_URL,
    init: { method: "POST", headers: {}, body },
    credential: null, session: SESSION, usageValue: undefined, fetcher,
  })
}

for (const value of [true, "true", 1]) {
  test(`E stream:${JSON.stringify(value)} folds JSON completion into SSE`, async () => {
    let sent
    const fetcher = async (_url, init) => {
      sent = JSON.parse(init.body)
      return new Response(COMPLETION, {
        status: 200, headers: { "content-type": "application/json" },
      })
    }
    const res = await run(value, fetcher)
    assert.equal(sent.stream_options?.include_usage, true, "流式必须请求 usage")
    const text = await res.text()
    assert.match(res.headers.get("content-type") ?? "", /event-stream/, "必须折成 SSE")
    assert.ok(text.length > 10)
    assert.match(text, /hello/, "正文保留")
    assert.match(text, /"total_tokens":8/, "usage 帧保留")
  })
}

test("E4 an explicit stream_options is merged, not overwritten", async () => {
  let sent
  const fetcher = async (_url, init) => {
    sent = JSON.parse(init.body)
    return new Response(COMPLETION, { status: 200, headers: { "content-type": "application/json" } })
  }
  const body = JSON.stringify({
    model: "deepseek-v4.1-flash-1017",
    messages: [{ role: "user", content: "hi" }],
    stream: "true",
    stream_options: { custom: 1, include_usage: false },
  })
  await chatFetch({
    input: CHAT_URL, init: { method: "POST", headers: {}, body },
    credential: null, session: SESSION, usageValue: undefined, fetcher,
  })
  assert.equal(sent.stream_options.custom, 1, "用户字段保留")
  assert.equal(sent.stream_options.include_usage, false, "显式值优先")
})

test("E5 non-stream request is untouched (no stream_options injected)", async () => {
  let sent
  const fetcher = async (_url, init) => {
    sent = JSON.parse(init.body)
    return new Response(COMPLETION, { status: 200, headers: { "content-type": "application/json" } })
  }
  const res = await run(false, fetcher)
  assert.equal(sent.stream_options, undefined)
  const payload = await res.json()
  assert.equal(payload.object, "chat.completion", "非流式原样交回 JSON")
})
