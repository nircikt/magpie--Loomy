import assert from "node:assert/strict"
import test from "node:test"

import { createGithubBridgeTools } from "../src/github-bridge.mjs"

test("github tools exist with valid JSON Schema args", () => {
  const tools = createGithubBridgeTools()
  assert.deepEqual(Object.keys(tools).sort(), ["github_push", "github_read", "github_write"])
  for (const tool of Object.values(tools)) {
    assert.equal(typeof tool.description, "string")
    assert.equal(tool.args.type, "object")
    assert.ok(Array.isArray(tool.args.required))
    assert.equal(typeof tool.execute, "function")
  }
})

test("github_read rejects malformed repo without touching the network", async () => {
  const tools = createGithubBridgeTools()
  const bad = await tools.github_read.execute({ repo: "not-a-repo", path: "README.md" }, {})
  assert.equal(bad.ok, false)
  assert.match(bad.error, /owner\/name/)
})

test("github_write validates required fields before any request", async () => {
  const tools = createGithubBridgeTools()
  const noPath = await tools.github_write.execute({ repo: "a/b", content: "x", message: "m" }, {})
  assert.equal(noPath.ok, false)
  const noMessage = await tools.github_write.execute({ repo: "a/b", path: "f.txt", content: "x", message: "" }, {})
  assert.equal(noMessage.ok, false)
})

test("github_push rejects empty files and bad local_dir before any request", async () => {
  const tools = createGithubBridgeTools()
  const empty = await tools.github_push.execute({ repo: "a/b", local_dir: process.cwd(), files: [], message: "m" }, {})
  assert.equal(empty.ok, false)
  const badDir = await tools.github_push.execute({ repo: "a/b", local_dir: "Z:/definitely-not-here-xyz", files: ["x.txt"], message: "m" }, {})
  assert.equal(badDir.ok, false)
})
