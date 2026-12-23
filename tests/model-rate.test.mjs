// 0.5.5 回归：2026-12-24 上游把倍率从展示名后缀迁到桌面端目录的
// `display_multiplier`，最新的模型（deepseek-v4.1-flash-1214 / Hy4-Flash 等）
// 不能再靠解析 `(xN.N)` 拿到倍率，必须优先读 `/api/v1/desktop/models`。

import test from "node:test"
import assert from "node:assert/strict"
import { pathToFileURL } from "node:url"
import { parseModels, liveModels } from "../src/models.mjs"
import { fetchModels } from "../src/api.mjs"

const FAKE_SESSION = "a".repeat(32)

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  })
}

test("parseModels: display_multiplier 是倍率首选来源，格式化为 xN.N", () => {
  const rows = [
    { id: "deepseek-v4.1-flash-1214", name: "DeepSeek V4.1 Flash 1214", type: "chat", display_multiplier: 2,
      capabilities: { reasoning: true, function_calling: true, input_modalities: ["text"], output_modalities: ["text"] } },
    { id: "Hy4-Flash", name: "Hy4 Flash", type: "chat", display_multiplier: 0.5,
      capabilities: { reasoning: true, function_calling: true, input_modalities: ["text"], output_modalities: ["text"] } },
    { id: "GLM-5.3-Flash", name: "GLM 5.3 Flash", type: "chat", display_multiplier: "0.8",
      capabilities: { reasoning: true, function_calling: true, input_modalities: ["text"], output_modalities: ["text"] } },
  ]
  const byId = Object.fromEntries(parseModels({ data: rows }).map((m) => [m.id, m]))
  assert.equal(byId["deepseek-v4.1-flash-1214"].rate, "x2.0")
  assert.equal(byId["Hy4-Flash"].rate, "x0.5")
  assert.equal(byId["GLM-5.3-Flash"].rate, "x0.8")
})

test("parseModels: 没有 display_multiplier 时仍认展示名后缀；0/空值不伪造倍率", () => {
  const rows = [
    { id: "legacy", name: "Legacy(x3.0)", type: "chat", display_multiplier: 0 },
    { id: "override", name: "Override(x9.9)", type: "chat", display_multiplier: 1 },
    { id: "none", name: "No Rate", type: "chat", display_multiplier: "" },
  ]
  const byId = Object.fromEntries(parseModels({ data: rows }).map((m) => [m.id, m]))
  assert.equal(byId.legacy.rate, "x3.0", "0 是「没给」，回退名字后缀")
  assert.equal(byId.override.rate, "x1.0", "display_multiplier 优先于名字后缀")
  assert.equal(byId.none.rate, undefined)
  assert.equal(byId.override.free, false, "倍率数值本身不等于免费声明")
})

test("fetchModels: 优先读 /api/v1/desktop/models，拿不到再回退 /api/v1/models", async () => {
  const calls = []
  const fetcher = async (url) => {
    calls.push(String(url))
    if (String(url).includes("/desktop/models")) {
      return jsonResponse({ object: "list", data: [
        { id: "deepseek-v4.1-flash-1214", name: "DeepSeek V4.1 Flash 1214", type: "chat", display_multiplier: 2,
          capabilities: { reasoning: true, function_calling: true, input_modalities: ["text"], output_modalities: ["text"] } },
      ] })
    }
    return new Response("404 page not found", { status: 404 })
  }
  const rows = await fetchModels(FAKE_SESSION, fetcher)
  assert.ok(calls[0].includes("/desktop/models"), "第一请求必须是桌面端目录")
  assert.equal(rows.length, 1)
  assert.equal(rows[0].id, "deepseek-v4.1-flash-1214")
  assert.equal(rows[0].rate, "x2.0")
})

test("fetchModels: 桌面端 404 时回退旧目录", async () => {
  const fetcher = async (url) => String(url).includes("/desktop/models")
    ? new Response("404", { status: 404 })
    : jsonResponse({ data: [{ id: "GLM-5.3-Flash", name: "GLM 5.3 Flash(x0.8)", type: "chat" }] })
  const rows = await fetchModels(FAKE_SESSION, fetcher)
  assert.equal(rows[0].id, "GLM-5.3-Flash")
  assert.equal(rows[0].rate, "x0.8")
})

test("liveModels: 桌面端倍率覆盖静态表的旧倍率，且新模型不再空着", async () => {
  const fetcher = async () => jsonResponse({ object: "list", data: [
    { id: "spark-x2.6", name: "Spark X2.6", type: "chat", display_multiplier: 1,
      context_length: 1048576, max_output_tokens: 131072,
      capabilities: { reasoning: false, function_calling: true, input_modalities: ["text"], output_modalities: ["text"] } },
    { id: "deepseek-v4.1-flash-1214", name: "DeepSeek V4.1 Flash 1214", type: "chat", display_multiplier: 2,
      context_length: 1000000, max_output_tokens: 393216,
      reasoning_efforts: ["none", "low", "high"],
      capabilities: { reasoning: true, vision: true, function_calling: true, input_modalities: ["text", "image"], output_modalities: ["text"] } },
  ] })
  const fallback = { "spark-x2.6": { rate: "x9.9", limit: { context: 1048576, output: 131072 }, capabilities: {}, variants: {} } }
  const m = await liveModels(FAKE_SESSION, fallback, fetcher)
  assert.equal(m["spark-x2.6"].rate, "x1.0", "上游给的倍率必须压过静态表旧值")
  assert.equal(m["deepseek-v4.1-flash-1214"].rate, "x2.0", "新模型倍率不再为空")
})
