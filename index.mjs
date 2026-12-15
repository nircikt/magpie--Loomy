// Loomy（讯飞）· magpie 供应商插件
//
// ═══════════════════════════════════════════════════════════════════════
// 这个插件解决的问题
// ═══════════════════════════════════════════════════════════════════════
//
// 市场上现有的 Loomy 插件把积分卡片报错了，而**这不是外观问题**：
// magpie 按每个非 aside 窗口的 `used` 给账号排序，报错就让一个被蹬空的号
// 以 `used:0` 的姿态排在队伍最前面。实测三天路由日志：
//
//     组内被选中 256 / 2592 = 9.9%   其中 255 次命中余额为 0 的那个号
//     带失败迹象 11 次，含「Loomy: 积分余额不足，请获取积分后再试」
//
// 本插件把两池读数按 magpie 的真实语义上报：
//
//   今日池   —— **参与路由**，真实占比（used / amount / limit / resetsAt 齐全）
//   永久池   —— `aside`，只显示余额。它无周期、无上限，不该驱动路由
//   皆空时   —— 合成一条 `used: 100` 的参与路由窗口，让这个号**沉底**
//
// 另修一个同源的显示缺陷：签到返回的 outcome 必须是契约六个合法值之一
// （`claimed/done/ineligible/inactive/captcha/failed`）。现装插件返回
// `"success"` —— 不在表里，magpie 一律归 `failed` 却保留它的 message，
// 于是界面出现「签到失败 · 每日赠送积分已刷新」这种自相矛盾的行。
//
// ═══════════════════════════════════════════════════════════════════════
// 九项清单（一项不缺）
// ═══════════════════════════════════════════════════════════════════════
//
//   ① config(cfg)                      声明 provider + 静态模型表
//   ② auth.methods[].authorize()       三种登录（桌面端导入 / 短信 / 粘贴 session）
//   ③ auth.refresh                      Loomy 无续期接口 —— 显式返回 undefined
//   ④ auth.loader(getAuth, provider)    请求接管（token 双头 + 图片改写 + 额度闸）
//   ⑤ auth.usage(getAuth, provider)     两池窗口（本插件的核心）
//   ⑥ auth.checkin(getAuth, provider)   每日额度刷新（合法 outcome）
//   ⑦ provider.models(provider,{auth})  每账号真实目录（失败退回静态表）
//   ⑧ "chat.headers"(input, output)     会话保持
//   ⑨ accountId / uid / icon / maxConcurrency
//
// ═══════════════════════════════════════════════════════════════════════
// 三条铁律（踩过就知道）
// ═══════════════════════════════════════════════════════════════════════
//
// 1. `config.models` 必须有内容 —— 未登录也要有，否则卡片显示 "0 models"
// 2. `authorize()` 立刻返回 —— 真正等登录的是 `callback()`，否则和 magpie 死锁
// 3. 入口模块**只导出工厂** —— magpie 把每个函数导出都当插件工厂调用，
//    所以 helper 全在 `_pure` 这个非函数对象与各 src 模块里
//
// ═══════════════════════════════════════════════════════════════════════
// Loomy 协议要点（全部实测，2026-10-26）
// ═══════════════════════════════════════════════════════════════════════
//
//   session 有效期 14 天，**没有续期接口** —— 过期只能重登（本插件不伪造 refresh）
//   `POST /api/v1/points/first-login` 是每日额度刷新，幂等，判据是 `alreadyProcessed`
//   `dailyQuota` / `dailyConsumed` / `dailyCycleDate` **只在这个响应里**
//   `/api/v1/points/balance` 只回 3 个数，是读余额的最小端点
//   `/api/v1/points/records` 的每条 debit 带 `consumeSource` + `dailyCycleDate`
//   `/api/v1/models` 含 image 型条目，必须按 `type === "chat"` 过滤
//   deepseek 系模型只认 `<image_base64>` 标记，不认 `image_url` data URI
//   业务日按东八区；部分错误是 HTTP 200 + 信封 code

import { _pure } from "./src/pure.mjs"
import {
  CATALOG_TTL_MS,
  ICON,
  NPM,
  PROVIDER,
  PROVIDER_NAME,
  SESSION_TTL_MS,
  INTEGRATION_BASE,
} from "./src/constants.mjs"
import { claimDailyQuota, loginBySmsCode, fetchBalances, sendSmsCode, fetchOnboarding, claimAllTasks, fetchInviteCodes, bindInviteCode, fetchActivation } from "./src/api.mjs"
import { staticModels, liveModels } from "./src/models.mjs"
import { readUsage, publicUsage, quotaToRemember, clearUsageCache, hotUsage } from "./src/usage.mjs"
import { chatFetch } from "./src/chat.mjs"
import { inviteCandidates, markInviteCodeDead, ownerTag, rememberInviteCodes } from "./src/invite-store.mjs"
import { createTeamModeController } from "./src/team-mode.mjs"
import { pickCredential, readAuthFile } from "./src/store.mjs"
import { createFileBridgeTools } from "./src/file-bridge.mjs"
import { createGithubBridgeTools } from "./src/github-bridge.mjs"

const API_URL = `${INTEGRATION_BASE}/api/v1`

