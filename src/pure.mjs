// Loomy · 纯函数层（不碰网络、不碰文件，由 index.mjs 经 `_internal` 交给测试）
//
// ⚠ magpie 的宿主会把入口模块的**每一个函数导出**都当插件工厂调用
//   （`internal/plugin/host.js` 的 `servers()`）。所以 helper 一律待在这个
//   `_pure` 数据对象里，index.mjs 只导出「一个工厂 + `_internal`」。
//
// ════════════════════════════════════════════════════════════════════
// 三条实测结论，本文件的设计全由此而来（测于 2026-10-26）
// ════════════════════════════════════════════════════════════════════
//
// ① `dailyQuota` **不在任何只读端点上**。
//    实测 `/api/v1/points/records`、`/api/v1/points/balance`、`/api/v2/points/records`
//    都只回 `balance` / `dailyBalance` / `availableBalance`；
//    只有 `POST /api/v1/points/first-login`（写端点，幂等）带
//    `dailyQuota` / `dailyConsumed` / `dailyCycleDate`。
//    ⇒ 上限只能「签到/登录时拿到并记进凭据」，**不许硬编码 5000**（活动会变）。
//
// ② 但**今日消耗可以从流水读出来**（降级路径）。
//    V1 `/api/v1/points/records` 每条 debit 带 `consumeSource`（`daily`/`permanent`）
//    与 `dailyCycleDate`，于是
//      quota ≈ dailyBalance + Σ(本业务日 consumeSource=daily 的扣分)
//    两号实测：181\*\*\*\*0632（0/0）→ quota=5000、used=100%；
//              189\*\*\*\*8051 → quota=5000、used=3.96%。
//
// ③ 永久池**不该参与路由**。它无周期、无上限，所以 `aside: true` 且
//    **不给 `amount`/`limit`** —— 给了，magpie 就把它当一条真额度算占比，
//    而「永久池总量 = 剩余」这种假总量正是市场现有插件的缺陷来源。
//
// ════════════════════════════════════════════════════════════════════
// magpie 如何用这些窗口（从二进制里取证的原文，决定本文件所有取舍）
// ════════════════════════════════════════════════════════════════════
//
//   const group = (w) => w.used >= 98 ? "spent" : w.used >= 90 ? "low" : "fine"
//   quotaFill(w){ const used = Math.round(to100(w.used)); return quotaLeft ? 100-used : used }
//   quotaCount(w){ if (!(w.limit > 0)) return w.display || ""; … }
//   const counted = q.windows.filter((w) => !w.unlimited);          // 卡片主环
//   … else if (w.aside) s = t("{api} only  after the others")        // aside 排后面
//   smart 路由：spent 的账号 "answers only when nothing else can"    // 排最后
//   usage 归一：used: Math.max(0, num(w?.used))                       // 缺省即 0
//
// ⇒ **一个空号若不画任何参与路由的窗口，就会以 used:0 的姿态排在前面。**
//   这正是市场插件把蹬空的号顶到路由队首、白撞几百次的根因。

import { BEIJING_UTC_OFFSET_MS, PROVIDER } from "./constants.mjs"
import { redact } from "./hardening.mjs"

/** 邀请双方各得的积分（客户端常量 `nb = 5e3`）。 */
const INVITE_REWARD_POINTS = 5000

export const _pure = {
  windowsOf,
  balanceLine,
  num,

  beijingCycleDate,
  beijingResetAt,
  quotaCoversCycle,
  parseCycle,

  dailyConsumedByCycle,
  mergeQuotaReadings,

  credentialOf,
  normalizeSession,
  maskPhone,
  normalizePhone,
  normalizeCode,

  splitRateSuffix,
  isFreeModel,
  parseModels,
  modelShape,

  prefersTagFormat,
  rewriteImagesToTags,

  buildEscapedPath,
  signedHeaders,

  businessCode,
  upstreamMessage,
  isAuthErrorCode,
  ensureSuccess,
  looksLikeInsufficientPoints,
  checkinOutcome,

  onboardingPoints,
  onboardingTitles,
  normalizeTasks,
  earnedPoints,
  pendingTasks,
  onboardingWindow,

  normalizeInviteCode,
  pickInviteCode,
  inviteRejectionIsPermanent,
  INVITE_REWARD_POINTS,
}

const round = (n) => Math.round(n * 100) / 100

/** 任意值读成有限数；非法回 fallback（**不编造 0** 的场景都显式传 undefined）。 */
function num(value, fallback) {
  // 只认有限 number 与非空白数字串。布尔/数组/对象/null/undefined 一律「没给」：
  // Number(false)=0 / Number([])=0 / Number(true)=1 会击穿守卫，把畸形上游值
  // 编造成余额/上限（audit-5 修了 null/""，这里是同族漏网的布尔/数组）。
  if (typeof value === "number") return Number.isFinite(value) ? value : fallback
  if (typeof value === "string") {
    const s = value.trim()
    if (s === "") return fallback
    const n = Number(s)
    return Number.isFinite(n) ? n : fallback
  }
  return fallback
}

// ════════════════════════════════════════════════════════════════════
// ① 额度窗口 —— 本插件的核心
// ════════════════════════════════════════════════════════════════════

/**
 * @param pools  只读端点的余额读数 `{permanent, daily, total}`
 * @param quota  `{value?, consumed?, cycleDate?, known:boolean, source}`
 * @param now    epoch 毫秒
 *
 * 判据表（四条语义各有单测锁死）：
 *
 * | 情形 | 今日池 | 永久池 |
 * |---|---|---|
 * | 知道上限、有/无消耗 | `used = 100*consumed/quota`，带 amount/limit/resetsAt | `aside`，只 display |
 * | 上限未知但可从流水推 | 用推导值，正常占比 | 同上 |
 * | 上限未知也推不出 | `aside` + `used:0`，**绝不谎报成满额或假占比** | 同上 |
 * | **两池皆 0（号被蹬空）** | 合成一条 `used:100` 的**参与路由**窗口 | 不画（本来就没） |
 */
