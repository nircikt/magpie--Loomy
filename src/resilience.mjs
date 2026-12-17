// Loomy · 上游失败的分层处理（429 不只是「限流」）
//
// ════════════════════════════════════════════════════════════════════
// 这个文件解决的那个 429
// ════════════════════════════════════════════════════════════════════
//
// 现场（本机 magpie 的 limit-notices.json，2026-11-29 08:22:10）：
//
//   "loomy@177****6242": { "why": "rate", "status": 429,
//                          "error": "讯飞 Loomy: 模型服务当前繁忙，请稍候" }
//
// 这条 429 说的是**某个模型的后端实例忙**，不是「这个账号被限流」。
// 但插件以前原样透传，magpie 只能按 429 的通用语义处理：
// 记 rest（`why: "rate"`）、把账号从路由里摘出来、界面上一片「429 限流」。
// 结果是：一个模型抖一下，整张卡全部模型都变红，等上游恢复也不会自动好。
//
// 所以这里把上游的失败分成三类，分别交给不同的处理：
//
//   busy   —— 上游/模型这边忙（「模型服务当前繁忙」「no_provider_error」
//             「网关超时」…）。这是**上游的临时状态**：先**当场退避重试**，
//             几次都不行就回 **503 `upstream_unavailable`**（宿主退避 + 换号，
//             不把这个号记成限流）。
//   money  —— 积分/余额没了（「积分余额不足」…）。这是**账号级、今天之内不可恢复**：
//             回 **429 `rate_limited`** 并带 `Retry-After`（到下一个业务日重置），
//             让宿主按「冷却」处理、换号，而不是让 agent 以为 prompt 有问题。
//   rate   —— 认不出文案的 429。**原样透传**（那是真的限流，宿主自己会退避）。
//
// ⚠ 为什么 busy 不落 502：`ERROR-CODES.md` §2 —— 502 是「上游给了明确的错误体」，
//   宿主读到它不换号；而忙是「重试有意义」的事，必须落 5xx 的可重试档（503）。
// ⚠ 为什么 busy 不落 429：429 在宿主侧等于「账号冷却」，会把一个健康的号记成限流。
//   这正是本次要修的那个现象。
//
// ════════════════════════════════════════════════════════════════════
// 退避参数（可用环境变量覆盖，改默认值前先想清楚代价）
// ════════════════════════════════════════════════════════════════════
//
//   LOOMY_BUSY_ATTEMPTS   总尝试次数（含首发），默认 3，夹在 1..5
//   LOOMY_BUSY_BUDGET_MS  退避总预算，默认 6000ms；超预算就不再等（宁可让宿主换号）
//   LOOMY_BUSY_MAX_WAIT_MS 单次最长等待，默认 8000ms；上游 `retry-after` 更长时不硬等
//
// 这三个都有上限：一次用户请求不能因为「上游忙」被插件拖成几分钟。

const num = (value, fallback) => {
  if (typeof value === "number") return Number.isFinite(value) ? value : fallback
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value)
    return Number.isFinite(n) ? n : fallback
  }
  return fallback
}

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n))

/** 总尝试次数（含首发）。`1` = 不重试。 */
export const BUSY_ATTEMPTS = clamp(Math.round(num(process.env.LOOMY_BUSY_ATTEMPTS, 3)), 1, 5)

/** 退避总预算：耗完就交回宿主（换号比让用户干等更划算）。 */
export const BUSY_BUDGET_MS = clamp(num(process.env.LOOMY_BUSY_BUDGET_MS, 6000), 0, 30_000)

/** 单次最长等待；上游让等更久时直接交回宿主，不在插件里挂住。 */
export const BUSY_MAX_WAIT_MS = clamp(num(process.env.LOOMY_BUSY_MAX_WAIT_MS, 8000), 0, 30_000)

/**
 * 退避表（毫秒）。默认 700 / 1600 / 3200 —— 三次加起来 ~5.5 秒，
 * 覆盖一次上游实例抖动；再长就该让宿主换号，而不是让用户盯着转圈。
 * `LOOMY_BUSY_DELAYS=5,5,5` 可整组覆盖（测试用，线上别调）。
 */
const BUSY_DELAYS = String(process.env.LOOMY_BUSY_DELAYS ?? "")
  .split(",")
  .map((part) => part.trim())
  .filter((part) => part !== "") // unset env -> [""] must NOT become [0] (kills backoff)
  .map((part) => Number(part))
  .filter((n) => Number.isFinite(n) && n >= 0)