export const LoomyAuthPlugin = async ({ client, magpie } = {}) => {
  const teamMode = magpie?.option ? createTeamModeController({
    readOption: () => magpie.option(PROVIDER, "team_mode") === true,
  }) : null
  const log = (message, level = "info") => {
    try {
      client?.app?.log?.({ service: "loomy", level, message })
    } catch {
      // 没有日志通道就算了
    }
  }

  const toolCredential = (directory = "", account = undefined) => {
    const picked = pickCredential({
      authFile: readAuthFile({ directory }),
      provider: PROVIDER,
      credentialOf: _pure.credentialOf,
      account,
    })
    if (!picked) throw new Error("未登录 Loomy，或本机没有可用的 Loomy 账号")
    return picked
  }

  // 卡片标题与文案不在这里做 —— 那是 registry 条目的职责（registry-entry.json）。
  // 插件不写 magpie 自己的缓存目录：那份文件属于 magpie，插件只读不写。

  // 目录进程内缓存：session -> { at, models }
  // 陷阱 #90：挂 globalThis，网关 / GUI 两个模块实例共享同一份目录与熔断态。
  const catalog = (globalThis[Symbol.for("loomy.catalog")] ??= new Map())
  const modelsInflight = (globalThis[Symbol.for("loomy.models.inflight")] ??= new Map())
  const CATALOG_FAIL_TTL_MS = 30_000 // 目录拉取失败后的短 TTL：兜底表缓存 30s，别高频真打上游

  // 团队身份同步失败后的熔断截止时间（一次失败换 60 秒安静，
  // 免得目录每次刷新都卡在身份接口上 —— 本机实测宿主内会整段 20 秒超时）。
  //
  // ⚠ **故意全局、不按账号分**：这里的失败是**宿主级**的（本机实测 loomyad.xunfei.cn
  //   间歇性 ENOTFOUND / 整段超时），对每个账号都一样。按账号键控会让 N 个号各自
  //   把同一个坏端点再打一遍，正好把熔断要防的风暴放回来。代价是 A 号故障期间
  //   B 号的开关生效最多延后 60 秒 —— 这是已锁的取舍（tests/dns-resilience.test.mjs
  //   「另一个账号的目录刷新不再等身份接口」）。
  const teamSyncBox = (globalThis[Symbol.for("loomy.teamSync")] ??= { downUntil: 0 })

  // 新手任务缓存：session -> { at, value }。10 分钟，足够跟上任务进度，
  // 又不至于让每次 usage 刷新都多打一个端点。
  const onboardingCache = (globalThis[Symbol.for("loomy.onboarding")] ??= new Map())
  const ONBOARDING_TTL_MS = 10 * 60_000
  const ONBOARDING_FAIL_TTL_MS = 30_000 // 失败短 TTL：拿不到任务时别把 null 缓存满 10 分钟

  const onboardingInflight = (globalThis[Symbol.for("loomy.onboarding.inflight")] ??= new Map())
  const onboardingWindowFor = async (credential) => {
    const key = credential.session
    const hit = onboardingCache.get(key)
    // 只有「取失败」才走 30s 短 TTL；合法「无可领」(value=null, failed=false) 缓存满 10 分钟
    const hitTtl = hit && hit.failed ? ONBOARDING_FAIL_TTL_MS : ONBOARDING_TTL_MS
    if (hit && Date.now() - hit.at < hitTtl) return hit.value
    const pending = onboardingInflight.get(key)
    if (pending) return pending
    const task = (async () => {
      let value = null
      let failed = false
      try {
        const state = await fetchOnboarding(key)
        value = _pure.onboardingWindow(state.tasks, state.total)
      } catch {
        // 拿不到就不画这一格 —— 不许因为一个加分项让整张卡片报错
        value = null
        failed = true
      }
      onboardingCache.set(key, { at: Date.now(), value, failed })
      return value
    })()
    onboardingInflight.set(key, task)
    try { return await task } finally { onboardingInflight.delete(key) }
  }

  /**
   * 把 quota 写回凭据，让下次 usage 走「0 额外请求」的快路径。
   *
   * ⚠ magpie 的 `client.auth.set` 是**整体替换**（不是合并），
   *   所以必须带回原记录的其它字段；而 `keyFor(id)` 在账号作用域里
   *   会把 id 解析成**当前账号**的键，因此这里写的就是当前账号。
   */
  /**
   * 收集**本机其它已登录 Loomy 账号**的邀请码，供新账号首次登录时使用。
   *
   * 为什么需要读文件：`getAuth()` 只在**当前账号作用域**里可见（magpie 的
   * `inScope`），拿不到别的账号。而邀请码存在别的账号名下 —— 只能从
   * `plugin-auth.json` 里把 loomy / loomy#xxxx 这些条目全捞出来，逐个查。
   *
   * ⚠ 全失败就当没有（登录不能因为「找不到邀请码」而失败）。
   * ⚠ 结果按分钟缓存：登录是低频操作，但三个 provider id 会各扫一遍，
   *   没必要每次都打 N 个只读请求。
   */

  const collectInviteCandidates = async (excludeSession) => {
    // 来源是**插件自己攒的**邀请码库（src/invite-store.mjs），不读官方客户端：
    // 哪个号登录过，就把它的邀请码记下来，后面的新号从这里挑。
    return inviteCandidates(excludeSession)
  }

  /**
   * 给**本账号**挑一个可用的邀请码（供签到钩子调用）。
   *
   * 返回 `undefined` 表示不该兑换 —— 三种情况：
   *   1. 本号已经兑换过别人的码（`activated: true`）—— 每号只能一次，别白发请求
   *   2. 本机没有**别人**的码（只有自己）—— 不能自己邀请自己
   *   3. 挑不出还有余量的码
   *
   * ⚠ **被邀请者仍可以继续邀请别人**：实测 181 号兑换了 189 的码之后，
   *   它自己的 `FDW3CU` 仍是 `active` / `usedCount 0`。所以这里**不**因为
   *   「本号 activated」就把本号从候选里剔除 —— 它自己那份照常可用。
   *   反过来，**已邀请过我的那个码**要排除：不然 A 邀请 B、B 又邀请 A，
   *   平台侧可能视作互刷。
   */
  const pickInviteFor = async (session, fetcher = undefined) => {
    // ① **判据只有一条：本号是否已经被邀请过。**
    //
    //    平台规则就这一条（客户端文案：「每个账号仅能兑换一次」「你已经兑换过积分啦」）。
    //    所以不需要知道「谁邀请了谁」—— 那信息接口根本不提供
    //    （`invitation-codes` 只回 `usedCount` 这个数量，不说是谁）。
    //    `appliedInvitationCode` 只用于日志，不参与判断。
    let applied
    try {
      const st = await fetchActivation(session, fetcher)
      if (st.activated) return undefined
      applied = st.appliedInvitationCode
    } catch {
      // 读不到状态就别乱兑换 —— 宁可这一天不换
      return undefined
    }

    // ② 本号自己的码要从候选里排除（不能自己邀请自己）
    let selfCode
    try {
      const mine = await fetchInviteCodes(session, fetcher)
      selfCode = mine[0]?.code
      // 顺手把自己的码记进本地库：下一个新号登录时就有候选可挑
      try {
        rememberInviteCodes(mine, { owner: ownerTag(session) })
      } catch {
        // 记不住不影响本次
      }
    } catch {
      selfCode = undefined
    }

    // ③ 从本机**别的账号**的码里挑一个还有余量的
    const candidates = await collectInviteCandidates(session)
    const picked = _pure.pickInviteCode(candidates, selfCode)
    if (!picked) return undefined
    if (applied && picked.code === applied) return undefined // 理论上不可达，防御性保留
    return picked.code
  }

  /**
   * 新账号登录后的收尾：把「已有账号的邀请码」带上去 + 记住当日上限。
   *
   * ⚠ 邀请码必须走 `first-login`（首次初始化）或 `points/activation`，
   *   而**每个账号只能兑换一次** —— 客户端文案：「您可以使用邀请码兑换一次积分」。
   *   所以这里先查一次 `activation`：已经用过的就不再动，避免白白发一次写请求。
   *
   * 邀请码从**其它已登录账号**里挑（`getAuth` 拿不到全局，所以由调用方传 candidates）。
   * 一个都找不到就静默跳过 —— 这是加分项，不该让登录失败。
   */
  /**
   * 登录后的收尾：**只初始化当天额度**，顺手记进凭据。
   *
   * ⚠ 邀请码**不在这里兑换**。它是「账号存在期间随时可做一次」的事，
   *   不是「注册那一刻必须做」的事 —— 放进每天一次的签到钩子，既覆盖新号
   *   第一次签到，也覆盖「老号后来才想用」，注册流程里不用塞输入框。
   *   见下面 `auth.checkin` 的第 ③ 步。
   */
  const settleNewAccount = async (session) => {
    const claim = await claimDailyQuota(session)
    return quotaPatch(claim)
  }

  const remember = async (provider, auth, patch, getAuth) => {
    if (!patch) return
    // 写回前重读最新凭据：慢 compute 期间签到/改别名可能已写入，用旧快照整体覆盖会抹掉它
    let base = auth
    if (getAuth) { try { base = (await getAuth()) ?? auth } catch { base = auth } }
    const body = { ...(base ?? {}), ...patch }
    try {
      await client?.auth?.set?.({ path: { id: provider }, body })
    } catch (e) {
      log(`额头上限写回失败（不影响功能，只是下次多一次推导）：${e?.message ?? e}`, "warn")
    }
  }

  const option = (key, fallback) => {
    try {
      const value = magpie?.option?.(PROVIDER, key)
      return value === undefined || value === null ? fallback : value
    } catch {
      return fallback
    }
  }

  const localFileBridge = createFileBridgeTools({
    getRoot: () => option("local_file_root", "*"),
    getMaxBytes: () => option("local_file_max_bytes", undefined),
  })

  const githubBridge = createGithubBridgeTools()

  // 目录拉取（models() 的真身）：团队身份同步 + liveModels + 失败兜底/短 TTL。
  // 抽成闭包函数而非对象方法，避免依赖 `this`（宿主可能解构调用 models）。
  const fetchModelsFor = async (credential, teamMode) => {
    const fallback = staticModels()
    if (teamMode && Date.now() >= teamSyncBox.downUntil) {
      try {
        if (await teamMode.sync(credential)) {
          clearUsageCache()
          catalog.delete(credential.session)
        }
      } catch (error) {
        teamSyncBox.downUntil = Date.now() + 60_000
        clearUsageCache()
        log(`团队身份同步失败（不影响目录）：${error?.message ?? error}`, "warn")
      }
    }
    try {
      const models = await liveModels(credential.session, fallback)
      catalog.set(credential.session, { at: Date.now(), models })
      return models
    } catch (error) {
      // 登录被拒 → 标记账号。判据只能是 signIn:expired 或明确 401（不泛化正则）。
      if (error?.signIn === "expired" || error?.status === 401) {
        throw Object.assign(new Error("Loomy 登录已失效，请重新登录"), { signIn: "expired" })
      }
      // 有（哪怕过期的）真实缓存目录 → 用旧的，别退回静态表。
      const stale = catalog.get(credential.session)
      if (stale && !stale.static) {
        log(`目录拉取失败，暂用缓存目录（${Math.round((Date.now() - stale.at) / 60000)} 分钟前）：${error?.message ?? error}`, "warn")
        // 标失败短 TTL：持续故障期每次 models() 不再真打上游（BUG-4），30s 后才重试。
        catalog.set(credential.session, { at: Date.now(), models: stale.models, failed: true })
        return stale.models
      }
      log(`目录拉取失败，回退静态表：${error?.message ?? error}`, "warn")
      // 失败短 TTL：兜底表缓存 30s，避免高频重试每次真打上游。static 标记区分「真实旧目录」与「静态兜底」。
      catalog.set(credential.session, { at: Date.now(), models: fallback, failed: true, static: true })
      return fallback
    }
  }

  const signalFetcher = (signal) => signal
    ? (url, init = {}) => fetch(url, {
      ...init,
      signal: AbortSignal.any([signal, init.signal].filter(Boolean)),
    })
    : undefined

  /**
   * 签到的真身：每天把能领的都领一遍（每日额度 / 新手任务 / 邀请码）。
   * 三步全部幂等，重复调用无害；任一奖励步骤失败必须报 failed（AL16），
   * 已到手的明细如实保留。
   */
  const runCheckin = async ({ getAuth, providerId = PROVIDER } = {}) => {
    const auth = await getAuth()
    const credential = _pure.credentialOf(auth)
    if (!credential) return { outcome: "failed", message: "未登录" }

    // ① 每日额度
    const claim = await claimDailyQuota(credential.session)
    const result = _pure.checkinOutcome(claim)
    if (claim.ok) {
      // 签到是拿到 `dailyQuota` 的**权威时刻**：记进凭据并清缓存，
      // 让卡片立刻反映新的上限（而不是等 60 秒 TTL）
      await remember(providerId, auth, quotaPatch(claim), getAuth)
      clearUsageCache()
    }

    const extras = []
    // AL16：任一奖励步骤失败就要报 failed（已到手的部分如实保留）——
    // 只有全部步骤都成功（或本就没得领）才是 done/claimed。
    const failures = []

    // ② 新手任务
    try {
      const state = await fetchOnboarding(credential.session)
      const { claimed, failed } = await claimAllTasks(credential.session, state.tasks)
      // 领取失败（部分或全部）≠「无可领」：只有全部成功才缓存 10 分钟的空结果，
      // 否则用失败短 TTL 记一份**真实窗口**（还在的任务照样画出来），30 秒后才重试。
      // 以前无条件写 value:null 会让卡片 10 分钟看不到最多 1 万分的新手任务。
      const window = _pure.onboardingWindow(state.tasks, state.total)
      onboardingCache.set(credential.session, failed.length > 0
        ? { at: Date.now(), value: window, failed: true }
        : { at: Date.now(), value: null })
      // alreadyCompleted 的项重复领取也回 200，但**没有新积分** ——
      // 计入 gained 会虚报（如 +10000）。只统计真正新领到的。
      const fresh = claimed.filter((x) => !x.alreadyCompleted)
      if (fresh.length > 0) {
        const gained = fresh.reduce((n, x) => n + (Number(x.points) || 0), 0)
        log(`新手任务领到 ${fresh.length} 项（+${gained} 分）${failed.length ? `，${failed.length} 项失败` : ""}`)
        extras.push(`新手任务 +${gained} 分`)
        clearUsageCache()
      }
      if (failed.length > 0) failures.push(`新手任务 ${failed.length} 项领取失败`)
    } catch (e) {
      failures.push(`新手任务：${e?.message ?? e}`)
      log(`新手任务领取跳过：${e?.message ?? e}`, "warn")
    }

    // ③ 邀请码 —— **签到时才兑换，不在登录时**
    //
    // 为什么改到这里：邀请码的有效期是「帐号存在期间」，不是「注册那一刻」。
    // 放在签到里，既覆盖了「新号第一次签到」，也覆盖了「老号后来才决定用」，
    // 不用在注册流程里塞一个输入框。
    try {
      const picked = await pickInviteFor(credential.session)
      if (picked) {
        const r = await bindInviteCode(credential.session, picked)
        if (r.ok && !r.alreadyActivated) {
          log(`已兑换邀请码 ${picked}（邀请人 +${_pure.INVITE_REWARD_POINTS}，本号 +${_pure.INVITE_REWARD_POINTS}）`)
          extras.push(`邀请码 +${_pure.INVITE_REWARD_POINTS} 分`)
          clearUsageCache()
        } else if (r.ok && r.alreadyActivated) {
          log(`本号已兑换过邀请码（${picked}），跳过`)
        } else if (_pure.inviteRejectionIsPermanent(r.message)) {
          // 死码 / 已用尽：记进库、下次不再挑它。这一步算「没东西可领」，
          // 不算签到失败 —— 否则每天都会挂一条假的「未完成」。
          try {
            markInviteCodeDead(picked)
          } catch { /* 记不住不影响本次 */ }
          log(`邀请码 ${picked} 上游判定不可用，已从候选里剔除：${r.message}`, "warn")
        } else {
          failures.push(`邀请码：${r.message}`)
          log(`邀请码兑换失败：${r.message}`, "warn")
        }
      }
    } catch (e) {
      failures.push(`邀请码：${e?.message ?? e}`)
      log(`邀请码兑换跳过：${e?.message ?? e}`, "warn")
    }

    if (extras.length) result.message += ` · ${extras.join(" · ")}`
    // AL16：部分失败必须报 failed（保留已到手明细），不能因为 ① 成功就说 done。
    if (failures.length > 0) {
      result.outcome = "failed"
      result.message += `${result.message ? " · " : ""}未完成：${failures.join("；")}`
    }
    return result
  }

  const checkinForTool = async ({ getAuth, providerId = PROVIDER, signal } = {}) => {
    const auth = await getAuth()
    const credential = _pure.credentialOf(auth)
    if (!credential) return { outcome: "failed", message: "未登录" }

    const claim = await claimDailyQuota(credential.session, { fetcher: signalFetcher(signal) })
    const result = _pure.checkinOutcome(claim)
    if (claim.ok) clearUsageCache()

    const extras = []
    const failures = []
    try {
      const state = await fetchOnboarding(credential.session, signalFetcher(signal))
      const { claimed, failed } = await claimAllTasks(credential.session, state.tasks, signalFetcher(signal))
      const window = _pure.onboardingWindow(state.tasks, state.total)
      onboardingCache.set(credential.session, failed.length > 0
        ? { at: Date.now(), value: window, failed: true }
        : { at: Date.now(), value: null })
      const fresh = claimed.filter((entry) => !entry.alreadyCompleted)
      if (fresh.length > 0) {
        const gained = fresh.reduce((total, entry) => total + (Number(entry.points) || 0), 0)
        extras.push(`新手任务 +${gained} 分`)
        clearUsageCache()
      }
      if (failed.length > 0) failures.push(`新手任务 ${failed.length} 项领取失败`)
    } catch (error) {
      failures.push(`新手任务：${error?.message ?? error}`)
    }

    try {
      const picked = await pickInviteFor(credential.session, signalFetcher(signal))
      if (picked) {
        const redemption = await bindInviteCode(credential.session, picked, "", signalFetcher(signal))
        if (redemption.ok && !redemption.alreadyActivated) {
          extras.push(`邀请码 +${_pure.INVITE_REWARD_POINTS} 分`)
          clearUsageCache()
        } else if (!redemption.ok && !_pure.inviteRejectionIsPermanent(redemption.message)) {
          failures.push(`邀请码：${redemption.message}`)
        }
      }
    } catch (error) {
      failures.push(`邀请码：${error?.message ?? error}`)
    }

    if (extras.length) result.message += ` · ${extras.join(" · ")}`
    if (failures.length) {
      result.outcome = "failed"
      result.message += `${result.message ? " · " : ""}未完成：${failures.join("；")}`
    }
    return result
  }

  return {
    // ═══ ① 声明 provider ═══════════════════════════════════════════
    config: async (cfg) => {
      cfg.provider ??= {}
      // ⚠ 用 ??= ：不要覆盖用户在 plugins.json 里配的
      cfg.provider[PROVIDER] ??= {
        name: PROVIDER_NAME,
        npm: NPM,
        api: API_URL,
        // ⚠ 未登录时也必须有内容，否则 magpie 显示 "0 models"
        models: staticModels(),
      }
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      maxConcurrency: 4,
      get options() {
        // 旧宿主（没有 magpie 选项通道）不显示任何选项 —— 与「隐藏设置」的既有语义一致。
        if (!magpie?.option) return []
        return [
          ...(teamMode?.options() ?? []),
          {
            key: "body_dedupe",
            label: "请求体无损去重",
            description: "默认关闭。开启后只折叠逐字节相同的重复消息；多轮对话里重复提问是正常上下文，误删会让模型读不懂上下文，所以只在明确需要省积分时开启。",
            default: false,
          },
          {
            key: "local_file_root",
            label: "本地文件工具根目录",
            description: "默认 *（整台电脑）。填一个绝对路径可把 file_read / file_write / file_patch / file_list 收窄到该目录及其子目录。",
            default: "*",
          },
          {
            key: "local_file_max_bytes",
            label: "本地文件工具大小上限（字节）",
            description: "单次读取或写入的最大字节数，默认 1048576，硬上限 8388608。",
            default: 1048576,
          },
        ]
      },
      // Loomy 没有续期接口；这个值只影响 magpie 何时「尝试」续期，
      // 而 refresh 恒返回 undefined，所以不会真的去续。
      refreshLead: 60_000,

      // ═══ ② 登录 ═══════════════════════════════════════════════════
      methods: [
        {
          type: "oauth",
          label: "手机号 + 短信验证码",
          prompts: [
            { type: "text", key: "phone", message: "手机号（中国大陆 11 位）", placeholder: "13800000000" },
          ],
          authorize: async (inputs) => {
            // ⚠ authorize 不许抛异常：抛出去 magpie 只会看到一次失败，
            //   用户拿不到「为什么」。所以校验收成返回值。
            let phone
            try {
              phone = _pure.normalizePhone(inputs?.phone)
            } catch (error) {
              return { type: "failed", error: String(error?.message ?? error) }
            }
            let msgid
            try {
              msgid = await sendSmsCode(phone)
            } catch (error) {
              // authorize 不许抛异常（见上）：发送失败（网络抖动 / 上游限流 / 号码被拒）
              // 也收成返回值，让用户看到原因，而不是一次无说明的失败。消息已脱敏。
              return { type: "failed", error: String(error?.message ?? error) }
            }
            log(`验证码已发送（尾号 ${phone.slice(-4)}）`)
            return {
              url: "",
              method: "code",
              instructions: `验证码已发送至 ${_pure.maskPhone(phone)}，输入 6 位数字完成登录。`,
              callback: async (code) => {
                let session, userid
                try {
                  ({ session, userid } = await loginBySmsCode(phone, code, msgid))
                } catch (error) {
                  // 验证码错误 / 过期 / 网络失败：同样收成 failed，把上游原因交给用户。
                  return { type: "failed", error: String(error?.message ?? error) }
                }
                const patch = await settleNewAccount(session)
                return {
                  type: "success",
                  access: session,
                  refresh: "",
                  expires: Date.now() + SESSION_TTL_MS,
                  accountId: _pure.maskPhone(phone),
                  uid: userid,
                  phone,
                  ...patch,
                }
              },
            }
          },
        },
        {
          type: "oauth",
          label: "粘贴 session（Loomy 客户端登录态）",
          prompts: [
            {
              type: "password",
              key: "session",
              message: "Loomy session（同时是模型网关的 token）",
              placeholder: "粘贴 session 字符串",
            },
            {
              type: "text",
              key: "note",
              message: "备注名（可选）",
              placeholder: "例如 138****0000",
              validate: () => undefined,
            },
          ],
          authorize: async (inputs) => {
            const session = String(inputs?.session ?? "").trim()
            if (!session) return { type: "failed", error: "请粘贴 session" }
            try {
              await liveModels(session, {})
            } catch {
              return { type: "failed", error: "session 无效或已过期（拉取模型目录失败）" }
            }
            const note = String(inputs?.note ?? "").trim()
            const patch = await settleNewAccount(session)
            return {
              type: "success",
              access: session,
              refresh: "",
              expires: Date.now() + SESSION_TTL_MS,
              accountId: note || `Loomy ${session.slice(-6)}`,
              ...patch,
            }
          },
        },
      ],

      // ═══ ③ 续期 ═══════════════════════════════════════════════════
      /**
       * Loomy **没有续期接口**（实测：无 refresh 端点，会话固定 14 天）。
       *
       * 所以这里显式返回 undefined —— **不伪造 refresh_token**。
       * 伪造的后果比过期更糟：magpie 会以为能自动续，于是把账号标记成
       * 「可恢复」，用户永远等不到「请重新登录」的提示。
       * 过期时由 usage / loader 打 `signIn: "expired"` 让它如实标记。
       */
      async refresh() {
        return undefined
      },

      // ═══ ④ 请求接管 ═══════════════════════════════════════════════
      async loader(getAuth, provider) {
        const auth = await getAuth()
        const credential = _pure.credentialOf(auth)
        // ⚠ 没登录时**也要接管请求**：返回 `{}` = 不接管，宿主会拿占位 key 直连上游，
        //   用户看到的是上游的鉴权错误体（甚至被当限流重试），而不是「请重新登录」。
        //   这里给一个只回 401 的 fetch，带 X-Magpie-Sign-In: expired，宿主据此标记账号。
        if (!credential) {
          return {
            baseURL: API_URL,
            apiKey: "loomy-session",
            async fetch() {
              return new Response(
                JSON.stringify({
                  error: {
                    message: "Loomy 尚未登录或登录已失效，请在插件里重新登录后重试",
                    type: "authentication_error",
                    code: "sign_in_required",
                    status: 401,
                  },
                }),
                {
                  status: 401,
                  headers: { "Content-Type": "application/json", "X-Magpie-Sign-In": "expired" },
                },
              )
            },
          }
        }

        return {
          baseURL: API_URL,
          // AI SDK 会用它发 `Authorization: Bearer <apiKey>`，但我们在 fetch
          // 里把它删掉换成真的 token 双头，所以这里给个占位值即可。
          apiKey: "loomy-session",
          async fetch(input, init) {
            // ⚠ 每次重新读 auth —— 可能已被写回/标记
            const fresh = await getAuth()
            const current = _pure.credentialOf(fresh) ?? credential
            // ⚠ 热路径**只读缓存**，一个额外请求都不发（见 `usage.mjs` 的 `hotUsage`）：
            //   以前这里会顺手拉余额、乃至翻最多 6 页流水，既拖慢首字，也自己给自己加限流。
            const usageValue = hotUsage(current)
            // 无损去重：默认开；显式关（插件选项 body_dedupe=false）才不做。
            let dedupe = false
            try {
              if (magpie?.option?.(PROVIDER, "body_dedupe") === true) dedupe = true
            } catch {
              // 选项读失败按默认关（完整上下文是安全的一侧）
            }
            return chatFetch({
              input,
              init,
              credential: current,
              session: current.session,
              usageValue,
              dedupe,
            })
          },
        }
      },

      // ═══ ⑤ 额度 ═══════════════════════════════════════════════════
      /**
       * 本插件的核心。语义与判据见 `src/pure.mjs` 的 `windowsOf` 注释表。
       *
       * 一句话：**今日池参与路由、永久池只展示、皆空时让这个号沉底。**
       */
      async usage(getAuth, provider) {
        const auth = await getAuth()
        const credential = _pure.credentialOf(auth)
        if (!credential) return { error: "未登录", windows: [] }

        const value = await readUsage(credential)

        // 把推导出来的当天上限记回凭据 → 下次 usage 零额外请求。
        // ⚠ 写回前重读最新凭据：readUsage 可能耗时数秒，期间签到若写入权威 quota，
        //   用开头的旧快照判定+整体覆盖会把权威值抹掉（BUG-1）。quotaToRemember 另有
        //   「凭据已有本业务日有效上限则推导值不覆盖」守卫双保险。
        const freshAuth = await getAuth()
        const freshCred = _pure.credentialOf(freshAuth) ?? credential
        const patch = quotaToRemember(value, freshCred)
        if (patch) await remember(provider?.id ?? PROVIDER, freshAuth, patch)

        const usage = publicUsage(value)
        // 新手任务：一次性可领的 1 万分，只做 aside 展示（不参与路由）。
        // ⚠ 单独缓存 10 分钟 —— 它是另一个端点，而 usage 会被频繁刷新。
        const extra = value._team ? undefined : await onboardingWindowFor(credential)
        if (extra) usage.windows = [...(usage.windows ?? []), extra]
        return usage
      },

      // ═══ ⑥ 签到 ═══════════════════════════════════════════════════
      /**
       * magpie 按**北京时间**每账号每天调一次，当天失败后还会再调。
       *
       * ⚠ outcome 必须是契约六个合法值之一 —— 这是市场插件正在犯的错
       *   （返回 `"success"`，magpie 归 `failed` 却保留 message，
       *    界面于是显示「签到失败 · 每日赠送积分已刷新」）。
       */
      /**
       * 签到钩子 = **每天把能领的都领一遍**。
       *
       * magpie 按北京时间每账号每天调一次，所以这里是「顺手做」的最佳位置：
       *
       *   ① 刷新每日额度（`first-login`，幂等）
       *   ② 领新手任务（`onboarding/tasks/complete`，幂等）
       *   ③ 兑换邀请码（`points/activation`，**每账号一次**）
       *
       * 三件事全部幂等，重复调用无害 —— 这是把它们放在每天签到里的前提。
       * ⚠ ②③ 失败都**不影响签到结果**：它们是一天里顺带做的事，
       *   不是签到的前置条件。
       */
      async checkin(getAuth, provider) {
        return runCheckin({ getAuth, providerId: provider?.id ?? PROVIDER })
      },
    },

    // agent 工具：只提供 Loomy 自身状态，不读取或修改用户文件。
    tool: {
      status: {
        description: "查看讯飞 Loomy 账号实况：登录账号（打码）、今日池与永久池、团队模式。用于自查为什么这个账号没被路由选中，不读取本机文件。",
        args: {
          type: "object",
          properties: {
            account: {
              type: "string",
              description: "可选：目标账号的 authKey（loomy / loomy#xxx）或 accountId。多账号时必填，避免查错号。",
            },
          },
          additionalProperties: false,
        },
        async execute(args = {}, ctx = {}) {
          const { id, record, credential } = toolCredential(ctx?.directory ?? "", args?.account)
          const value = await readUsage(credential, { signal: ctx?.abort })
          const usage = publicUsage(value)
          return {
            provider: PROVIDER,
            authKey: id,
            accountId: record?.accountId ?? credential.accountId ?? "",
            phone: _pure.maskPhone?.(record?.phone ?? credential.phone ?? "") ?? "",
            teamMode: value._team === true,
            windows: usage.windows ?? [],
          }
        },
      },

      checkin: {
        description: "执行一次 Loomy 签到（幂等）：刷新当日赠送额度并领取可领奖励。返回真实 outcome 与到手说明；不写入凭据，不读取本机文件。",
        args: {
          type: "object",
          properties: {
            account: {
              type: "string",
              description: "可选：目标账号的 authKey（loomy / loomy#xxx）或 accountId。多账号时必填，避免查错号。",
            },
          },
          additionalProperties: false,
        },
        async execute(args = {}, ctx = {}) {
          const { record, credential } = toolCredential(ctx?.directory ?? "", args?.account)
          const result = await checkinForTool({
            getAuth: async () => record,
            providerId: PROVIDER,
            signal: ctx?.abort,
          })
          return { provider: PROVIDER, accountId: record?.accountId ?? credential.accountId ?? "", ...result }
        },
      },

      models: {
        description: "列出当前 Loomy 账号真实可用的聊天模型、上下文窗口和工具调用能力。",
        args: {
          type: "object",
          properties: {
            account: {
              type: "string",
              description: "可选：目标账号的 authKey（loomy / loomy#xxx）或 accountId。多账号时必填，避免查错号。",
            },
          },
          additionalProperties: false,
        },
        async execute(args = {}, ctx = {}) {
          const { credential } = toolCredential(ctx?.directory ?? "", args?.account)
          const models = await liveModels(credential.session, staticModels(), signalFetcher(ctx?.abort))
          const entries = Object.entries(models ?? {})
          const declared = new Set(Object.keys(staticModels()))
          return {
            provider: PROVIDER,
            count: entries.length,
            models: entries.map(([id, model]) => ({
              id,
              name: model?.name ?? "",
              declared: declared.has(id),
              context: model?.limit?.context ?? null,
              toolCall: model?.capabilities?.toolcall === true || model?.toolcall === true,
            })),
          }
        },
      },

      ...localFileBridge,
      ...githubBridge,
    },

    // ═══ ⑦ 每账号的模型目录 ═══════════════════════════════════════
    provider: {
      id: PROVIDER,
      name: PROVIDER_NAME,

      async models(provider, { auth } = {}) {
        const credential = _pure.credentialOf(auth)
        if (!credential) return staticModels()

        // ⚠ 缓存命中**直接返回，零网络请求**（静态兜底表也只在真要兜底时才构建）。
        //   以前 teamMode.sync 在缓存判断之前执行 —— 每次 models 刷新（哪怕缓存
        //   新鲜）都要打一次 GET /user/identity，而它一失败（本机实测宿主内 DNS
        //   对 loomyad.xunfei.cn 间歇性 ENOTFOUND）整个 models 调用就 throw，
        //   magpie 随即高频重试，把一次几秒的 DNS 抖动放大成上百条错误日志
        //   （2026-12-03 起实测：单次爆发 128 条 / 20 秒）。
        const hit = catalog.get(credential.session)
        const hitTtl = hit?.failed ? CATALOG_FAIL_TTL_MS : CATALOG_TTL_MS
        // 团队开关被拨动（本地读数变化，零网络）→ 即便缓存新鲜也要先 sync 切换服务端身份，
        // 否则 immediate:true 的重拉命中新鲜缓存、身份最长 10 分钟不生效（BUG-2 / 坑 #22）。
        const toggled = teamMode?.optionToggled?.(credential) === true
        // While the identity circuit breaker is open, sync is skipped and optionOn cannot
        // update, so `toggled` would stay true and bypass the fresh cache on EVERY models()
        // call -> re-introduces the network storm the breaker exists to prevent. Defer the
        // forced refetch until the breaker expires; the next models() then syncs + clears the
        // catalog + refetches, so the switch takes effect by then at the latest.
        const forceRefresh = toggled && Date.now() >= teamSyncBox.downUntil
        if (hit && Date.now() - hit.at < hitTtl && !forceRefresh) return hit.models

        // 并发去重：同一 session 的多次 models() 共用一次拉取（卡片 + 路由组同时刷）。
        const pending = modelsInflight.get(credential.session)
        if (pending) return pending
        const task = fetchModelsFor(credential, teamMode)
        modelsInflight.set(credential.session, task)
        try {
          return await task
        } finally {
          if (modelsInflight.get(credential.session) === task) modelsInflight.delete(credential.session)
        }
      },
    },

    // ═══ ⑧ 每请求加头 ═════════════════════════════════════════════
    /**
     * 同一会话多轮不变；上游没有 cache 头可用，但把会话 id 带上便于
     * 上游/日志关联（与 market 上其它 provider 的做法一致）。
     */
    "chat.headers": async (input, output) => {
      const id = input?.model?.providerID ?? input?.provider?.info?.id
      if (id !== PROVIDER || !input?.sessionID) return
      output.headers["x-loomy-session"] = String(input.sessionID).slice(0, 128)
    },
  }
}