function windowsOf(pools, quota, now) {
  const permanent = Math.max(0, num(pools?.permanent, 0))
  const daily = Math.max(0, num(pools?.daily, 0))
  const total = num(pools?.total, permanent + daily)
  const windows = []

  // —— 蹬空的号：必须画一条参与路由的满额窗口，让它沉底 ——
  if (total <= 0) {
    windows.push({
      name: "今日积分",
      used: 100,
      display: "积分已耗尽",
      unit: "积分",
      ...(quota?.cycleDate ? { resetsAt: beijingResetAt(quota.cycleDate, now) } : {}),
    })
    return windows
  }

  const ceiling = num(quota?.value, undefined)
  if (quota?.known && ceiling !== undefined && ceiling > 0) {
    const consumed = num(quota?.consumed, undefined) ?? Math.max(0, ceiling - daily)
    const used = round(Math.max(0, Math.min(100, (100 * Math.max(0, consumed)) / ceiling)))
    windows.push({
      name: "今日积分",
      used,
      display: `${daily} / ${ceiling} 积分`,
      amount: Math.max(0, ceiling - daily),
      limit: ceiling,
      unit: "积分",
      resetsAt: beijingResetAt(quota.cycleDate, now),
    })
  } else {
    // 上限拿不到：说还剩多少，但**不声称占比**（画成 aside 即不参与路由打分）。
    windows.push({
      name: "今日积分",
      used: 0,
      aside: true,
      display: `${daily} 积分剩余（今日上限未知）`,
      unit: "积分",
      ...(quota?.cycleDate ? { resetsAt: beijingResetAt(quota.cycleDate, now) } : {}),
    })
  }

  if (permanent > 0) {
    windows.push({
      name: "永久积分",
      used: 0,
      aside: true,
      display: `${permanent} 积分`,
      unit: "积分",
    })
  }

  return windows
}

/** 卡片顶部的总余额行（厂商自己的数，不做二次加工）。 */
function balanceLine(total) {
  const n = num(total, 0)
  return `${Math.max(0, Math.round(n))} 积分`
}

// ════════════════════════════════════════════════════════════════════
// ② 业务日（东八区）
// ════════════════════════════════════════════════════════════════════

/** epoch 毫秒 → 东八区业务日 `YYYY-MM-DD`。 */
function beijingCycleDate(now) {
  return new Date(now + BEIJING_UTC_OFFSET_MS).toISOString().slice(0, 10)
}

/** `YYYY-MM-DD` → 该日 00:00（东八区）的 epoch 毫秒；解析失败回 undefined。 */
function parseCycle(cycleDate) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(cycleDate ?? "").trim())
  if (!m) return undefined
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) - BEIJING_UTC_OFFSET_MS
}

/**
 * 该业务日的重置时刻 = 次一北京日的 **00:05**（ISO 字符串）。
 *
 * 留 5 分钟：踩北京 0 点的那次请求不该记到厂商已经关闭的那一天上。
 * `cycleDate` 解析不出来时，退到「now 所在北京日的次日 00:05」。
 * 若算出来已经过去（缓存里的旧日期），再推一天，**不返回过去的时间**
 * —— magpie 拿 resetsAt 算倒计时，给旧值会显示成「已重置」。
 */
function beijingResetAt(cycleDate, now) {
  const parsed = parseCycle(cycleDate)
  const day = parsed !== undefined ? parsed : beijingMidnightOf(now)
  let reset = day + 86_400_000 + 5 * 60_000
  while (reset <= now) reset += 86_400_000
  return new Date(reset).toISOString()
}

function beijingMidnightOf(now) {
  const d = new Date(now + BEIJING_UTC_OFFSET_MS)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - BEIJING_UTC_OFFSET_MS
}

/**
 * 这条 quota 是否还描述**当前**这个北京日。
 *
 * ⚠ 旧上限不能跨日沿用：上限是厂商的（活动会调），而它是**昨天**签到时
 *   拿到的。沿用昨天的数会让今日占比算错，所以日期已过就当作没有，
 *   等今天的签到 —— 宁可降级成「上限未知」，也不要谎报一个错占比。
 * ⚠ 完全没有日期时**保守保留**：`dailyCycleDate` 是厂商字段，可能不下发，
 *   而「永远等不到上限」比「偶尔沿用一次」更接近缺陷。
 */
function quotaCoversCycle(cycleDate, now) {
  const parsed = parseCycle(cycleDate)
  if (parsed === undefined) return true
  return parsed + 86_400_000 + 5 * 60_000 > now + 60_000
}

// ════════════════════════════════════════════════════════════════════
// ③ 流水推导 + 读数合并
// ════════════════════════════════════════════════════════════════════

/** 本业务日从 daily 池扣掉的总分（V1 records 才有这两个维度）。 */
function dailyConsumedByCycle(list, cycleDate) {
  let sum = 0
  for (const row of Array.isArray(list) ? list : []) {
    if (row?.direction !== "debit") continue
    if (row?.consumeSource !== "daily") continue
    const rowCycle = typeof row?.dailyCycleDate === "string" ? row.dailyCycleDate.trim() : ""
    if (cycleDate !== undefined && rowCycle !== "" && rowCycle !== cycleDate) continue
    const n = num(row?.pointsActual, 0)
    if (n > 0) sum += n
  }
  return sum
}

