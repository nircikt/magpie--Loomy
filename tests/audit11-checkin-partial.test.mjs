// F 组：签到部分失败上报（AL16）。
//
// 属于「不报错但静默错」的那类：只有 first-login 决定 outcome →
// 新手任务整批失败仍报 done。单测盯着运行时源码路径，而不是文案。
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

const ROOT = new URL("..", import.meta.url)
const read = (rel) => readFileSync(new URL(rel, ROOT), "utf8")

function checkinBody() {
  const src = read("index.mjs")
  const start = src.indexOf("const runCheckin = async")
  return src.slice(start, src.indexOf("\n  return {", start))
}

test("F2 partial reward failure downgrades the outcome to failed (AL16)", () => {
  const body = checkinBody()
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