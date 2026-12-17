import test from "node:test"
import assert from "node:assert/strict"

import { rewordErrorText, upstreamMessageOf, upstreamTextOf } from "../src/error-body.mjs"

test("错误体消息字段：统一认 error.message / error.desc / desc / message / msg", () => {
  for (const payload of [
    { error: { message: "A" } },
    { error: { desc: "A" } },
    { error: { msg: "A" } },
    { desc: "A" },
    { message: "A" },
    { msg: "A" },
  ]) {
    assert.equal(upstreamMessageOf(JSON.stringify(payload)), "A")
  }
  assert.equal(upstreamMessageOf("plain text"), "plain text")
  assert.equal(upstreamMessageOf(JSON.stringify({ error: { type: "no_provider_error" } })), "")
})

test("分类文本在 JSON 没有消息字段时回退整份原文，保留机器标记", () => {
  assert.equal(upstreamTextOf(JSON.stringify({ error: { type: "no_provider_error" } })), '{"error":{"type":"no_provider_error"}}')
  assert.equal(upstreamTextOf(JSON.stringify({ error: { message: "busy" }, extra: "x" })), "busy")
})

test("改写只动第一个消息字段，保留其它结构", () => {
  const out = rewordErrorText(
    JSON.stringify({ error: { message: "内容太长了", type: "invalid_request_error" }, echo: "内容太长了" }),
    /^内容太长(了)?/,
    "上下文超出长度限制",
  )
  const payload = JSON.parse(out)
  assert.equal(payload.error.message, "上下文超出长度限制")
  assert.equal(payload.error.type, "invalid_request_error")
  assert.equal(payload.echo, "内容太长了", "回声字段不能被裸替换")
})