/**
 * 把三个上限来源合成一条 quota。优先序：
 *   签到实测（凭据里记的）> 流水推导 > 未知
 *
 * 每条都过 `quotaCoversCycle`：跨日的旧值一律作废。
 */
function mergeQuotaReadings(remembered, derived, now) {
  const remValue = num(remembered?.value, undefined)
  if (
    remValue !== undefined &&
    remValue > 0 &&
    quotaCoversCycle(remembered?.cycleDate, now)
  ) {
    return {
      value: remValue,
      cycleDate: remembered?.cycleDate ?? undefined,
      consumed: num(derived?.consumed, undefined),
      known: true,
      source: "checkin",
    }
  }

  const derValue = num(derived?.value, undefined)
  if (derValue !== undefined && derValue > 0) {
    return {
      value: derValue,
      cycleDate: derived?.cycleDate ?? undefined,
      consumed: num(derived?.consumed, 0),
      known: true,
      source: "derived",
    }
  }

  return { value: undefined, cycleDate: undefined, consumed: undefined, known: false, source: "unknown" }
}

// ════════════════════════════════════════════════════════════════════
// ④ 凭据形状
// ════════════════════════════════════════════════════════════════════

/**
 * magpie 交来的 auth 有四种形态，全部要认（sucooer 只认第一种，
 * 于是收到 provider 映射就返回 null → 卡片永远「未登录」）：
 *
 *   A `{type:"oauth", access, refresh, expires, accountId, uid, phone, dailyQuota…}`
 *   B `{type:"oauth", access}`
 *   C provider 映射 `{"loomy":{…}, "loomy#xxxx":{…}}`
 *   D 裸 session 字符串
 */
function credentialOf(auth) {
  if (typeof auth === "string") {
    const session = normalizeSession(auth)
    return session ? { session, accountId: "", uid: "", phone: "" } : null
  }
  if (!auth || typeof auth !== "object") return null

  // 读侧兼容 skill 的两种口径：铁律5 要求顶层 key，contract §P1.3 允许 oauth
  // 回调回 access。已登录的账号实测是 access 形状且全部功能正常，所以写入形状
  // 不动；这里同时认 key —— 万一宿主/迁移把记录升级成 key，凭据解析不会断。
  const fromKey = typeof auth.key === "string" && auth.key.trim()
  if (fromKey) return fromRecord({ ...auth, access: auth.key })
  if (typeof auth.access === "string" && auth.access.trim()) return fromRecord(auth)

  const candidates = [auth[PROVIDER], ...Object.values(auth)].filter(
    (v) => v && typeof v === "object" && !Array.isArray(v) && sessionOf(v) !== "",
  )
  return candidates.length ? fromRecord({ ...candidates[0], access: sessionOf(candidates[0]) }) : null
}

/** 从一条记录里取 session 字符串：key 优先，access 兜底；非字符串一律空（防 .trim 崩）。 */
function sessionOf(rec) {
  if (typeof rec?.key === "string" && rec.key.trim()) return rec.key
  if (typeof rec?.access === "string" && rec.access.trim()) return rec.access
  return ""
}

