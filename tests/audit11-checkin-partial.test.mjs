// F 组：签到工具的取消穿透（AC7）与部分失败上报（AL16）。
//
// 这两条都属于「不报错但静默错」的那类：
//   · 取消被 soft catch 吞掉 → agent 以为今天查过了，真正能领的奖励丢失；
//   · 只有 first-login 决定 outcome → 新手任务整批失败仍报 done。
// 单测盯着运行时代码路径，而不是文案。
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const ROOT = new URL("..", import.meta.url)
const read = (rel) => readFileSync(new URL(rel, ROOT), "utf8")

function storeDir(records) {
  const dir = mkdtempSync(path.join(tmpdir(), "loomy-partial-"))
  writeFileSync(path.join(dir, "plugin-auth.json"), JSON.stringify(records), "utf8")
  return dir
}

const SESSION = "0123456789abcdef0123456789abcdef"

test("F1 runCheckin threads one signal-aware fetcher through every step", () => {
  const src = read("index.mjs")
  const body = src.slice(src.indexOf("const runCheckin = async"), src.indexOf("const toolCredential ="))
  // 每一跳都必须带上同一个 fetcher；漏一个就等于少一处可取消/少一处上游中断
  for (const call of [
    "claimDailyQuota(credential.session, fetcher ? { fetcher } : {})",
    "fetchOnboarding(credential.session, fetcher)",
    "claimAllTasks(credential.session, state.tasks, fetcher)",
    "pickInviteFor(credential.session, fetcher)",
    "bindInviteCode(credential.session, picked, undefined, fetcher)",
  ]) {
    assert.ok(body.includes(call), `runCheckin 缺少可取消调用：${call}`)
  }
  assert.match(body, /AbortSignal\.any\(\[signal, init\.signal\]/, "fetcher 必须把宿主 signal 与内部 timeout 合并")
})

test("F2 partial reward failure downgrades the outcome to failed (AL16)", () => {
  const src = read("index.mjs")
  const body = src.slice(src.indexOf("const runCheckin = async"), src.indexOf("const toolCredential ="))
  assert.match(body, /const failures = \[\]/, "必须收集失败步骤")
  assert.match(body, /failures\.push\(`新手任务/, "新手任务失败要归并进 failures")
  assert.match(body, /failures\.push\(`邀请码/, "邀请码失败要归并进 failures")
  assert.match(body, /result\.outcome = "failed"/, "任一奖励步骤失败必须改判 failed")
  // 已到手的明细不能因为改判被吞
  assert.ok(
    body.indexOf("if (extras.length) result.message") < body.indexOf('result.outcome = "failed"'),
    "加分明细必须先写进 message，再追加未完成说明",
  )
})

test("F3 cancelling before the first step never returns a done/claimed outcome", async () => {
  const previous = process.env.MAGPIE_CONFIG_DIR
  const dir = storeDir({ loomy: { type: "success", access: SESSION, accountId: "177****6242" } })
  process.env.MAGPIE_CONFIG_DIR = dir
  try {
    const { LoomyAuthPlugin } = await import("../index.mjs?partial=1")
    const plugin = await LoomyAuthPlugin({})
    const controller = new AbortController()
    controller.abort(new Error("host 55s deadline"))
    let settled
    try {
      settled = await plugin.tool.checkin.execute({}, { abort: controller.signal })
    } catch (error) {
      assert.equal(error.name, "AbortError")
      return
    } finally {
      // 关键断言：无论抛错还是返回，都不能出现「今天已经领完了」的终态
      if (settled) {
        assert.notEqual(settled.outcome, "done", "取消不能被吞成 done")
        assert.notEqual(settled.outcome, "claimed", "取消不能被吞成 claimed")
      }
    }
    assert.fail(`取消后必须抛 AbortError，实际返回 ${JSON.stringify(settled)}`)
  } finally {
    if (previous === undefined) delete process.env.MAGPIE_CONFIG_DIR
    else process.env.MAGPIE_CONFIG_DIR = previous
    rmSync(dir, { recursive: true, force: true })
  }
})

test("F4 tool args expose an account selector for multi-account machines", () => {
  const src = read("index.mjs")
  const block = src.slice(src.indexOf("tool: {"), src.indexOf("// ═══ ⑦ 每账号的模型目录"))
  assert.equal(
    (block.match(/account: \{/g) ?? []).length,
    3,
    "三个工具都必须声明 account 参数（多账号时禁止猜）",
  )
  assert.equal(
    (block.match(/additionalProperties: false/g) ?? []).length,
    3,
    "三个工具的 args 都要写死 additionalProperties:false",
  )
})