/** 从签到响应里挑出要写回凭据的上限字段（拿不到就不写，不编造）。 */
function quotaPatch(claim) {
  const value = Number(claim?.dailyQuota)
  if (!Number.isFinite(value) || value <= 0) return {}
  return {
    dailyQuota: value,
    ...(claim?.dailyCycleDate ? { dailyCycleDate: claim.dailyCycleDate } : {}),
  }
}

// 供测试引用（⚠ 入口文件不要导出函数，否则会被 magpie 当插件工厂调用）
export const _internal = {
  PROVIDER,
  API_URL,
  pure: _pure,
  staticModels,
  liveModels,
  readUsage,
  publicUsage,
  quotaToRemember,
  quotaPatch,
  claimDailyQuota,
  fetchBalances,
  fetchOnboarding,
  claimAllTasks,
  fetchInviteCodes,
  bindInviteCode,
  fetchActivation,
  // 测试隔离用：清空挂 globalThis 的共享缓存/熔断态（陷阱 #90 的副作用）。
  resetCaches: () => {
    globalThis[Symbol.for("loomy.catalog")]?.clear()
    globalThis[Symbol.for("loomy.models.inflight")]?.clear()
    globalThis[Symbol.for("loomy.onboarding")]?.clear()
    globalThis[Symbol.for("loomy.onboarding.inflight")]?.clear()
    const tb = globalThis[Symbol.for("loomy.teamSync")]
    if (tb) tb.downUntil = 0
    globalThis[Symbol.for("loomy.teamMode.accounts")]?.clear()
    globalThis[Symbol.for("loomy.teamMode.inflight")]?.clear()
    clearUsageCache()
  },
}