/** 归一化粘贴的 session：剥首尾引号与 `Bearer ` 前缀（用户常连同前缀一起粘）。 */
function normalizeSession(raw) {
  let s = String(raw ?? "").trim()
  let prev
  do {
    prev = s
    s = s.replace(/^["']+|["']+$/g, "").trim()
    s = s.replace(/^Bearer\s+/i, "").trim()
  } while (s !== prev)
  return s
}

function fromRecord(rec) {
  return {
    session: normalizeSession(rec.access),
    accountId: typeof rec.accountId === "string" ? rec.accountId : "",
    uid: typeof rec.uid === "string" ? rec.uid : "",
    phone: typeof rec.phone === "string" ? rec.phone : "",
    dailyQuota: num(rec.dailyQuota, undefined),
    dailyCycleDate: typeof rec.dailyCycleDate === "string" && rec.dailyCycleDate.trim()
      ? rec.dailyCycleDate.trim()
      : undefined,
    expires: num(rec.expires, undefined),
  }
}

function maskPhone(phone) {
  const chars = [...String(phone ?? "")]
  if (chars.length < 7) return String(phone ?? "")
  return `${chars.slice(0, 3).join("")}****${chars.slice(-4).join("")}`
}

function normalizePhone(raw) {
  const trimmed = String(raw ?? "").replace(/[\s-]/g, "").replace(/^\+86/, "")
  const digits = /^86\d{11}$/.test(trimmed) ? trimmed.slice(2) : trimmed
  if (!/^1[3-9]\d{9}$/.test(digits)) throw Object.assign(new Error("请填写 11 位中国大陆手机号"), { status: 400 })
  return digits
}

function normalizeCode(raw) {
  const trimmed = String(raw ?? "").trim()
  if (!/^\d{6}$/.test(trimmed)) throw Object.assign(new Error("请填写 6 位数字验证码"), { status: 400 })
  return trimmed
}

// ════════════════════════════════════════════════════════════════════
// ⑤ 模型目录
// ════════════════════════════════════════════════════════════════════

/** 从展示名尾部拆 `(x3.0)` / `（x0.8）` 形态的积分倍率，其余标签原样保留。 */
function splitRateSuffix(name) {
  const trimmed = String(name ?? "").trimEnd()
  const half = trimmed.endsWith(")")
  const full = trimmed.endsWith("）")
  if (!half && !full) return [trimmed, undefined]
  const open = trimmed.lastIndexOf(half ? "(" : "（")
  if (open < 0) return [trimmed, undefined]
  const inner = trimmed.slice(open + 1, trimmed.length - 1).trim()
  const digits = /^[xX]([\d.]+)$/.exec(inner)?.[1]
  if (!digits || !/\d/.test(digits)) return [trimmed, undefined]
  const body = trimmed.slice(0, open).trimEnd()
  return [body || trimmed, `x${digits}`]
}

/**
 * 这个模型**不花账号的积分**吗？—— magpie 的 `free` 字段。
 *
 * 为什么需要它：magpie 有 `"free"` 这个路由模式（界面叫 *Free first*），
 * 契约原文是「模型供应商不消耗本订阅的额度或积分」。命中它的模型会被
 * **优先派发**，所以标错等于把本该免费的请求算进收费档。
 *
 * ⚠ 判据**不能**只看 `rate === 0`：
 *   - 本机实测 `plugin-providers.json` 里 `rate === 0` 的条目 51 条，
 *     其中 `free: true` 只有 13 条 —— 其余是「套餐内不按次计费」，
 *     例如 qoder 的 `ultimate` / `dfmodel`，它们仍消耗套餐额度，不是免费。
 *   - Loomy 的 `auto`（自动·均衡）也没有倍率文本，但它会落到别的模型上
 *     去花积分，同样不是免费。
 *
 * Loomy 的判据只有两条，且都来自上游自己的文字：
 *   1. 展示名里明确写了「免费」（如 `Spark-X2.6 正式版(限时免费)(x0.0)`）
 *   2. 倍率文本是 `x0.0`（成本 0 倍，即不扣分）
 * 两者都是上游写在 `name` 里的声明，不是我们从别处推的。
 */
function isFreeModel(displayName, rate) {
  const name = String(displayName ?? "")
  if (/免费/.test(name)) return true
  return typeof rate === "string" && /^x0(\.0+)?$/i.test(rate.trim())
}

/**
 * 解析 `GET /api/v1/models`（实测 13 条 chat 模型）。
 *
 * ⚠ 只保留 `type === "chat"`：上游还下发 image 型条目，列出来就是
 *   让用户选中一个必然失败的「模型」。
 */
function parseModels(payload) {
  const rows = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : []
  const out = []
  for (const row of rows) {
    const id = typeof row?.id === "string" ? row.id.trim() : ""
    if (!id) continue
    if (typeof row?.type === "string" && row.type !== "chat") continue

    const caps = row?.capabilities && typeof row.capabilities === "object" ? row.capabilities : undefined

    // 上游会把视频生成模型（seedance-2-0/2-5）也标成 type:"chat"，但它们的
    // output_modalities 是 ["video"]、output.text=false —— 塞进 chat 菜单
    // 等于让用户选一个必然走错协议的模型。按 skill §5：output.text:false
    // 就该被踢出 chat 列表，这里在解析层直接过滤（2026-12-10 实测目录）。
    const outputModalities = Array.isArray(caps?.output_modalities) ? caps.output_modalities : undefined
    if (outputModalities && !outputModalities.some((v) => String(v).toLowerCase() === "text")) continue
    if (caps?.output?.text === false) continue
    // 倍率来源优先级（2026-12-24 实测）：
    //   ① 桌面端目录行自带的 `display_multiplier`（`/api/v1/desktop/models`，
    //      如 DeepSeek V4.1 Flash 1214 = 2、Hy4 Flash = 0.5）；
    //   ② 展示名尾部 `(xN.N)` / `（xN.N）`（旧版 `/api/v1/models` 仍可能带）；
    //   ③ 都没有 → undefined（`modelShape` 再回退静态表实测值）。
    const name = typeof row?.name === "string" && row.name.trim() ? row.name : id
    const [cleanName, suffix] = splitRateSuffix(name)
    const displayMultiplier = readDisplayMultiplier(row?.display_multiplier)
    const rate = displayMultiplier !== undefined
      ? `x${Number.isInteger(displayMultiplier) ? displayMultiplier.toFixed(1) : displayMultiplier}`
      : suffix
    const efforts = Array.isArray(row?.reasoning_efforts)
      ? row.reasoning_efforts.filter((e) => typeof e === "string" && e.trim() !== "")
      : []
    // 上游省略能力字段时返回 undefined，让 modelShape 回退静态表的实测值；
    // 不能默认成 true —— 那会把「未知」伪装成「支持工具/视觉」。
    const reasoning = caps?.reasoning === true || efforts.length > 0
      ? true
      : (caps?.reasoning === false ? false : undefined)
    const functionCalling = caps?.function_calling ?? caps?.tool_calling
    const toolCall = functionCalling === true
      ? true
      : (functionCalling === false ? false : undefined)
    const images = caps && (caps.vision !== undefined || Array.isArray(caps.input_modalities))
      ? (caps.vision === true || hasModality(caps.input_modalities, "image"))
      : undefined
    const video = caps && Array.isArray(caps.input_modalities)
      ? hasModality(caps.input_modalities, "video")
      : undefined

    out.push({
      id,
      name: cleanName || id,
      context: positive(row?.context_length) ?? positive(row?.context_window) ?? positive(row?.max_input_tokens),
      output: positive(row?.max_output_tokens) ?? positive(row?.max_completion_tokens),
      reasoning,
      toolCall,
      images,
      video,
      efforts,
      defaultEffort:
        typeof row?.default_reasoning_effort === "string" ? row.default_reasoning_effort : undefined,
      rate,
      free: isFreeModel(row?.name, rate),
    })
  }
  return out
}

/**
 * 桌面端目录行自带的倍率（`display_multiplier`，2026-12-24 实测
 * `/api/v1/desktop/models`）。只认正数与「正数字符串」；0 / 空 / 非法一律
 * undefined —— 0 是「没给」，不能被当成「免费」写进 `rate`。
 */
function readDisplayMultiplier(value) {
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : undefined
  if (typeof value === "string") {
    const n = Number(value.trim())
    return Number.isFinite(n) && n > 0 ? n : undefined
  }
  return undefined
}

function hasModality(list, want) {
  return Array.isArray(list) && list.some((v) => typeof v === "string" && v.toLowerCase() === want)
}

function positive(v) {
  // 只认 number / 数字串：Number(true)=1、Number([])=0 会编造窗口长度。
  if (typeof v !== "number" && typeof v !== "string") return undefined
  const n = Number(typeof v === "string" ? v.trim() : v)
  return Number.isFinite(n) && n > 0 ? n : undefined
}

/**
 * 上游模型 → magpie 的模型条目。
 *
 * ⚠ `limit.context` 会被 magpie 转给 agent，决定它何时压缩对话；更要紧的是
 *   **路由组按组内最大值算窗口** —— 填小会把整组拉低（本工作区踩过：
 *   插件声明 131072 而卡片填 1M，同一个模型两条路径报两个值）。
 *   Loomy 的 chat 模型上游实测就是 1,048,576，**原样上报，不二次收缩**。
 */
function modelShape(m, base = {}) {
  const efforts = m.efforts ?? []
  const baseCaps = base?.capabilities ?? {}
  const reasoning = m.reasoning ?? baseCaps.reasoning ?? false
  const toolCall = m.toolCall ?? baseCaps.toolcall ?? base?.toolcall ?? base?.tool_call ?? false
  const images = m.images ?? baseCaps.attachment ?? base?.attachment ?? false
  const video = m.video ?? baseCaps.input?.video ?? false
  const defaultEffort = m.defaultEffort ?? base?.defaultEffort
  const effortNames = efforts.length
    ? efforts
    : (base?.variants && Object.keys(base.variants).length ? Object.keys(base.variants) : ["low", "medium", "high"])
  const shape = {
    ...base,
    id: m.id,
    name: m.name || m.id,
    api: { id: m.id, url: base?.api?.url, npm: base?.api?.npm },
    status: "active",
    limit: {
      context: m.context ?? base?.limit?.context ?? 0,
      output: m.output ?? base?.limit?.output ?? 0,
    },
    capabilities: {
      ...baseCaps,
      temperature: true,
      reasoning: !!reasoning,
      attachment: !!images,
      toolcall: toolCall,
      input: {
        ...(baseCaps.input ?? {}),
        text: true,
        image: !!images,
        audio: baseCaps.input?.audio ?? false,
        video: !!video,
        pdf: baseCaps.input?.pdf ?? false,
      },
      output: { ...(baseCaps.output ?? {}), text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    // 契约 §P4.2 双写：provider.models 读顶层 toolcall，config 静态读顶层 tool_call；
    // 只写 capabilities.toolcall 在部分宿主路径会静默关工具。modalities/attachment
    // 是 config 静态形态的能力声明，与 capabilities 并存（宿主按位置各取所需）。
    toolcall: toolCall,
    tool_call: toolCall,
    attachment: !!images,
    modalities: {
      input: ["text", ...(images ? ["image"] : []), ...(video ? ["video"] : [])],
      output: ["text"],
    },
    variants: reasoning ? Object.fromEntries(effortNames.map((e) => [e, {}])) : {},
  }
  if (reasoning && typeof defaultEffort === "string" && defaultEffort.trim()) {
    shape.defaultEffort = defaultEffort.trim()
  }
  // 上游 2026-12-10 起展示名不再带 `(x2.0)` 后缀 → parseModels 拿不到 rate。
  // 静态表是逐模型实测过的倍率，上游不给时沿用它；两者都没有就不画倍率。
  if (m.rate ?? base?.rate) shape.rate = m.rate ?? base.rate
  // ⚠ free 判据只来自厂商声明（上游展示名里的「免费」/x0.0），不继承静态表：
  //   parseModels 的 isFreeModel 恒返回 boolean（false=不免费），`(m.free ?? base.free)`
  //   在 false 上不会回退；若强行改成「true 就继承」，一个已涨价模型的旧 free=true
  //   会导致 magpie 的 Free-first 路由白烧积分（见 tests/checkin.test.mjs 的 Spark-X2.6 用例）。
  shape.free = m.free === true
  // 免费模型显式零成本（契约生产模板）：cost.input/output 必须是 number（陷阱 #128）。
  if (shape.free) shape.cost = { input: 0, output: 0 }
  return shape
}

// ════════════════════════════════════════════════════════════════════
// ⑥ 图片格式适配
// ════════════════════════════════════════════════════════════════════

/**
 * 已知**不吃** `image_url` 的模型 → true（发送前就把图片改写成 `<image_base64>` 标记）。
 *
 * 实测 **2026-11-08**，同一张合法 1×1 PNG 的两种投递形态 × 8 个对话模型：
 *   `image_url` data URI 只在**讯飞自研后端**上整条 400 ——
 *     iflytek-spark-loomy  → `请求有误，请重试；若多次出现请更新应用版本`
 *     alibaba-dashscope    → `暂不支持该图片格式，请更换图片后再试`
 *   而 `<image_base64>` 文本标记在**全部 8 个模型**上都是 200。
 *   ⇒ 只要 `image_url` 被投给 spark / dashscope，整条请求就 400。
 *
 * 网关的后端**路由会漂移**（同一个 model 名不一定落同一个后端），所以判据只是
 * 「大概率吃不下」的第一道闸；`chat.mjs` 另有一条按**文案**认的兜底重发。
 *
 * ⚠ 判据对大小写不敏感，并忽略 `group/` 这类前缀（`group/qwen-3.8-max` 算命中）。
 * ⚠ GLM / mimo 实测接受 `image_url`，**不在**清单里（保留原生视觉）。
 */
function prefersTagFormat(modelId) {
  const id = String(modelId ?? "").trim().toLowerCase()
  if (!id) return false
  const bare = id.slice(id.lastIndexOf("/") + 1)
  return [bare, id].some((name) => TAG_FORMAT_MODELS.some((re) => re.test(name)))
}

/**
 * 实测不吃 `image_url` 的模型族（矩阵与日期见 `prefersTagFormat` 的注释）。
 *
 * ⚠ **DeepSeek 不在这张表里**（2026-11-08 实测推翻旧结论，见 commit 说明）：
 *   同一张 1×1 PNG，DeepSeek-V4.1-Flash 收 `image_url` 得 200 且
 *   `prompt_tokens` 219，收 `<image_base64>` 标记得 200 且 `prompt_tokens` 102 ——
 *   219 > 102 说明上游把 data URI **真解码成图片 token**，不是当截断的 base64 文本读。
 *
 *   而标记形态的代价是：每字节 base64 都算成一个 prompt token。2026-11-08 02:50
 *   那次请求 32 张图 / 17.1 M 字符 ⇒ 约 400 万 token，直接撞爆 1,048,576 的上下文
 *   上限，上游回 `请求有误，请重试…` —— 就是这条 400 的来源。
 *   ⇒ DeepSeek 必须保留原生 `image_url`，绝不能再把图文本化。
 */
const TAG_FORMAT_MODELS = [
  /minimax/, // MiniMax-M3 → spark
  /qwen-?3\.8-?max/, // qwen-3.8-max → spark
  /qwen-?3\.8-?flash/, // qwen3.8-flash → dashscope
  /kimi/, // Kimi-k2.6 → spark
  /spark-/, // spark-x2.6 → spark（讯飞自研）
  /^auto$/, // 路由可能落到 spark —— 标记形态全模型都 200，统一按标记发
]

function tagOfBlock(block) {
  if (!block || block.type !== "image_url") return null
  const url = block?.image_url?.url
  if (typeof url !== "string" || !url.startsWith("data:")) return null
  const comma = url.indexOf(",")
  if (comma < 0) return null
  return `<image_base64>${url.slice(comma + 1)}</image_base64>`
}

/** 把 image 块并入相邻 text 块（上游实测认可的形态）。 */
function rewriteImagesToTags(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : null
  if (!messages) return body
  const convertible = messages.some(
    (msg) => Array.isArray(msg?.content) && msg.content.some((b) => tagOfBlock(b) !== null),
  )
  if (!convertible) return body

  const next = JSON.parse(JSON.stringify(body))
  for (const message of next.messages) {
    if (!Array.isArray(message?.content)) continue
    const content = message.content
    for (let index = content.length - 1; index >= 0; index--) {
      const tag = tagOfBlock(content[index])
      if (tag === null) continue
      content.splice(index, 1)
      const previous = index > 0 ? content[index - 1] : null
      if (previous?.type === "text" && typeof previous.text === "string") {
        previous.text += `\n${tag}`
      } else if (content[index]?.type === "text" && typeof content[index].text === "string") {
        content[index].text = `${tag}\n${content[index].text}`
      } else {
        content.splice(index, 0, { type: "text", text: tag })
      }
    }
  }
  return next
}

// ════════════════════════════════════════════════════════════════════
// ⑦ 账号接口签名（HMAC-SHA1，复刻客户端 generateSignature）
// ════════════════════════════════════════════════════════════════════

/** 路径分段转义。当前账号接口只含字母与 `/`，仍实现完整规则以免将来静默出错。 */
function buildEscapedPath(p) {
  let clean = String(p ?? "")
  if (!clean.startsWith("/")) clean = `/${clean}`
  if (clean.length > 1 && clean.endsWith("/")) clean = clean.slice(0, -1)
  return clean
    .split("/")
    .map((segment) => {
      let out = ""
      for (const byte of new TextEncoder().encode(segment)) {
        const ch = String.fromCharCode(byte)
        out += /[A-Za-z0-9\-_.~]/.test(ch) ? ch : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`
      }
      return out
    })
    .join("/")
}

/**
 * 待签串 9 段 `\n` 连接：
 *   METHOD\n ESCAPED_PATH\n ""(query)\n CONTENT_MD5\n content-type\n
 *   DATE(UTC)\n NONCE\n ""(signed headers)\n ""(canonicalized headers)
 *
 * 加密原语由调用方注入（`crypto.mjs`），这样本文件保持纯函数、可离线测。
 */
function signedHeaders(method, path, bodyString, secrets) {
  const md5 = bodyString ? secrets.md5Base64(bodyString) : ""
  const date = secrets.utcnow()
  const nonce = secrets.uuid()
  const stringToSign = [
    String(method).toUpperCase(),
    buildEscapedPath(path),
    "",
    md5,
    "application/json",
    date,
    nonce,
    "",
    "",
  ].join("\n")
  const signature = secrets.hmacSha1Base64(secrets.accessKeySecret, stringToSign)
  const headers = {
    Authorization: `account ${secrets.accessKeyId}:${signature}`,
    Date: date,
    Nonce: nonce,
  }
  if (md5) headers["Content-MD5"] = md5
  return headers
}

// ════════════════════════════════════════════════════════════════════
// ⑧ 信封、错误归类、签到 outcome
// ════════════════════════════════════════════════════════════════════

function businessCode(payload) {
  const code = payload?.code
  if (typeof code === "string") return code.trim()
  // 数字码也要认：上游若回 `{"code":100002}`，只认字符串会让失效信封既不进鉴权 401、
  // 也不进 hasError，被当 200 正常回答喂给 agent（A1 头号灾难）。
  if (typeof code === "number" && Number.isFinite(code)) return String(code)
  return ""
}

function upstreamMessage(payload) {
  const text = payload?.desc ?? payload?.message ?? payload?.msg
  return typeof text === "string" ? text.trim() : ""
}

function isAuthErrorCode(code) {
  return ["020002", "100002"].includes(code)
}

/** 业务码非 000000 时抛；登录态失效归 401 并带 `signIn:"expired"`（magpie 据此标记账号）。 */
function ensureSuccess(payload, what, extra = []) {
  const code = businessCode(payload)
  if (code === "000000") return
  const message = upstreamMessage(payload)
  const detail = redact(message ? `${what}：${message}` : `${what}失败（上游 code=${code || "无"}）`, extra)
  if (isAuthErrorCode(code)) throw Object.assign(new Error(detail), { signIn: "expired", status: 401 })
  throw Object.assign(new Error(detail), { status: 502 })
}

/**
 * 「积分余额不足」判据 —— 必须**窄**。
 *
 * 上游是 HTTP 400 + 中文文案，不是结构化额度错误；泛词（quota/balance/不足）
 * 会误伤模型正文里恰好讨论「余额」的内容。
 */
function looksLikeInsufficientPoints(text) {
  const t = String(text ?? "")
  return /积分余额不足|积分不足|余额不足，请获取积分|请获取积分后再试/.test(t)
}

/**
 * 把签到结果映射成 magpie 的 outcome。
 *
 * ⚠⚠ 这是市场插件正在犯的那个错：契约的合法值只有
 *   `claimed / done / ineligible / inactive / captcha / failed`
 *   （`magpie-plugin-contract-full.txt` 的 `checkinOutcomes`）。
 *   sucooer 成功时返回 `{outcome:"success"}` —— 不在表里，
 *   magpie 一律归为 `failed` 但**保留 message**，于是用户看到
 *   「签到失败 · 每日赠送积分已刷新」这种自相矛盾的行。
 *
 * 幂等判据是响应体的 `alreadyProcessed`（重复调用同样回 HTTP 200），
 * 所以「今天已领」必须是 `done` 而不是 `claimed` —— 后者会让用户
 * 以为每天都真的加了额度。
 */
function checkinOutcome(raw) {
  if (raw?.ok === false) {
    return { outcome: "failed", message: raw.message || "每日额度刷新失败" }
  }
  if (raw?.alreadyProcessed === true) {
    const quota = num(raw?.dailyQuota, undefined)
    const balance = num(raw?.dailyBalance, undefined)
    // 余额缺失时不得写 `0/5000` —— 那等于告诉用户「今天的分已经花光了」。
    return {
      outcome: "done",
      message: quota === undefined
        ? "今日额度已刷新"
        : balance === undefined
          ? `今日额度已刷新（今日上限 ${quota} 积分）`
          : `今日额度已刷新（${balance}/${quota} 积分）`,
    }
  }
  // 首次处理：本次新发放的额度 = quota - consumed（两个都缺时不编造）
  const quota = num(raw?.dailyQuota, undefined)
  const consumed = num(raw?.dailyConsumed, undefined)
  const balance = num(raw?.dailyBalance, undefined)
  const credit =
    quota !== undefined && consumed !== undefined
      ? Math.max(0, quota - consumed)
      : (balance ?? quota)
  // 三个数都拿不到 → 只报「已刷新」，不编 `+0 积分`（那读起来像「这次没加分」）。
  return credit === undefined
    ? { outcome: "claimed", message: "每日赠送额度已刷新（上游未给具体分值）" }
    : {
        outcome: "claimed",
        credit,
        message: `每日赠送额度已刷新（+${credit} 积分）`,
      }
}

// ════════════════════════════════════════════════════════════════════
// ⑨ 新手任务（onboarding）—— 一次性可领的 1 万分
// ════════════════════════════════════════════════════════════════════
//
// Loomy 把「新手任务」的奖励做成一笔**可主动领取**的积分，总计 10,000 分：
//
// | key | 任务 | 分值 |
// |---|---|---|
// | first_message | 发送你的第一条消息 | 500 |
// | pick_skill | 试试选择一个技能 | 1000 |
// | generate_ppt | 生成第一份 PPT | 1500 |
// | set_schedule | 设置定时任务 | 1000 |
// | install_skill | 在技能广场安装一个技能 | 1500 |
// | configure_remote | 配置远程控制 | 1000 |
// | create_soul | 创建你的第一个搭子 | 1500 |
// | share_soul | 把搭子分享给朋友 | 2000 |
//
// 端点：`GET /api/v1/onboarding/tasks`（只读）与
// `POST /api/v1/onboarding/tasks/complete {key}`（幂等写）。
// 实测（2026-10-26）：两个账号都能读，`first_message` 已完成的那个账号
// 流水里确实有「新手任务-发送第一条消息 +500」的 credit 记录 —— 说明
// 领取是真到账的，不是展示用的假数字。
//
// ⚠ 这笔钱**不参与每日池**，也不该拿它去算占比（它是一次性的，
// 领完就没了）。所以只作为 `aside` 窗口展示「还能领多少」，不驱动路由。

/** 任务 key → 分值。**上游可能调**，所以按「未知 key 忽略」处理，不硬断言总数。 */
function onboardingPoints() {
  return {
    first_message: 500,
    pick_skill: 1000,
    generate_ppt: 1500,
    set_schedule: 1000,
    install_skill: 1500,
    configure_remote: 1000,
    create_soul: 1500,
    share_soul: 2000,
  }
}

function onboardingTitles() {
  return {
    first_message: "发送第一条消息",
    pick_skill: "选择一个技能",
    generate_ppt: "生成第一份 PPT",
    set_schedule: "设置定时任务",
    install_skill: "安装一个技能",
    configure_remote: "配置远程控制",
    create_soul: "创建第一个搭子",
    share_soul: "分享搭子给朋友",
  }
}

/** 把上游 `tasks` 归一成只有已知 key 的布尔表（未知 key 丢掉，缺的补 false）。 */
function normalizeTasks(raw) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}
  const out = {}
  for (const key of Object.keys(onboardingPoints())) out[key] = src[key] === true
  return out
}

/** 已领取的分值合计。 */
function earnedPoints(tasks) {
  const points = onboardingPoints()
  let sum = 0
  for (const [key, value] of Object.entries(points)) if (tasks?.[key] === true) sum += value
  return sum
}

/**
 * 未领取的任务，按分值从高到低（先领大的）。
 *
 * ⚠ 只列**未完成**的：已完成的再 POST 是幂等的，但没必要发请求。
 * ⚠ 不要在 usage 的热路径上调这个 —— 它是另一个端点，而 usage 会频繁刷新。
 *   只在 checkin（每天一次）和显式领取时读。
 */
function pendingTasks(tasks) {
  const points = onboardingPoints()
  const titles = onboardingTitles()
  return Object.entries(points)
    .filter(([key]) => tasks?.[key] !== true)
    .map(([key, value]) => ({ key, points: value, title: titles[key] }))
    .sort((a, b) => b.points - a.points)
}

/**
 * 新手任务作为一个 `aside` 窗口：只说「还能领多少」，不参与路由。
 *
 * 为什么不参与路由：这笔额度是一次性的，领完即止；把它算进占比会让
 * 一个「任务没做完」的账号看起来还有大量额度，从而被优先派活。
 */
function onboardingWindow(tasks, total) {
  const points = onboardingPoints()
  const earned = earnedPoints(tasks)
  const cap = Number.isFinite(total) && total > 0 ? total : Object.values(points).reduce((a, b) => a + b, 0)
  const left = Math.max(0, cap - earned)
  if (left <= 0) return null
  const pending = pendingTasks(tasks).length
  return {
    name: "新手任务",
    used: 0,
    aside: true,
    display: `可领 ${left} 积分（${pending} 项待完成）`,
    unit: "积分",
  }
}

// ════════════════════════════════════════════════════════════════════
// ⑩ 邀请码
// ════════════════════════════════════════════════════════════════════
//
// 客户端文案原文（asar 里 `gde()`，常量 `nb = 5e3`）：
//   「分享有礼 — 邀请好友双方各获取 5000 积分」
// ⚠ 是 **5000**。别和新手任务里 `share_soul` 的 2000 搞混 —— 那是两笔不同的奖励。
//
// 每个账号**只能兑换一次**（客户端文案：「您可以使用邀请码兑换一次积分」），
// 所以「新账号登录时捎上老账号的邀请码」这件事，天然只在首次有意义。

/** 邀请码的形态校验：上游实测是 6 位大写字母数字（`E4DPT6` / `FDW3CU`）。 */
function normalizeInviteCode(raw) {
  const code = String(raw ?? "").trim().toUpperCase()
  if (!code) return ""
  if (!/^[A-Z0-9]{4,16}$/.test(code)) return ""
  return code
}

/** 双方各得的积分（客户端常量 `nb = 5e3`）。 */
/**
 * 从已有账号的邀请码里挑一个给新账号用。
 *
 * 规则：
 *   - 只用 `status === "active"` 且**还有余量**（`usedCount < maxUses`）的码
 *   - `maxUses <= 0` 视为不限（上游没给上限）
 *   - 优先**用得最少**的（把额度摊开，而不是把一个码用满）
 *   - 排除新账号自己的码（不能自己邀请自己）
 */
function pickInviteCode(candidates, selfCode) {
  const usable = (Array.isArray(candidates) ? candidates : []).filter(
    (x) =>
      x &&
      typeof x.code === "string" &&
      x.code &&
      x.code !== selfCode &&
      (x.status === "" || x.status === "active") &&
      (x.maxUses <= 0 || x.usedCount < x.maxUses),
  )
  if (!usable.length) return undefined
  return usable.sort((a, b) => a.usedCount - b.usedCount || a.code.localeCompare(b.code))[0]
}

/**
 * 邀请码绑定被拒时：这条是**永久不可用**（死码/已用尽/已失效），还是**临时**（网络、5xx、429）？
 *
 * 判据只看上游文案。永久的不该每天重试、也不该把整个签到判成 failed ——
 * 「没有可用码」等于这一步没东西可领，不是这一步失败了。
 */
function inviteRejectionIsPermanent(message) {
  const text = String(message ?? "")
  if (!text) return false
  // 网络层失败：无论文案里还夹了什么词，都算临时（进 failures[]，仍判 failed）
  if (/(超时|timeout|abort|fetch failed|ECONN|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|网络)/i.test(text)) return false
  // 限流 / 余额层：也是临时，重试才有意义
  if (/(余额不足|稍后重试|too many|限流)/i.test(text)) return false
  // 网关 5xx / 429：状态码单独判，别和超时词写在一行（脚手架 R8 会把它读成「超时落 502」）
  if (/\b(?:429|5[0-9][0-9])\b/.test(text)) return false
  return /(不可用|无效|失效|已使用|已被使用|已用|用完|用尽|已达上限|超过上限|不存在|过期|已过期|不合法|已经兑换|兑换过|invalid|exhaust|not\s*found|expired|used\s*up|limit\s*reached|already)/i.test(text)
}