/** 上游「忙」的文案 —— 逐条来自实测错误体，不猜英文之外的形态。 */
const BUSY_RE =
  /模型服务当前繁忙|服务当前繁忙|系统繁忙|网络繁忙|当前繁忙|服务繁忙|繁忙|稍后再试|稍后重试|请稍候|请稍后|暂时不可用|服务暂时不可用|网关超时|no_provider_error|upstream_busy|service\s+(?:is\s+)?busy|temporarily\s+unavailable|gateway\s+time-?out/i

/**
 * 「账户没额度」的文案 —— 必须**窄**（与 `pure.looksLikeInsufficientPoints` 同一判据，
 * 额外认云端偶发的英文形态）。泛词（quota / balance / 不足）会误伤用户正文。
 */
const MONEY_RE =
  /积分余额不足|积分不足|余额不足|请获取积分|积分已耗尽|积分耗尽|额度已用完|欠费|insufficient[_\s]?(?:points?|credits?|balance|quota|funds?)|out\s+of\s+(?:credits?|points?|quota)/i

export function isBusyText(text) {
  return BUSY_RE.test(String(text ?? ""))
}

export function isMoneyText(text) {
  return MONEY_RE.test(String(text ?? ""))
}

/**
 * 机器标记（不是用户会在对话里写出的散文）：即使错误体带了 message 字段、
 * 标记落在 `error.type` / `error.code` 等结构字段上，也要认。对整份 body 匹配。
 */
const MACHINE_BUSY_RE = /no_provider_error|upstream_busy/i
const MACHINE_MONEY_RE =
  /insufficient[_\s]?(?:points?|credits?|balance|quota|funds?)|out\s+of\s+(?:credits?|points?|quota)/i

/**
 * 「上游自己说的那句话」—— 与 `chat.mjs` 的 `messagePattern`/`upstreamSaid` 同一哲学：
 * 错误体可能把请求内容**回声**进别的字段（本机实测发生过，too-long/图片判定都已
 * 锚定防御）。分类若对整个 body 裸匹配，用户正文里的「余额不足」「繁忙」会把一个
 * 健康号误判成 money（冷却一整天）或 busy（白重试 3 次）。
 *
 * JSON 信封且有字符串消息字段（error.message / desc / message / msg）→ 只取这些；
 * 非 JSON（openresty HTML 等）、或 JSON 但没有任何消息字段（如只有 error.type）→
 * 整份原文（机器标记与 HTML 文案仍要命中）。
 */
function vendorTextOf(text) {
  const t = String(text ?? "")
  try {
    const payload = JSON.parse(t)
    if (payload && typeof payload === "object") {
      const parts = [payload?.error?.message, payload?.desc, payload?.message, payload?.msg]
        .filter((x) => typeof x === "string" && x.trim())
      if (parts.length) return parts.join("\n")
    }
  } catch { /* 非 JSON：整份原文 */ }
  return t
}

/**
 * 这是不是「连接层失败」（DNS 解析 / 拒绝连接 / 连接被重置）。
 *
 * 判据：失败**极快**（毫秒级）且**几秒后可能自愈** —— 本机实测 magpie 宿主
 * 进程内对 loomyad.xunfei.cn 的 DNS 会间歇性 ENOTFOUND（KNOWN_ISSUES 陷阱
 * #25/#7 的机制），而裸 Bun / PowerShell 同一时刻完全正常。对这种失败
 * 有界重试一次几乎无代价；对**超时**则相反（已经等过一轮，重试等于翻倍耗时）。
 *
 * fetch 的真实 code 在 `cause` 链里（Bun/undici 的 Error 本体不带 code）。
 */
export function isConnectionLayerFailure(error) {
  if (error?.name === "TimeoutError" || error?.name === "AbortError" || error?.code === "ABORT_ERR") {
    return false
  }
  const code = String(error?.cause?.code ?? error?.code ?? "")
  return (
    code === "ENOTFOUND" ||
    code === "ECONNREFUSED" ||
    code === "ECONNRESET" ||
    code === "ECONNABORTED" ||
    code === "ETIMEDOUT" ||
    code === "EPIPE" ||
    code === "UND_ERR_CONNECT" ||
    code === "UND_ERR_SOCKET"
  )
}

/**
 * 连接层失败里，**确定发生在请求发出之前**的那几个码。
 *
 * 写端点（POST chat）只允许对这几个码重试：DNS 解析失败 / 拒绝连接 / 连接建立失败
 * 都发生在字节出门之前，重发不会造成「上游已处理过一次」的双倍计费。
 * 而 ECONNRESET / EPIPE / ETIMEDOUT / ECONNABORTED / UND_ERR_SOCKET 可能在请求
 * 已被上游收到并处理后才发生 —— 写端点对这些码**不重试**（skill §P3.5 / A8）。
 * 只读 GET 仍可用更宽的 isConnectionLayerFailure（无计费副作用）。
 */
