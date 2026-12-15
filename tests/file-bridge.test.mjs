import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { createFileBridgeTools } from "../src/file-bridge.mjs"

test("file bridge reads, writes, patches and lists only inside the root", async () => {
  const parent = await mkdtemp(path.join(os.tmpdir(), "loomy-file-bridge-"))
  const root = path.join(parent, "workspace")
  try {
    const tools = createFileBridgeTools({ getRoot: () => root })
    const ctx = { directory: parent }

    const written = await tools.file_write.execute({ path: "notes/hello.txt", content: "alpha beta" }, ctx)
    assert.equal(written.ok, true)
    assert.equal(written.path, path.join("notes", "hello.txt"))
    assert.equal(await readFile(path.join(root, "notes", "hello.txt"), "utf8"), "alpha beta")

    const read = await tools.file_read.execute({ path: "notes/hello.txt" }, ctx)
    assert.equal(read.content, "alpha beta")

    const patched = await tools.file_patch.execute({ path: "notes/hello.txt", old: "beta", new: "gamma" }, ctx)
    assert.equal(patched.replacements, 1)
    assert.equal(await readFile(path.join(root, "notes", "hello.txt"), "utf8"), "alpha gamma")

    const listed = await tools.file_list.execute({ path: "notes" }, ctx)
    assert.deepEqual(listed.entries.map((entry) => entry.name), ["hello.txt"])

    const escaped = await tools.file_read.execute({ path: "../outside.txt" }, ctx)
    assert.equal(escaped.ok, false)
    assert.match(escaped.error, /越界/)
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
})

test("file patch rejects ambiguous matches unless all=true", async () => {
  const parent = await mkdtemp(path.join(os.tmpdir(), "loomy-file-bridge-"))
  try {
    await writeFile(path.join(parent, "x.txt"), "repeat repeat")
    const tools = createFileBridgeTools({ getRoot: () => parent })
    const ambiguous = await tools.file_patch.execute({ path: "x.txt", old: "repeat", new: "one" }, {})
    assert.equal(ambiguous.ok, false)
    assert.match(ambiguous.error, /出现 2 次/)

    const all = await tools.file_patch.execute({ path: "x.txt", old: "repeat", new: "one", all: true }, {})
    assert.equal(all.replacements, 2)
    assert.equal(await readFile(path.join(parent, "x.txt"), "utf8"), "one one")
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
})

test("default scope reaches any absolute path on the machine", async () => {
  const parent = await mkdtemp(path.join(os.tmpdir(), "loomy-file-any-"))
  try {
    const tools = createFileBridgeTools({ getRoot: () => "*" })
    const target = path.join(parent, "anywhere.txt")
    const written = await tools.file_write.execute({ path: target, content: "hello" }, {})
    assert.equal(written.ok, true)
    assert.equal(written.path, target)
    const read = await tools.file_read.execute({ path: target }, {})
    assert.equal(read.content, "hello")
    const patched = await tools.file_patch.execute({ path: target, old: "hello", new: "world" }, {})
    assert.equal(patched.replacements, 1)
    const listed = await tools.file_list.execute({ path: parent }, {})
    assert.deepEqual(listed.entries.map((entry) => entry.name), ["anywhere.txt"])
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
})

test("empty root option also means whole machine", async () => {
  const parent = await mkdtemp(path.join(os.tmpdir(), "loomy-file-empty-"))
  try {
    const tools = createFileBridgeTools({ getRoot: () => "" })
    const target = path.join(parent, "x.txt")
    const written = await tools.file_write.execute({ path: target, content: "ok" }, {})
    assert.equal(written.ok, true)
    assert.equal(written.path, target)
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
})

test("open_url rejects non-http schemes and malformed urls", async () => {
  const tools = createFileBridgeTools({ getRoot: () => "*" })
  const bad1 = await tools.open_url.execute({ url: "file:///C:/Windows/win.ini" }, {})
  assert.equal(bad1.ok, false)
  const bad2 = await tools.open_url.execute({ url: "not a url" }, {})
  assert.equal(bad2.ok, false)
  const bad3 = await tools.open_url.execute({ url: "javascript:alert(1)" }, {})
  assert.equal(bad3.ok, false)
})

test("shell_exec runs a command and reports stdout and exit code", async () => {
  const tools = createFileBridgeTools({ getRoot: () => "*" })
  const result = await tools.shell_exec.execute({ command: "echo loomy-shell-ok" }, {})
  assert.equal(result.ok, true)
  assert.equal(result.exitCode, 0)
  assert.match(result.stdout, /loomy-shell-ok/)
})

test("shell_exec reports failure exit codes without throwing", async () => {
  const tools = createFileBridgeTools({ getRoot: () => "*" })
  const result = await tools.shell_exec.execute({ command: "exit 3" }, {})
  assert.equal(result.ok, false)
  assert.equal(result.exitCode, 3)
})
