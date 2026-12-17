// 团队身份只从服务端读取，切换只通过按账号作用域的卡片动作执行。
import { createHash } from "node:crypto"
import { clearTeamIdentityCache, fetchTeamContext, setCurrentTeam } from "./api.mjs"

const currentId = (data) => typeof data?.currentTeamId === "string" ? data.currentTeamId.trim() : ""
const joined = (data) => Array.isArray(data?.teams)
  ? data.teams.filter(t => t?.status === "active" && typeof t.teamId === "string" && t.teamId.trim())
  : []

/** 测试隔离用：清掉挂 globalThis 的观察记录与在途请求（陷阱 #90 的副作用）。 */
export function resetTeamModeState() {
  globalThis[Symbol.for("loomy.teamMode.accounts")]?.clear()
  globalThis[Symbol.for("loomy.teamMode.inflight")]?.clear()
  const seq = globalThis[Symbol.for("loomy.teamMode.seq")]
  if (seq) seq.n = 0
}

export function createTeamModeController() {
  // ⚠ 观察记录挂 globalThis（陷阱 #90），网关 / GUI 两个模块实例共享同一份团队状态。
  const accounts = (globalThis[Symbol.for("loomy.teamMode.accounts")] ??= new Map())
  const inFlight = (globalThis[Symbol.for("loomy.teamMode.inflight")] ??= new Map())
  const seq = (globalThis[Symbol.for("loomy.teamMode.seq")] ??= { n: 0 })
  const stamp = () => { seq.n += 1; return seq.n }
  const keyOf = (credential) => createHash("sha256").update(credential.uid || credential.session).digest("hex")
  function options() {
    return []
  }
  function stateOf(credential) {
    return accounts.get(keyOf(credential)) ?? null
  }
  function observe(credential, data) {
    const key = keyOf(credential)
    const previous = accounts.get(key)
    const teams = joined(data)
    const current = currentId(data)
    const target = teams.find(t => t.teamId === current)?.teamId
      ?? teams.find(t => t.teamId === previous?.target)?.teamId
      ?? teams[0]?.teamId
    accounts.set(key, { teams, current, target, seq: stamp() })
    return !!previous && previous.current !== current
  }
  async function apply(credential, key, fetcher) {
    const data = await fetchTeamContext(credential.session, fetcher)
    return observe(credential, data)
  }
  async function doSetDesired(credential, desiredOn, fetcher = fetch) {
    const data = await fetchTeamContext(credential.session, fetcher)
    const teams = joined(data)
    if (!teams.length) return { ok: false, message: "当前账号未加入团队" }
    const current = currentId(data)
    const key = keyOf(credential)
    const previous = accounts.get(key)
    const desired = desiredOn
      ? (teams.find(t => t.teamId === current)?.teamId
          ?? teams.find(t => t.teamId === previous?.target)?.teamId
          ?? teams[0].teamId)
      : ""
    if (current !== desired) {
      await setCurrentTeam(credential.session, desired, fetcher)
      const verified = await fetchTeamContext(credential.session, fetcher)
      if (currentId(verified) !== desired) return { ok: false, message: "积分账户切换未生效，请重试" }
    }
    clearTeamIdentityCache()
    observe(credential, await fetchTeamContext(credential.session, fetcher))
    return { ok: true, message: desiredOn ? "已切到团队积分" : "已切到个人积分" }
  }
  function setDesired(targetCredential, desiredOn, fetcher = fetch) {
    const key = keyOf(targetCredential)
    const pending = (inFlight.get(key) ?? Promise.resolve()).catch(() => {}).then(() => doSetDesired(targetCredential, desiredOn, fetcher))
    inFlight.set(key, pending)
    return pending.finally(() => {
      if (inFlight.get(key) === pending) inFlight.delete(key)
    })
  }
  return {
    options,
    stateOf,
    observe,
    async sync(credential, fetcher = fetch) {
      const key = keyOf(credential)
      const pending = (inFlight.get(key) ?? Promise.resolve()).catch(() => {}).then(() => apply(credential, key, fetcher))
      inFlight.set(key, pending)
      try { return await pending } finally {
        if (inFlight.get(key) === pending) inFlight.delete(key)
      }
    },
    setDesired,
  }
}
