// G 组：死邀请码不再每天重试（真机 0.3.15 抓到的那个假「未完成」）。
//
// 现象：真机 0.3.15 跑 checkin 返回 outcome:failed，message 里挂「未完成：邀请码：邀请码绑定：邀请码不可用」，
// 而今日额度其实已经刷新成功。上游对死码/用尽的码回的就是这条 —— 它既不是本次签到失败，
// 也不该每天再挑同一个码白跑一次绑定请求。
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { _pure } from "../src/pure.mjs"
import { inviteCandidates, markInviteCodeDead, rememberInviteCodes } from "../src/invite-store.mjs"

const { inviteRejectionIsPermanent, pickInviteCode } = _pure
const SELF = "0123456789abcdef0123456789abcdef"

function storeFile() {
  const dir = mkdtempSync(path.join(tmpdir(), "loomy-invite-"))
  return { dir, file: path.join(dir, "invites.json") }
}

test("G1 permanent rejections are told apart from transient ones", () => {
  // 真机实测文案
  assert.equal(inviteRejectionIsPermanent("邀请码绑定：邀请码不可用"), true)
  assert.equal(inviteRejectionIsPermanent("你已经兑换过积分啦"), true)
  assert.equal(inviteRejectionIsPermanent("邀请码已失效"), true)
  assert.equal(inviteRejectionIsPermanent("invite code expired"), true)
  assert.equal(inviteRejectionIsPermanent("邀请码不存在"), true)
  // 这些必须仍算临时失败（否则真出错时又被吞成成功）
  assert.equal(inviteRejectionIsPermanent("请求超时"), false)
  assert.equal(inviteRejectionIsPermanent("fetch failed"), false)
  assert.equal(inviteRejectionIsPermanent("ECONNRESET"), false)
  assert.equal(inviteRejectionIsPermanent("Too Many Requests"), false)
  assert.equal(inviteRejectionIsPermanent("积分余额不足"), false)
  assert.equal(inviteRejectionIsPermanent(""), false)
  assert.equal(inviteRejectionIsPermanent(undefined), false)
})

test("G2 a code marked dead is never picked again, even if the fallback table lists it", () => {
  const { dir, file } = storeFile()
  try {
    // 库里的死码 + 兜底表里的同一个码：两边都不能再被挑中
    markInviteCodeDead("DEADCODE1", { path: file })
    const pool = inviteCandidates(SELF, { path: file, fallback: ["FALLBACK1", "DEADCODE1"] })
    const picked = pickInviteCode(pool, undefined)
    assert.ok(picked, "兜底码里还有活码，不该一个都挑不出来")
    assert.notEqual(picked.code, "DEADCODE1")
    assert.equal(picked.code, "FALLBACK1")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("G3 dead status is sticky against a later refresh saying active", () => {
  const { dir, file } = storeFile()
  try {
    markInviteCodeDead("ABCD1234", { path: file })
    // 上游列表刷新时又把这个码报成 active —— 我们自己的绑定失败更有分量
    rememberInviteCodes([{ code: "ABCD1234", status: "active", usedCount: 0, maxUses: 10 }], { owner: "someone", path: file })
    const raw = JSON.parse(readFileSync(file, "utf8"))
    assert.equal(raw.entries.find((x) => x.code === "ABCD1234").status, "dead")
    const pool = inviteCandidates(SELF, { path: file, fallback: [] })
    assert.equal(pool.find((x) => x.code === "ABCD1234")?.status, "dead")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("G4 checkin no longer reports failed for a permanently-unusable invite code", () => {
  const src = readFileSync(new URL("../index.mjs", import.meta.url), "utf8")
  const start = src.indexOf("const runCheckin = async")
  const body = src.slice(start, src.indexOf("\n  return {", start))
  const branch = body.slice(body.indexOf("inviteRejectionIsPermanent"), body.indexOf("failures.push(`邀请码"))
  assert.ok(branch.length > 0, "必须有「永久不可用」分支，且在 failures.push 之前")
  assert.match(branch, /markInviteCodeDead\(picked\)/, "永久不可用要把码记进库，避免每天重试")
  assert.ok(
    !branch.includes("failures.push"),
    "永久不可用不能被算成签到失败",
  )
})
