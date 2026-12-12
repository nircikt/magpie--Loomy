// Round-11 (e): the plugin must expose tool hooks, and they must not invent a login.
//
// Before this round `LoomyAuthPlugin` returned only {provider, auth} -- the plugin could paint
// a card but an agent could not ask "why was this account skipped", "check me in", or "which
// models does the upstream really serve right now". The card knew; the agent did not.
//
// The tools read credentials from the host store (read-only). Writing belongs to
// `client.auth.set`, which carries the account scope; a tool that wrote the file directly
// would race the host's in-memory state (KNOWN_ISSUES trap #185).
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { configDir, pickCredential, readAuthFile } from "../src/store.mjs"

const SESSION = "0123456789abcdef0123456789abcdef" // 32 hex: the shape the plugin normalizes

/** 断言抛出并**返回**那个错误（assert.throws 返回 undefined，拿不到 .message/.available）。 */
function catchOf(fn) {
  try {
    fn()
  } catch (e) {
    return e
  }
  throw new Error("expected the call to throw, but it returned")
}

function storeDir(records) {
  const dir = mkdtempSync(path.join(tmpdir(), "loomy-store-"))
  writeFileSync(path.join(dir, "plugin-auth.json"), JSON.stringify(records), "utf8")
  return dir
}

test("E1 pickCredential never silently picks one of several accounts", () => {
  const credentialOf = (record) => (typeof record?.access === "string" && record.access.trim()
    ? { session: record.access.trim() }
    : null)
  const authFile = {
    "loomy#b": { type: "success", access: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" },
    loomy: { type: "success", access: SESSION },
    "loomy#empty": { type: "success", access: "" },
    "other#x": { type: "success", access: "cccccccccccccccccccccccccccccccc" },
  }
  // AI8：多账号（>1 份可用凭据）且未指定 account → 必须报错并列出候选，
  // 绝不静默把字典序第一个当成「当前会话那个号」。
  const error = catchOf(() => pickCredential({ authFile, provider: "loomy", credentialOf }))
  assert.match(String(error.message), /account_required/)
  assert.equal(error.available.length, 2)

  // 显式指定后精确命中，且空记录不算候选
  const picked = pickCredential({ authFile, provider: "loomy", credentialOf, account: "loomy" })
  assert.equal(picked.id, "loomy")
  assert.equal(picked.credential.session, SESSION)

  const byAccountId = pickCredential({
    authFile: { "loomy#1": { access: SESSION, accountId: "177****6242" }, "loomy#2": { access: "d".repeat(32) } },
    provider: "loomy",
    credentialOf,
    account: "177****6242",
  })
  assert.equal(byAccountId.id, "loomy#1")

  // 指定了不存在的账号 → 列可用账号，不回落
  const missing = catchOf(() => pickCredential({ authFile, provider: "loomy", credentialOf, account: "loomy#nope" }))
  assert.match(String(missing.message), /account_not_found/)
})

test("E2 pickCredential falls back to a suffixed account and returns null when nothing parses", () => {
  const credentialOf = (record) => (typeof record?.access === "string" && record.access.trim()
    ? { session: record.access.trim() }
    : null)
  const only = pickCredential({
    authFile: { "loomy#a": { access: "" }, "loomy#b": { access: SESSION } },
    provider: "loomy",
    credentialOf,
  })
  assert.equal(only.id, "loomy#b")

  assert.equal(pickCredential({ authFile: { "loomy": { access: "" } }, provider: "loomy", credentialOf }), null)
  assert.equal(pickCredential({ authFile: {}, provider: "loomy", credentialOf }), null)
  assert.equal(pickCredential({ authFile: null, provider: "loomy", credentialOf }), null)
})

test("E3 readAuthFile never throws on a missing or corrupt store", () => {
  const previous = process.env.MAGPIE_CONFIG_DIR
  const dir = mkdtempSync(path.join(tmpdir(), "loomy-store-bad-"))
  writeFileSync(path.join(dir, "plugin-auth.json"), "{not json", "utf8")
  try {
    // ⚠ 必须用环境变量把配置目录钉死在临时目录：否则 configDir() 回落到真实的
    //   ~/.config/magpie，断言既不确定、还会把别人的凭据读进测试输出。
    process.env.MAGPIE_CONFIG_DIR = dir
    assert.deepEqual(readAuthFile({ directory: dir }), {})
    process.env.MAGPIE_CONFIG_DIR = path.join(dir, "nope")
    assert.deepEqual(readAuthFile({ directory: dir }), {})
  } finally {
    if (previous === undefined) delete process.env.MAGPIE_CONFIG_DIR
    else process.env.MAGPIE_CONFIG_DIR = previous
    rmSync(dir, { recursive: true, force: true })
  }
})

test("E4 configDir honours MAGPIE_CONFIG_DIR, then a directory that really holds the store", () => {
  const previous = process.env.MAGPIE_CONFIG_DIR
  const dir = storeDir({})
  try {
    process.env.MAGPIE_CONFIG_DIR = dir
    assert.equal(configDir(""), dir)
    assert.equal(configDir("D:/somewhere/else"), dir, "环境变量优先于 ctx.directory")

    delete process.env.MAGPIE_CONFIG_DIR
    assert.equal(configDir(dir), dir, "directory 自带 plugin-auth.json 时当配置目录")
    assert.notEqual(configDir(tmpdir()), tmpdir(), "否则回落到 ~/.config/magpie")
  } finally {
    if (previous === undefined) delete process.env.MAGPIE_CONFIG_DIR
    else process.env.MAGPIE_CONFIG_DIR = previous
    rmSync(dir, { recursive: true, force: true })
  }
})

test("E5 the factory declares status / checkin / models with valid JSON Schema args", async () => {
  const { LoomyAuthPlugin } = await import("../index.mjs")
  const plugin = await LoomyAuthPlugin({})
  assert.ok(plugin.tool && typeof plugin.tool === "object", "必须导出 tool 钩子")

  for (const key of ["status", "checkin", "models"]) {
    const tool = plugin.tool[key]
    assert.ok(tool, `缺 tool.${key}`)
    assert.equal(typeof tool.execute, "function", `tool.${key}.execute 必须是函数`)
    assert.match(key, /^[A-Za-z0-9_-]{1,48}$/, "key 是短名，宿主加前缀")
    assert.ok(!key.startsWith("loomy"), "不许自己加 provider 前缀（会双前缀）")
    assert.equal(tool.args?.type, "object", `tool.${key}.args 必须是 JSON Schema 对象`)
    assert.equal(tool.args?.additionalProperties, false, `tool.${key}.args 必须 additionalProperties:false`)
    assert.equal(typeof tool.description, "string")
    assert.ok(tool.description.length > 20, `tool.${key}.description 要能被人读懂`)
  }
})

test("E7 tool.checkin rethrows cancellation instead of reporting done", async () => {
  // AC7：如果 ②③ 的 soft catch 把 AbortError 吞了，宿主会以为今天查过了，
  // 真正还能领的新手任务 / 邀请码就静默丢失。这里用上次签到窗口的另一种状态：
  // 「登录态可读，但第一步就中止」——断言绝不返回任何 done/claimed 终态。
  const previous = process.env.MAGPIE_CONFIG_DIR
  const dir = storeDir({ loomy: { access: SESSION, accountId: "177****6242", expires: 0 } })
  process.env.MAGPIE_CONFIG_DIR = dir
  try {
    const { LoomyAuthPlugin } = await import("../index.mjs?abort=1")
    const plugin = await LoomyAuthPlugin({})
    const controller = new AbortController()
    controller.abort(new Error("host 55s deadline"))
    await assert.rejects(
      () => plugin.tool.checkin.execute({}, { abort: controller.signal }),
      (e) => e?.name === "AbortError" || /cancel/i.test(String(e?.message)),
    )
  } finally {
    if (previous === undefined) delete process.env.MAGPIE_CONFIG_DIR
    else process.env.MAGPIE_CONFIG_DIR = previous
    rmSync(dir, { recursive: true, force: true })
  }
})

test("E8 tool.models merges ctx.abort into its fetcher (AbortSignal.any available)", async () => {
  const { readFileSync } = await import("node:fs")
  const src = readFileSync(new URL("../index.mjs", import.meta.url), "utf8")
  const block = src.slice(src.indexOf("models: {"), src.indexOf("// ═══ ⑦ 每账号的模型目录"))
  assert.match(block, /AbortSignal\.any/, "models 工具必须把宿主中止信号并进出站请求")
  assert.match(block, /ctx\?\.abort/, "models 工具必须引用宿主 ctx.abort")
  assert.match(block, /fetchModelsFor\(credential, null, fetcher\)/, "必须把 fetcher 传到 liveModels")
})

test("E6 with no credential on disk the tools fail with no_login instead of inventing numbers", async () => {
  const previous = process.env.MAGPIE_CONFIG_DIR
  const dir = storeDir({})
  process.env.MAGPIE_CONFIG_DIR = dir
  try {
    const { LoomyAuthPlugin } = await import("../index.mjs?noauth=1")
    const plugin = await LoomyAuthPlugin({})
    for (const key of ["status", "checkin", "models"]) {
      await assert.rejects(
        () => plugin.tool[key].execute({}, {}),
        /no_login/,
        `tool.${key} 在没有凭据时必须报 no_login`,
      )
    }
  } finally {
    if (previous === undefined) delete process.env.MAGPIE_CONFIG_DIR
    else process.env.MAGPIE_CONFIG_DIR = previous
    rmSync(dir, { recursive: true, force: true })
  }
})
