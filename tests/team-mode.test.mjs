import { test, beforeEach } from "node:test"
import assert from "node:assert/strict"
import { createTeamModeController, resetTeamModeState } from "../src/team-mode.mjs"
import { LoomyAuthPlugin } from "../index.mjs"
import { clearUsageCache } from "../src/usage.mjs"

beforeEach(() => resetTeamModeState())

const credential = (uid = "example-user") => ({ session: `session-${uid}`, uid })
const json = (data) => new Response(JSON.stringify({ code: "000000", data }))

function setup({ current = "team-example", teams = [{ teamId: "team-example", status: "active" }] } = {}) {
  const calls = []
  let responseError = false
  const controller = createTeamModeController({})
  const fetcher = async (url, init) => {
    const path = new URL(url).pathname
    calls.push({ path, method: init.method, body: init.body })
    if (responseError) throw new Error("offline")
    if (path.endsWith("/identity")) return json({ currentTeamId: current, teams })
    assert.equal(path, "/api/v1/user/current-team")
    current = JSON.parse(init.body).teamId ?? ""
    return json({})
  }
  return {
    controller, fetcher, calls,
    set current(value) { current = value },
    set teams(value) { teams = value },
    set responseError(value) { responseError = value },
  }
}

const lastPostedTeam = (s) => {
  const body = s.calls.filter(c => c.method === "POST").at(-1)?.body
  return body ? JSON.parse(body).teamId ?? "" : undefined
}

test("不声明插件级 team_mode 开关；宿主选项只保留 body_dedupe", async () => {
  const s = setup()
  assert.deepEqual(s.controller.options(), [])
  const plugin = await LoomyAuthPlugin({ magpie: { option: () => false, cardActions: true } })
  assert.deepEqual(Object.keys(await plugin.auth.options), ["0"])
})

test("首次 sync 只观察服务端身份，绝不下发切换", async () => {
  const s = setup()
  assert.equal(await s.controller.sync(credential(), s.fetcher), false)
  assert.equal(s.calls.filter(c => c.method === "POST").length, 0)
  assert.equal(s.controller.stateOf(credential()).current, "team-example")
})

test("setDesired(true/false) 按当前账号直接切换个人 / 团队", async () => {
  const s = setup()
  await s.controller.sync(credential(), s.fetcher)
  assert.deepEqual(await s.controller.setDesired(credential(), false, s.fetcher), { ok: true, message: "已切到个人积分" })
  assert.equal(lastPostedTeam(s), "")
  assert.deepEqual(await s.controller.setDesired(credential(), true, s.fetcher), { ok: true, message: "已切到团队积分" })
  assert.equal(lastPostedTeam(s), "team-example")
})

test("多账号 setDesired 互不影响", async () => {
  const s = setup()
  await s.controller.sync(credential("one"), s.fetcher)
  s.current = ""
  s.teams = [{ teamId: "other", status: "active" }]
  await s.controller.sync(credential("two"), s.fetcher)
  assert.deepEqual(await s.controller.setDesired(credential("two"), true, s.fetcher), { ok: true, message: "已切到团队积分" })
  assert.equal(lastPostedTeam(s), "other")
  assert.equal(s.controller.stateOf(credential("one")).current, "team-example")
})

test("未加入团队时 setDesired(true) 明确失败，不 POST", async () => {
  const s = setup({ current: "", teams: [] })
  const result = await s.controller.setDesired(credential(), true, s.fetcher)
  assert.equal(result.ok, false)
  assert.match(result.message, /未加入团队/)
  assert.equal(s.calls.filter(c => c.method === "POST").length, 0)
})

test("查询失败保留已知成员状态", async () => {
  const s = setup()
  await s.controller.sync(credential(), s.fetcher)
  s.responseError = true
  await assert.rejects(s.controller.sync(credential(), s.fetcher), /offline/)
  assert.equal(s.controller.stateOf(credential()).current, "team-example")
})

test("多个团队 setDesired(true) 保留当前团队", async () => {
  const s = setup({ current: "second", teams: [{ teamId: "first", status: "active" }, { teamId: "second", status: "active" }] })
  await s.controller.sync(credential(), s.fetcher)
  await s.controller.setDesired(credential(), false, s.fetcher)
  await s.controller.setDesired(credential(), true, s.fetcher)
  assert.equal(lastPostedTeam(s), "second")
})

test("旧宿主隐藏设置，不新增登录方式", async () => {
  const p = await LoomyAuthPlugin({})
  assert.deepEqual(p.auth.options, [])
  assert.equal(p.auth.methods.length, 2)
})

test("宿主链路：cardActions 下显示账号动作，auth.action 切换后 usage 缓存失效", async () => {
  let teamModeOn = true
  const s = setup()
  const cred = credential("action-link")
  await s.controller.sync(cred, s.fetcher)
  clearUsageCache()

  const plugin = await LoomyAuthPlugin({ client: {}, magpie: { cardActions: true } })
  const routes = [
    ["/api/v1/user/identity", () => json({ currentTeamId: teamModeOn ? "team-example" : "", teams: [{ teamId: "team-example", status: "active", name: "示例团队" }] })],
    ["/api/v1/user/current-team", (url, init) => {
      teamModeOn = (JSON.parse(init.body).teamId ?? "") !== ""
      return json({})
    }],
    ["/api/v1/team-points/balance", () => json({
      teamId: "team-example", currentBalance: 1000,
      dailyLimitEnabled: true, dailyLimitPoints: 100, dailyConsumedPoints: 0, dailyRemainingPoints: 100,
      dailyLimitTimezone: "Asia/Shanghai", dailyLimitCycleDate: new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10),
    })],
  ]
  const calls = []
  const fetcher = async (url, init) => {
    calls.push(String(url))
    for (const [match, reply] of routes) if (String(url).includes(match)) return reply(url, init)
    throw new Error(`unexpected ${url}`)
  }
  globalThis.fetch = fetcher
  const getAuth = async () => ({ type: "oauth", access: cred.session, accountId: "测试账号" })
  const before = await plugin.auth.usage(getAuth, { id: "loomy" })
  assert.equal(before.plan, "团队 · 示例团队")
  assert.deepEqual(before.actions.map(a => a.id), ["team_mode_personal"])

  const result = await plugin.auth.action(getAuth, { id: "loomy" }, { id: "team_mode_personal" })
  assert.deepEqual(result, { message: "已切到个人积分" })

  const personal = await plugin.auth.usage(getAuth, { id: "loomy" })
  assert.notEqual(personal.plan, "团队 · 示例团队", "切换后不能命中旧 usage 缓存")
})
