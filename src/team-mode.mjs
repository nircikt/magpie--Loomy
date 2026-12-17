// 布尔值仅是宿主的存储形式；用户选择的是个人 / 团队。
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

export function createTeamModeController({ readOption }) {
  // ⚠ 观察记录挂 globalThis（陷阱 #90）：目录缓存（index.mjs 的 catalog）是跨实例共享的，
  //   如果这份记录随实例私有，第二个实例（网关/GUI 双模块实例，或 plugin off/on 重载后）
  //   会命中共享的新鲜目录而永不 sync → `options()` 空 → 团队账号的「积分账户」开关消失
  //   最长 CATALOG_TTL（坑 #22 的同族复发）。两边同寿命才一致。
  const accounts = (globalThis[Symbol.for("loomy.teamMode.accounts")] ??= new Map())
  const inFlight = (globalThis[Symbol.for("loomy.teamMode.inflight")] ??= new Map())
  const seq = (globalThis[Symbol.for("loomy.teamMode.seq")] ??= { n: 0 })
  const stamp = () => { seq.n += 1; return seq.n }
  let knownIdentity = false
  function options() {
    // 宿主 options 是插件级、没有 account 参数；用最近同步的账号作为最接近的近似。
    // 真正的按账号开关需要宿主提供 account 维度，不能在这里假装有。
    const account = [...accounts.values()]
      .filter(a => a.teams.length)
      .sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0))[0]
    if (!account) return []
    return [{
      key: "team_mode", label: "积分账户", offLabel: "个人", onLabel: "团队",
      labels: { en: "Credit account", "zh-TW": "積分帳戶", ja: "ポイントアカウント", de: "Guthabenkonto" },
      offLabels: { en: "Personal", "zh-TW": "個人", ja: "個人", de: "Persönlich" },
      onLabels: { en: "Team", "zh-TW": "團隊", ja: "チーム", de: "Team" },
      default: !!account.current, placement: "accounts", immediate: true,
    }]
  }
  async function apply(credential, key, fetcher) {
    const previous = accounts.get(key)
    const data = await fetchTeamContext(credential.session, fetcher)
    const teams = joined(data), current = currentId(data)
    knownIdentity = true
    const target = teams.find(t => t.teamId === current)?.teamId
      ?? teams.find(t => t.teamId === previous?.target)?.teamId
      ?? teams[0]?.teamId
    let changed = !!previous && previous.current !== current
    if (!teams.length) {
      accounts.set(key, { teams, current, target, optionOn: !!current, seq: stamp() })
      return changed
    }
    // ⚠ 第一次观察只记录、绝不下发切换。
    // 宿主是「先声明开关、再重拉模型」的顺序，而 `options()` 在第一次 sync 之前是空的：
    // 此刻向宿主读这个键，拿到的只会是「未声明 ⇒ 缺省 false」。
    // 拿它当用户意图，就会把本来在团队里的账号静默切到个人（实测调用序：
    // GET identity → POST current-team {} → GET identity）。
    // 首次只把「开关 = 服务端当前身份」记下来，和 `options()` 里 default 的定义保持一致；
    // 之后只有在宿主读数与上次记录不同（= 用户真的拨了开关）时才写服务端。
    //
    // ⚠「上次观察到无团队」也算首次观察：那种时候开关根本没显示过（options() 返回 []），
    //   宿主存的值无意义。按 readOption() 取基线会把「加入团队后的第一个『切个人』」
    //   永久吃掉（基线错成 false，用户拨到 false 看起来没变化）。与 optionToggled
    //   的「无团队不算拨动」同一判据。
    const firstObservation = !previous || !previous.teams.length
    const optionOn = firstObservation ? !!current : readOption() === true
    if (!previous || previous.optionOn === optionOn) {
      accounts.set(key, { teams, current, target, optionOn, seq: stamp() })
      return changed
    }
    const desired = optionOn ? target : ""
    if (current === desired) {
      accounts.set(key, { teams, current, target, optionOn, seq: stamp() })
      return changed
    }
    await setCurrentTeam(credential.session, desired, fetcher)
    const verified = await fetchTeamContext(credential.session, fetcher)
    // 失败时不落 optionOn：宿主读数仍是新值，下一次 sync 会重试。
    if (currentId(verified) !== desired) throw new Error("积分账户切换未生效，请重试")
    clearTeamIdentityCache()
    accounts.set(key, { teams: joined(verified), current: desired, target, optionOn, seq: stamp() })
    return true
  }
  const keyOf = (credential) => createHash("sha256").update(credential.uid || credential.session).digest("hex")
  return {
    options,
    // 本地（零网络）判断用户是否拨动了开关：宿主读数与上次记录不同即为拨动。
    // 首次观察（无记录）返回 false —— 交给正常 sync，不在缓存命中前抢跑误切身份。
    optionToggled(credential) {
      const previous = accounts.get(keyOf(credential))
      // 无记录（首次观察）或无团队（开关根本不显示，宿主读数无意义）→ 不算拨动
      if (!previous || !previous.teams.length) return false
      return (readOption() === true) !== previous.optionOn
    },
    async sync(credential, fetcher = fetch) {
      const key = keyOf(credential)
      const pending = (inFlight.get(key) ?? Promise.resolve()).catch(() => {}).then(() => apply(credential, key, fetcher))
      inFlight.set(key, pending)
      try { return await pending } finally {
        if (inFlight.get(key) === pending) inFlight.delete(key)
      }
    },
  }
}
