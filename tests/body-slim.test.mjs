import assert from "node:assert/strict"
import test from "node:test"

import { dedupeMessages, slimChatBody } from "../src/body-slim.mjs"

test("① 相邻完全相同消息只留一条", () => {
  const m = [
    { role: "user", content: "A" },
    { role: "user", content: "A" },
    { role: "assistant", content: "B" },
  ]
  assert.deepEqual(dedupeMessages(m), [
    { role: "user", content: "A" },
    { role: "assistant", content: "B" },
  ])
})

test("② 多份相同 system 只留一份", () => {
  const m = [
    { role: "system", content: "你是助手" },
    { role: "system", content: "你是助手" },
    { role: "user", content: "hi" },
  ]
  const out = dedupeMessages(m)
  assert.equal(out.length, 2)
  assert.equal(out[0].content, "你是助手")
})

test("③ 整体重复（前半==后半）保留完整上下文，不砍半", () => {
  const m = [
    { role: "user", content: "Q1" },
    { role: "assistant", content: "A1" },
    { role: "user", content: "Q1" },
    { role: "assistant", content: "A1" },
  ]
  assert.equal(dedupeMessages(m), m)
})

test("不重复时返回原数组（引用相等）", () => {
  const m = [
    { role: "user", content: "Q1" },
    { role: "assistant", content: "A1" },
    { role: "user", content: "Q2" },
  ]
  assert.equal(dedupeMessages(m), m)
})

test("相邻重复但整体不等长：只折叠相邻", () => {
  const m = [
    { role: "user", content: "Q1" },
    { role: "assistant", content: "A1" },
    { role: "user", content: "Q1" },
    { role: "user", content: "Q1" },
  ]
  assert.equal(dedupeMessages(m).length, 3)
})

test("slimChatBody：无重复/非 JSON/无 messages 都返回 null", () => {
  assert.equal(slimChatBody(JSON.stringify({ model: "x", messages: [{ role: "user", content: "hi" }] }), { minBytes: 1 }), null)
  assert.equal(slimChatBody("hello", { minBytes: 1 }), null)
  assert.equal(slimChatBody('{"model":"x"}', { minBytes: 1 }), null)
})

test("slimChatBody：改写后保留其它字段", () => {
  const body = {
    model: "DeepSeek-V4.1-Flash",
    max_tokens: 1024,
    messages: [
      { role: "system", content: "S" },
      { role: "system", content: "S" },
      { role: "user", content: "hi" },
    ],
  }
  const out = slimChatBody(JSON.stringify(body), { minBytes: 1 })
  const parsed = JSON.parse(out)
  assert.equal(parsed.model, "DeepSeek-V4.1-Flash")
  assert.equal(parsed.max_tokens, 1024)
  assert.equal(parsed.messages.length, 2)
})

test("工具调用链不得被去重（content 为空、tool 结果相同）", () => {
  // 实测复现的 P0：只按 role+content 判重会把第二条 tool_calls + tool 结果整段删掉。
  const m = [
    { role: "assistant", content: "", tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{\"p\":1}" } }] },
    { role: "tool", tool_call_id: "call_1", content: "ok" },
    { role: "assistant", content: "", tool_calls: [{ id: "call_2", type: "function", function: { name: "read", arguments: "{\"p\":2}" } }] },
    { role: "tool", tool_call_id: "call_2", content: "ok" },
  ]
  assert.equal(dedupeMessages(m), m) // 原数组引用返回 = 一条都没动
})

test("工具链参与整段判重时也不砍半", () => {
  const call = (id) => ({ role: "assistant", content: "", tool_calls: [{ id, type: "function", function: { name: "x", arguments: "{}" } }] })
  const m = [call("a"), { role: "tool", tool_call_id: "a", content: "ok" },
             call("b"), { role: "tool", tool_call_id: "b", content: "ok" }]
  assert.equal(dedupeMessages(m).length, 4)
})

test("工具消息与普通相邻重复混排：只删普通重复", () => {
  const m = [
    { role: "user", content: "A" },
    { role: "user", content: "A" },
    { role: "tool", tool_call_id: "c", content: "ok" },
    { role: "tool", tool_call_id: "c", content: "ok" },
    { role: "user", content: "B" },
  ]
  assert.equal(dedupeMessages(m).length, 4)
})

test("默认阈值 1024：2KB 重复请求处理，500B 快路径跳过", () => {
  const pad = "长".repeat(600)
  const big = JSON.stringify({
    model: "x",
    messages: [
      { role: "system", content: pad },
      { role: "system", content: pad },
      { role: "user", content: "hi" },
    ],
  })
  assert.ok(big.length > 1024)
  assert.ok(slimChatBody(big) !== null)

  const small = JSON.stringify({
    model: "x",
    messages: [
      { role: "system", content: "S" },
      { role: "system", content: "S" },
      { role: "user", content: "hi" },
    ],
  })
  assert.ok(small.length < 1024)
  assert.equal(slimChatBody(small), null)
})

test("多轮合法历史里重复提问不得被全局折叠", () => {
  const pad = "上下文".repeat(500)
  const body = JSON.stringify({
    model: "loomy/GLM-5.3-Flash",
    messages: [
      { role: "system", content: pad },
      { role: "user", content: "同样的续写请求" },
      { role: "assistant", content: "第一次回答" },
      { role: "user", content: "同样的续写请求" },
      { role: "assistant", content: "第二次回答" },
    ],
  })
  assert.equal(slimChatBody(body), null, "相同问题出现在不同轮次是正常上下文，不能删")
})