export function isPreConnectionFailure(error) {
  if (error?.name === "TimeoutError" || error?.name === "AbortError" || error?.code === "ABORT_ERR") {
    return false
  }
  const code = String(error?.cause?.code ?? error?.code ?? "")
  return code === "ENOTFOUND" || code === "ECONNREFUSED" || code === "UND_ERR_CONNECT"
}

/**
 * 把「状态码 + 文案」归成一个词：`money` / `busy` / `rate` / `none`。
 *
 * 优先级：钱 > 忙 > 裸 429。钱和忙的文案不会互相包含，但顺序也固定下来，
 * 免得以后加词时两边都命中。
 */
export function classifyUpstream(status, text) {
  const t = String(text ?? "")
  const vendor = vendorTextOf(t)
  if (isMoneyText(vendor) || MACHINE_MONEY_RE.test(t)) return "money"
  if (isBusyText(vendor) || MACHINE_BUSY_RE.test(t)) return "busy"
  if (Number(status) === 429 || Number(status) === 529) return "rate"
  return "none"
}

/**
 * 这个响应值得**插件自己**当场重试吗。
 *
 * 只有「忙」值得：那是上游实例的临时状态，几秒钟后另一次投递大概率就通了，
 * 而宿主对 429（账号冷却）和 5xx（换号）的处理**都不对路**。
 *
 * ⚠ 普通 5xx **不重试**：宿主自己会退避 + 换号，插件再重试一次就是把撞击
 *   放大成「插件 3 次 × 宿主 N 次」（同一个坑在 marvis 上实测过：一次用户
 *   请求变成 14 次真实撞击）。钱不够时重试也毫无意义。
 */
export function shouldRetry(status, kind) {
  // ⚠ 只有「忙」且**请求确定未被上游处理**的状态才值得插件自己重发：
  //   · 429（账号/实例冷却，请求被拒未处理）
  //   · 503（no_provider_error / 服务暂时不可用，零实例=未处理）
  //   500/502/504/524/529 即便带「忙」文案也**不重试**：网关超时/内部错误时
  //   后端可能已经生成并计费，重发 = 第二次生成（双倍计费，skill A8）。
  //   这些一律原样交宿主，由它退避/换号。
  if (kind !== "busy") return false
  const s = Number(status)
  return s === 429 || s === 503
}

/** 第 `attempt` 次（从 0 起）退避多久：默认 700 / 1600 / 3200，加 0~250ms 抖动。 */
export function busyDelayMs(attempt, { jitter = Math.random() } = {}) {
  const table = BUSY_DELAYS.length ? BUSY_DELAYS : [700, 1600, 3200]
  const base = table[attempt] ?? table[table.length - 1] ?? 3200
  return base + Math.round(250 * clamp(jitter, 0, 1))
}

/**
 * 上游 `retry-after` 换算成毫秒：支持秒数与 HTTP-date。
 * 读不到或解析不出时返回 `undefined`（调用方用自己的退避表）。
 */
export function retryAfterMs(response, now = Date.now()) {
  const header = response?.headers?.get?.("retry-after")
  if (header == null) return undefined
  const raw = String(header).trim()
  if (!raw) return undefined
  if (/^\d+$/.test(raw)) {
    const seconds = Number(raw)
    return seconds > 0 ? seconds * 1000 : undefined
  }
  const at = Date.parse(raw)
  if (!Number.isFinite(at)) return undefined
  // A past / zero date (e.g. a malformed "-5" parsed as a past year) must fall back to the
  // backoff table, not return 0 and trigger an immediate retry.
  const ms = at - now
  return ms > 0 ? ms : undefined
}

/** 到下一个「东八区 00:05」还有多少秒 —— 额度耗尽时用它当 `Retry-After`。 */
export function secondsUntilReset(now = Date.now(), offsetMs = 8 * 3600_000) {
  const local = new Date(now + offsetMs)
  const todayMidnight = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - offsetMs
  const todayReset = todayMidnight + 5 * 60_000
  // 北京 00:00–00:05 窗口：今天的重置尚未发生，下一个重置就是今天 00:05，不是明天。
  const target = now < todayReset ? todayReset : todayMidnight + 86_400_000 + 5 * 60_000
  return Math.max(60, Math.round((target - now) / 1000))
}
