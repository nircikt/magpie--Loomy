// Loomy · 请求接管（loader 的 fetch）
//
// 只做五件事，其余原样转发（上游本来就是 OpenAI 协议，不做协议转换）：
//
//   ① 换成 Loomy 的 token 双头（AI SDK 发的 Bearer 是占位值，必须覆盖）
//   ② 已知不吃 `image_url` 的模型（见 `prefersTagFormat`）：发送前就把
//      `image_url` data URI 改写成 `<image_base64>` 标记
//   ②' 图片格式兜底：模型名没命中判据、却仍因图片格式整条 400 时，
//      把同一个 body 改写成标记形态**本地重发一次**（见 `IMAGE_FORMAT_SAID` / `taggedBody`）
//   ③ HTTP 200 + 信封 `{code:"100002"}` 的失效响应 → 打上
//      `X-Magpie-Sign-In: expired`（magpie 据此标记账号）
//   ④ 本地额度闸：**已知**两池皆空时直接回 429，不白撞上游
//   ④' 上游失败分层（见 `src/resilience.mjs`）：
//      · 「模型服务当前繁忙」这类**忙** → 当场退避重试，仍忙回 503（宿主退避/换号，
//        不把这个号记成限流）；不再把忙的 429 原样透传成「429 限流」
//      · 「积分余额不足」这类**没钱** → 429 + `Retry-After`（到下一个业务日）
//      · 认不出的 429 → 原样透传（真限流，交给宿主）
//   ⑤ 「内容太长了」的 400/413/422 → 把文案换成 magpie `tooLongRe` 认得的中文写法，
//      否则整轮会话会以 400 失败（详见 `rewriteTooLongRefusal` 的注释）
//
// ⚠ SSE 一律原样透传：解析 clone 会把整条流缓冲住，用户看到的是「一直不出字」。
//   所以只有 `content-type: application/json` 才 clone 来判业务码。
//
// ⚠ 本地闸只拦「确定没额度」的号，且只在缓存里有读数时拦。判错的代价不对称：
//   漏拦 = 上游回一次错误（有明确文案）；错拦 = 一个好好的号发不出请求。

import { _pure } from "./pure.mjs"
import { assertUpstream, redact } from "./hardening.mjs"
import { CHAT_TIMEOUT_MS, CLIENT_UA, ERROR_CODES, configuredProxy } from "./constants.mjs"
import { stripOfficialSoulPrompt } from "./prompt.mjs"
import { slimChatBody } from "./body-slim.mjs"
import { chatTracingHeaders } from "./tracing.mjs"
import { exhausted } from "./usage.mjs"
import {
  BUSY_ATTEMPTS,
  BUSY_BUDGET_MS,
  BUSY_MAX_WAIT_MS,
  busyDelayMs,
  classifyUpstream,
  isConnectionLayerFailure,
  isPreConnectionFailure,
  retryAfterMs,
  secondsUntilReset,
  shouldRetry,
} from "./resilience.mjs"

const { businessCode, isAuthErrorCode, prefersTagFormat, rewriteImagesToTags } = _pure

export async function chatFetch({ input, init, credential, session, usageValue, dedupe = false, fetcher = fetch }) {
  const isRequest = input instanceof Request
  // ⚠ 绝不 `new Request(input, init)`：那会把 input.body 标记为已用（disturbed）。
  //   宿主/SDK 对 group 请求换号重试时复用同一个 Request 对象，第二次构造就抛
  //   "Body object should not be disturbed or locked" → 502 handed_on，用户看到
  //   「切到 Loomy 却没接住上下文」（2026-12-11 实测 group/45 两条 502）。
  //   改为直接读 input 的属性；body 优先 init.body（SDK 每次重试都带新鲜 body），
  //   缺席才 clone 读副本 —— 原 Request 保持可用，重试不再炸。
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : (isRequest ? input.url : "")

  let bodyText = ""
  const rawBody = init?.body != null ? init.body : (isRequest && !input.bodyUsed ? input.clone().body : null)
  if (rawBody != null) {
    bodyText = typeof rawBody === "string" ? rawBody : await new Response(rawBody).text()
  }

  // ④ 已知耗尽：不发给上游，直接回一个明确的 429。
  //    `code` 只能取 ERROR-CODES.md §3 词表（R2）：耗尽在宿主眼里就是「限流 / 冷却」，
  //    取 `rate_limited`（429 · 可退避 · 换号有救）。自造 `insufficient_points` 属于
  //    词表外的码 —— 宿主不认识就既不退避也不换号，CI 也会直接判失败。
  if (usageValue && exhausted(usageValue)) {
    return jsonResponse(
      429,
      {
        error: {
          // 429 文案必须同时命中 magpie 网关的 creditWords（余额/充值/credit）与
          // brokeWords（余额不足/欠费/耗尽）：retry-after 头对网关分类无效，
          // 它只看 body 文案决定 failRate 与 again。漏了命中词会把这个已知没额度的号
          // 指数退避重试 30–50s（skill A3 / N5）。
          message: usageValue._team
            ? "Loomy 团队积分余额不足、今日团队额度已耗尽，请充值或更换账号后重试"
            : "Loomy 积分余额不足（今日额度与永久积分均已耗尽），请充值、签到或更换账号",
          type: "rate_limit_error",
          code: ERROR_CODES.rateLimited,
          status: 429,
        },
      },
      // 额度是**按业务日**回来的，不是几十秒后。给宿主一个到重置点的 `Retry-After`，
      // 它才不会每分钟把这个已知没额度的号重新派活（那会变成一串假的「429 限流」）。
      { "retry-after": String(secondsUntilReset()), "x-loomy-gate": "exhausted" },
    )
  }

  let model = ""
  let wantsStream = false
  let parsedBody = null
  try {
    parsedBody = JSON.parse(bodyText)
    model = parsedBody?.model ?? ""
    // ⚠ truthy 判定：SDK 的流式开关不总是布尔 true，AI SDK / curl / 一些网关
    //   会送 `stream:"true"` 或 `stream:1`。旧写法 `=== true` 会把这些请求当非流式，
    //   上游回的 JSON 完成体就不会被折成 SSE —— 客户端报 "did not stream"。
    wantsStream = parsedBody?.stream === true || parsedBody?.stream === 1 || parsedBody?.stream === "true"
    // 流式必须显式声明 include_usage，否则 token 数不回，账单/额度对不上。
    // 只在流式时加，且不动用户已经显式给过的值。
    if (wantsStream && parsedBody && typeof parsedBody === "object" && !Array.isArray(parsedBody)) {
      if (parsedBody.stream_options === undefined || parsedBody.stream_options === null ||
          typeof parsedBody.stream_options !== "object") {
        parsedBody.stream_options = { include_usage: true }
        bodyText = JSON.stringify(parsedBody)
      } else if (parsedBody.stream_options.include_usage === undefined) {
        parsedBody.stream_options = { ...parsedBody.stream_options, include_usage: true }
        bodyText = JSON.stringify(parsedBody)
      }
    }
  } catch {
    // 非 JSON body：原样透传
  }

  // ①.5 剥掉官方 soul prompt（若有人把客户端那整段抄进了请求）。
  //     ⚠ 快路径：没命中特征串就直接返回，热路径只多一次子串查找。
  if (bodyText) {
    const stripped = stripOfficialSoulPrompt(bodyText)
    if (stripped) bodyText = stripped.body
  }

  // 无损瘦身（默认开）：只折叠逐字节相同的重复消息，删的是纯重复、不丢信息。
  // Loomy 按输入 token 计分，magpie#3654 的「一份历史装两份」在这里是双倍扣分。
  if (dedupe && bodyText) {
    const slimmed = slimChatBody(bodyText)
    if (slimmed !== null) bodyText = slimmed
  }

  // ② 发送前预改写：已知不吃 `image_url` 的模型直接按标记形态发（省掉一次 400）
  let alreadyTagged = false
  if (model && prefersTagFormat(model) && bodyText) {
    const tagged = taggedBody(bodyText)
    if (tagged !== null) {
      bodyText = tagged
      alreadyTagged = true
    }
  }

  // 重发与首发必须用**完全相同**的 headers / method / signal —— 只换 body。
  const method = init?.method ?? (isRequest ? input.method : "POST")
  const callerSignal = init?.signal ?? (isRequest ? input.signal : null)
  const target = url
  assertUpstream(target) // 出站白名单：token 双头绝不能因为 URL 注入送到第三方（先于计时器，抛错不留定时器）

  // ⚠ 自带总超时，**不依赖宿主 signal 是否存在**（skill C3/C5）：
  //   旧实现 `callerSignal ?? AbortSignal.timeout(...)` 在宿主给了 signal 时
  //   300s 兜底永不创建；且宿主注入的 fetch 可能吞 AbortSignal，光靠 signal
  //   无法落定。这里用一个本地 controller 合并「调用方取消 + 插件总超时」，
  //   并对 fetch 再套一层 Promise.race —— 即便 fetch 吞 signal，到点也拒绝。
  const ctl = new AbortController()
  const isWrite = method !== "GET" && method !== "HEAD"
  const timeoutError = () => Object.assign(new Error("Loomy 请求超时"), { name: "TimeoutError" })
  if (callerSignal?.aborted) {
    throw callerSignal.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" })
  }
  const onCallerAbort = () => ctl.abort(callerSignal?.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" }))
  callerSignal?.addEventListener?.("abort", onCallerAbort, { once: true })
  const deadlineTimer = setTimeout(() => ctl.abort(timeoutError()), CHAT_TIMEOUT_MS)
  deadlineTimer.unref?.() // 即便某条早退路径漏清，也不让进程干等 300s
  const signal = ctl.signal
  /** fetch 吞 signal 时的兜底：signal 一 abort 立刻拒绝（不等 fetch 自己落定）。 */
  const raceAbort = (promise) => new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? timeoutError())
    if (signal.aborted) { onAbort(); return }
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (v) => { signal.removeEventListener("abort", onAbort); resolve(v) },
      (e) => { signal.removeEventListener("abort", onAbort); reject(e) },
    )
  })
  const cleanupDeadline = () => {
    clearTimeout(deadlineTimer)
    callerSignal?.removeEventListener?.("abort", onCallerAbort)
  }

  // headers：Request 自带头打底，init.headers 覆盖（与原 `new Request(input, init)` 的合并等价，
  // 但不构造新 Request、不动 input.body）。
  const baseHeaders = new Headers(isRequest ? input.headers : init?.headers)
  if (isRequest && init?.headers) {
    for (const [k, v] of new Headers(init.headers)) baseHeaders.set(k, v)
  }
  // `user-agent` 必须进跳过名单：magpie 递给插件的是它自己的 `magpie/<version>`，
  // 原样转发就是这个插件在替「第三方客户端」投标（上游网关按 `<product>/<version>` 认人，
  // 命中即 403 TM.00000001）。下面统一换成官方 Loomy 客户端的 UA。
  //
  // `x-loomy-session` 是本插件**自己**在 `chat.headers` 钩子里加的会话关联头，
  // 官方客户端没有这个头 —— 不上游，只借它推 `ChatId`（同一会话同一个值）。
  const magpieSession = baseHeaders.get("x-loomy-session") ?? ""
  for (const key of [
    "authorization",
    "x-api-key",
    "token",
    "content-length",
    "host",
    "user-agent",
    "x-loomy-session",
  ]) {
    baseHeaders.delete(key)
  }
  baseHeaders.set("token", session)
  baseHeaders.set("Authorization", `Bearer ${session}`)
  baseHeaders.set("user-agent", CLIENT_UA)
  if (bodyText) baseHeaders.set("Content-Type", "application/json")

  // 官方客户端 0.9.39 的追踪头（逆向见 `src/tracing.mjs` 顶部）：
  // traceparent **必带**，缺了上游会挂住直到超时；ChatId/MsgId/TurnId/InvokeOrigin/
  // X-Loomy-Request-Purpose/loomy-version 同属一条请求的协议面。
  // 只给 `/chat/completions` 加 —— 生图/embedding 不是这套契约。
  // 先剥 query/hash 再判路径：`/chat/completions?beta=true` 也必须补追踪头，
  // 否则那个「缺 traceparent 会挂死」的上游行为会落到带查询串的调用上。
  const isChatPath = /\/chat\/completions\/?$/.test(target.split(/[?#]/)[0])

  /**
   * 每次尝试都重新造一份 headers。
   *
   * `traceparent` / `MsgId` 是**一条消息**的协议面，所以这里分两档：
   *   · 忙重试 = 同一条消息的另一次投递 ⇒ 换新的（`renew`）
   *   · 图片形态重发 = **同一条消息**换个格式再投 ⇒ 复用同一份（不换 MsgId）
   * 其余头（token 双头、UA、Content-Type）每次完全一样。
   */
  let cachedHeaders = null
  const headersFor = (renew) => {
    if (!renew && cachedHeaders) return new Headers(cachedHeaders)
    const headers = new Headers(baseHeaders)
    if (isChatPath) {
      for (const [key, value] of Object.entries(chatTracingHeaders({ sessionId: magpieSession }))) {
        headers.set(key, value)
      }
    }
    cachedHeaders = headers
    return new Headers(headers)
  }

  const sendOnce = (body, { renewTracing = false, proxy = undefined } = {}) =>
    raceAbort(fetcher(target, {
      ...(init ?? {}),
      method,
      headers: headersFor(renewTracing),
      body: body || undefined,
      // ⚠ 三态：`undefined` = 不表态（宿主自己决定出站代理）；
      //   `""` = **显式直连**（宿主自己的写法）；其它值 = 用户指定的代理。
      //   旧写法 `proxy ? { proxy } : {}` 把 `""` 当成「没给」，于是「直连」永远发不出去 ——
      //   正好毁掉连接层重试想逃开死代理的那次投递。
      ...(proxy === undefined ? {} : { proxy }),
      redirect: "error", // 不吃 30x 带凭据跳转（docs/security.md §2）
      signal,
    }))

  try {
    // ── 发送 + 上游失败分层（详见 `src/resilience.mjs` 顶部）──────────────────
    //
    // ⚠ 只读 400 / 429 / 5xx 的响应体（都很小）。2xx 一律不碰 —— 那是 SSE 干流。
    let response
    let busyRetries = 0
    let spentBackoffMs = 0
    let connRetries = 0
    let attempt = 0
    const proxyRetry = configuredProxy()
    while (true) {
      try {
        // 忙重试与连接层重试都要换一份新的 traceparent（另一条投递）；
        // 图片形态重发（②'）才复用同一条消息的追踪头。
        //
        // ⚠ 连接层重试**必须显式给出 proxy 字段**，不能留 undefined 继承宿主的：
        //   首发不带 `proxy` 时，宿主会用它自己的出站代理（Bun 全局 / MAGPIE_*_PROXY）。
        //   那个代理一旦挂了，重试若仍是 undefined 就**再走同一个死代理**，重试白做。
        //   实测（2026-12-12 00:23–00:28）114 条失败全是
        //   `proxyconnect tcp: dial tcp 127.0.0.1:7897: connection refused`
        //   —— 首发失败、重试仍失败，整轮落到 502。
        //   Loomy 是境内域名，直连既合法也更快；用户显式配了 LOOMY_PROXY 才用它。
        //   `proxy: ""` 是宿主自己表示「显式直连」的写法（本仓 constants.mjs 有记录）。
        response = await sendOnce(bodyText, {
          renewTracing: attempt > 0 || connRetries > 0,
          proxy: connRetries > 0 ? (proxyRetry || "") : undefined,
        })
      } catch (error) {
        // 只有**调用方**主动取消才往外抛；本插件自己的超时按上游失败处理
        if (callerSignal?.aborted) throw error
        // ④' 连接层失败有界重试一次。⚠ 写端点（POST）只对**请求发出前**的码
        //   （ENOTFOUND/ECONNREFUSED/UND_ERR_CONNECT）重试：ECONNRESET/EPIPE 等
        //   可能在上游已收到并处理后才发生，重发 = 双倍计费（skill §P3.5/A8）。
        //   只读 GET 仍可用更宽的连接层判据（无计费副作用）。
        const connOk = isWrite ? isPreConnectionFailure(error) : isConnectionLayerFailure(error)
        if (connRetries < 1 && connOk) {
          connRetries += 1
          await sleep(150, callerSignal)
          continue
        }
        return networkFailure(error)
      }

      if (!INSPECT_STATUS.has(response.status)) break

      const text = await peekErrorText(response)
      const kind = classifyUpstream(response.status, text)

      // 「积分余额不足」：账号级、今天之内不会自己好 ⇒ 429 + 到重置点的 Retry-After
      if (kind === "money") return vendorOutOfPoints(text, response.status)

      // 认不出的 429 是真限流：原样透传，让宿主按它自己的退避表处理
      if (!shouldRetry(response.status, kind)) break

      // 忙（429/503）：当场退避重试。次数或预算用尽就交回宿主（别把用户拖在这里）
      const nextWait = retryAfterMs(response) ?? busyDelayMs(attempt)
      const outOfAttempts = attempt + 1 >= BUSY_ATTEMPTS
      const outOfBudget = nextWait > BUSY_MAX_WAIT_MS || spentBackoffMs + nextWait > BUSY_BUDGET_MS
      if (outOfAttempts || outOfBudget) {
        return await busyGiveUp(text, response, busyRetries + 1)
      }
      spentBackoffMs += nextWait
      busyRetries += 1
      await sleep(nextWait, callerSignal)
      attempt += 1
    }

    // 重试过才拿到的好响应：留个排障头（改 body 时不能，2xx 只加头）
    if (busyRetries > 0 && response.ok) response = withBusyRetryHeader(response, busyRetries)

    // ②' 图片格式兜底（实测 2026-11-08）：网关的后端路由会漂移 —— 同一个 model 名
    //    不一定落同一个后端，而讯飞自研后端（iflytek-spark-loomy / alibaba-dashscope）
    //    对 `image_url` 一律整条 400。模型名没命中判据时，这里按**文案**认。
    //
    //    只在「400 + 命中文案 + 本次 body 里确实有 data URI 图片 + 尚未改写过」时重发，
    //    且**只重发一次**：重发还失败就把第二次的 Response 原样交回去（不再加工）。
    if (!alreadyTagged && (await isImageFormatRefusal(response))) {
      const retryBody = taggedBody(bodyText)
      if (retryBody !== null) {
        try {
          const retried = await sendOnce(retryBody)
          response = withImageRetryHeader(retried)
        } catch (error) {
          if (callerSignal?.aborted) throw error
          // 重发没拿到响应：把第一次的 400 交回去 —— 它才是上游的真实回答
        }
      }
    }

    // ③ 只有 JSON 响应才解析业务码；SSE 原样透传
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase()
    if (contentType.includes("application/json")) {
      const payload = await response.clone().json().catch(() => null)
      // 只对 **200** 做信封归一：非 200（429/5xx/400）的错误体是预期的，
      // 保留原状态码透传（上面循环已分类忙/没钱），不能把 429 误改写成 502。
      if (payload !== null && response.status === 200) {
        const code = businessCode(payload)
        if (isAuthErrorCode(code)) {
          // 上游鉴权失效回的是 **200** + `{"code":"100002"}`（2026-12-10 实测，不是 401）。
          // 原样交回 200 会把错误信封当成模型回答喂给 agent（A1 头号灾难），
          // 必须换成 401 —— 宿主据此标记账号并要求重新登录，与 api.mjs 的 signInExpired 一致。
          const headers = new Headers(response.headers)
          headers.set("X-Magpie-Sign-In", "expired") // 双保险：宿主也读这个头
          headers.delete("content-length")
          headers.delete("content-encoding")
          const safeText = redact(await response.clone().text().catch(() => ""))
          return new Response(safeText, { status: 401, statusText: "Unauthorized", headers })
        }
        // ③' 200 + 非鉴权业务错误信封 / OpenAI 风格 error 对象：不能当正文吞（A1/O12）。
        const errField = payload?.error
        const errIsObject = errField != null && typeof errField === "object" && !Array.isArray(errField) && Object.keys(errField).length > 0
        const hasError = (code && code !== "000000") ||
          errIsObject || (typeof errField === "string" && errField.trim())
        if (hasError) {
          const text = await response.clone().text().catch(() => "")
          const kind = classifyUpstream(200, text)
          if (kind === "money") return vendorOutOfPoints(text, 200)
          // 200 信封里的「忙」要翻成 503（不是把 200 原样交回）：busyGiveUp 对
          // 非 429/529 会原样透传状态码，故这里喂它一个 429 视图，走它的 503 分支。
          if (kind === "busy") return busyGiveUp(text, { status: 429, headers: response.headers, statusText: "Too Many Requests" }, 0)
          // 认不出的业务错误：502（上游给了明确错误体），脱敏后交回
          const headers = new Headers(response.headers)
          headers.delete("content-length")
          headers.delete("content-encoding")
          headers.set("x-magpie-sign-in", "kept")
          return new Response(redact(text), { status: 502, statusText: "Bad Gateway", headers })
        }
        // ③'' 非流式 200 空 choices / 空正文假成功守卫（N6/A9）。reasoning-only 不算空。
        if (Array.isArray(payload.choices)) {
          if (payload.choices.length === 0) return emptyContentResponse()
          const allEmpty = payload.choices.every((c) => {
            const m = c?.message ?? c?.delta ?? {}
            const hasContent = typeof m.content === "string" && m.content.trim() !== ""
            const hasTools = Array.isArray(m.tool_calls) && m.tool_calls.length > 0
            const hasReasoning = typeof m.reasoning_content === "string" && m.reasoning_content.trim() !== ""
            return !hasContent && !hasTools && !hasReasoning
          })
          if (allEmpty) return emptyContentResponse()
          // ③''' stream:true 却收到合法非流式完成体 → 折成 SSE（C1③），否则 AI SDK 等流报 did not stream。
          if (wantsStream) return foldCompletionToSse(payload)
        }
      }
    }

    // ⑤ 上游用 400 说「内容太长了」，但**它并不总是真的超长**（实测 2026-10-30）：
    //    同一天里 838,400 token 的请求成功，373,924 token 的却被这样拒绝；
    //    同一时段还有 `429 模型服务当前繁忙` —— 这条 400 更像过载时的通用文案。
    //
    //    所以按**请求体大小**分流，而不是一律当长度问题：
    //      · 请求体远小于模型声明上限 ⇒ 不是长度问题 ⇒ 502（magpie 换号重试，几秒钟）
    //      · 请求体确实很大        ⇒ 真是长度问题 ⇒ 改写成 `tooLongRe` 认得的中文写法
    //        （magpie 据此让 agent 压缩上下文，而不是整轮失败）
    const tooLong = await rewriteTooLongRefusal(response, bodyText.length)
    if (tooLong) return tooLong

    // 上游错误体原样透传前统一脱敏：docs/security.md §1 承诺 session/手机号
    // 不出现在错误信息里；上游一旦把请求头回声进 message 就必须抹掉。
    const safeResponse = await redactErrorResponse(response)
    // 流式空闲看门狗：只包装流、不缓冲（首字节后无真实 data: 会挂死，
    // 300s 总超时太久）。包装后仍是实时透传。
    return withIdleWatchdog(safeResponse, callerSignal)
  } finally {
    cleanupDeadline()
  }
}

/** 非流式 200 空回答：502 upstream_error（让宿主换号/重试，而不是把空当成功）。 */
function emptyContentResponse() {
  return jsonResponse(502, {
    error: {
      message: "Loomy 上游返回了空回答（无正文、无工具调用）",
      type: "upstream_error",
      code: "upstream_error",
      status: 502,
    },
  })
}

/** 把合法非流式完成体折成 SSE chunk 序列（delta 形态、tool_calls 带 index、补 usage 帧、[DONE]）。 */
function foldCompletionToSse(payload) {
  const encoder = new TextEncoder()
  const choices = Array.isArray(payload.choices) ? payload.choices : []
  const frames = []
  for (const choice of choices) {
    const msg = choice?.message ?? {}
    const delta = { role: "assistant" }
    if (typeof msg.content === "string" && msg.content) delta.content = msg.content
    if (typeof msg.reasoning_content === "string" && msg.reasoning_content) delta.reasoning_content = msg.reasoning_content
    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
      delta.tool_calls = msg.tool_calls.map((t, i) => ({ ...t, index: t.index ?? i }))
    }
    frames.push({
      id: payload.id, object: "chat.completion.chunk", created: payload.created ?? Math.floor(Date.now() / 1000),
      model: payload.model, choices: [{ index: choice.index ?? 0, delta, finish_reason: choice.finish_reason ?? null }],
    })
  }
  if (payload.usage) {
    frames.push({
      id: payload.id, object: "chat.completion.chunk", created: payload.created ?? Math.floor(Date.now() / 1000),
      model: payload.model, choices: [], usage: payload.usage,
    })
  }
  const body = frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("") + "data: [DONE]\n\n"
  return new Response(encoder.encode(body), {
    status: 200,
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache", "x-loomy-folded": "1" },
  })
}

/** 非 2xx 且是文本/JSON 的错误体：过 redact 再交回；不再动成功响应和 SSE。 */
async function redactErrorResponse(response) {
  if (!response || response.status < 400) return response
  const ct = (response.headers.get("content-type") ?? "").toLowerCase()
  if (!ct.includes("json") && !ct.includes("text")) return response
  try {
    const text = await response.clone().text()
    const safe = redact(text)
    if (safe === text) return response
    const headers = new Headers(response.headers)
    headers.delete("content-length")
    headers.delete("content-encoding") // fetch 已解压，保留会让下游再解一次失败
    return new Response(safe, { status: response.status, statusText: response.statusText, headers })
  } catch {
    return response
  }
}

/** SSE 流空闲阈值：收到第一个真实 data: 之后才开始计时，keepalive 不续期。 */
const SSE_IDLE_TIMEOUT_MS = Math.max(50, Number(process.env.LOOMY_SSE_IDLE_MS) || 60_000)
/**
 * 首帧看门狗：SSE 头已到、但一个 data: 都没吐的挂死场景。
 * 宽限必须盖住**实测合法慢首字**：上游 1017 后端拥塞时首字 12–150s
 * （docs/internals.md §2026-11-20，144 次实测 5~52s，极端 150s），
 * 设小了会把正常请求误判成挂死。240s > 150s 实测最慢，又比 300s 总超时早兜底。
 */
const SSE_FIRST_TIMEOUT_MS = Math.max(
  SSE_IDLE_TIMEOUT_MS,
  Number(process.env.LOOMY_SSE_FIRST_MS) || 240_000,
)
/** SSE 总时长上限（防空闲续期被真实数据无限喂活）；0 = 关闭。默认 600s。 */
const SSE_TOTAL_MS = (() => {
  const raw = process.env.LOOMY_SSE_TOTAL_MS
  if (raw == null || String(raw).trim() === "") return 600_000
  const n = Number(raw)
  return Number.isFinite(n) ? Math.max(0, n) : 600_000
})()

/**
 * 给 SSE 响应套一个空闲看门狗，不改变数据内容（ReadableStream 透传）。
 * 首字节慢由 CHAT_TIMEOUT_MS 管；这里只管「已经开始吐字后突然不出字」。
 *
 * 续期判据用**行首状态机**（兼容 \n / \r\n / 裸 \r）：只有行首恰为 `data:`
 * 且带非空负载才算真实数据帧；`: keepalive` / 空 data / 未知字段 / 行中片段
 * 都不续期（修 carry 切片让 `^data:` 命中行中片段的误续期）。
 * 另加总时长上限与背压（下游不消费时暂停读上游，不整条缓冲）。
 */
function withIdleWatchdog(response, callerSignal = null) {
  const contentType = (response?.headers?.get?.("content-type") ?? "").toLowerCase()
  if (!contentType.includes("text/event-stream") || !response?.body) return response

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const headers = new Headers(response.headers)
  headers.delete("content-length")
  headers.delete("content-encoding") // fetch 已解压，保留会让下游再解一次失败
  let timer = null
  let closed = false
  let sawFirstData = false
  let paused = false
  let resumeResolve = null
  const startAt = Date.now()
  const totalMs = SSE_TOTAL_MS > 0 ? SSE_TOTAL_MS : Infinity
  // 行首状态机（跨 chunk 持久）：前 5 字符判 "data:"，之后才看负载
  let lineHead = ""
  let headSettled = false
  let inDataLine = false
  let dataHasPayload = false
  let detachCaller = () => {}

  const stream = new ReadableStream({
    start(controller) {
      const resume = () => { if (resumeResolve) { const r = resumeResolve; resumeResolve = null; r() } }
      const fire = (limitMs) => {
        if (closed) return
        closed = true
        if (timer) { clearTimeout(timer); timer = null }
        resume()
        try { reader.cancel()?.catch?.(() => {}) } catch { /* 已结束 */ }
        try { controller.error(new Error(`Loomy 流空闲超时（${Math.round(limitMs / 1000)}s 无新 data）`)) } catch { /* 已关闭 */ }
      }
      const arm = () => {
        if (closed) return
        if (timer) clearTimeout(timer)
        const remainingTotal = totalMs - (Date.now() - startAt)
        // 背压暂停期间不读上游，无法判空闲：只用总上限兜底，不误杀
        const limitMs = paused
          ? remainingTotal
          : Math.min(sawFirstData ? SSE_IDLE_TIMEOUT_MS : SSE_FIRST_TIMEOUT_MS, remainingTotal)
        if (limitMs <= 0) { fire(0); return }
        // Total cap disabled (LOOMY_SSE_TOTAL_MS=0) -> remainingTotal=Infinity. While paused
        // there is no idle clock to run; do NOT setTimeout(Infinity) (Node clamps it to 1ms
        // and would kill a slow consumer). Resume comes from pull()/cancel()/reader.closed.
        if (!Number.isFinite(limitMs)) { timer = null; return }
        // setTimeout clamps anything above 2^31-1 to 1ms, so a large-but-finite total cap
        // (e.g. LOOMY_SSE_TOTAL_MS=2999999999 meaning "almost unlimited") would kill the
        // stream instantly. Clamp to the max the timer supports.
        const delayMs = limitMs > 2_147_483_647 ? 2_147_483_647 : limitMs
        timer = setTimeout(() => fire(delayMs), delayMs)
      }
      const renew = () => { sawFirstData = true; arm() }
      // ⑥ 调用方取消要一路传到上游：SSE 已交回后，chatFetch 的 finally 早就清掉了
      //   deadline/监听，若这里不再听 callerSignal，用户按停后上游仍在生成（继续计费）。
      const abortStream = () => {
        if (closed) return
        closed = true
        if (timer) { clearTimeout(timer); timer = null }
        resume()
        try { reader.cancel()?.catch?.(() => {}) } catch { /* 已结束 */ }
        try {
          controller.error(callerSignal?.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" }))
        } catch { /* 已关闭 */ }
      }
      const detach = () => callerSignal?.removeEventListener?.("abort", abortStream)
      detachCaller = detach
      if (callerSignal) {
        if (callerSignal.aborted) { abortStream(); return }
        callerSignal.addEventListener?.("abort", abortStream, { once: true })
      }
      const scan = (text) => {
        for (const ch of text) {
          if (ch === "\n" || ch === "\r") {
            lineHead = ""; headSettled = false; inDataLine = false; dataHasPayload = false
            continue
          }
          if (!headSettled) {
            lineHead += ch
            if (lineHead.length === 5) { inDataLine = lineHead === "data:"; headSettled = true }
            continue
          }
          if (inDataLine && !dataHasPayload && ch.trim() !== "") {
            dataHasPayload = true; renew()
          }
        }
      }
      // 主动排空上游 + 背压：下游队列满就暂停读，pull() 恢复；缓冲最多一个 chunk
      const pump = async () => {
        arm()
        try {
          while (!closed) {
            const { done, value } = await reader.read()
            if (done) break
            scan(decoder.decode(value, { stream: true }))
            controller.enqueue(value)
            if (!closed && controller.desiredSize <= 0) {
              paused = true; arm()
              // Backpressure pause: resume on pull(); also watch reader.closed so a finite
              // source that already closed (e.g. an unconsumed test stub) drains to done and
              // clears the timer instead of parking on the total-cap timer forever.
              await Promise.race([
                new Promise((resolve) => { resumeResolve = resolve }),
                reader.closed.then(() => {}, () => {}),
              ])
              paused = false
              if (resumeResolve) { const r = resumeResolve; resumeResolve = null; r() }
              if (closed) break
              arm()
            }
          }
          if (!closed) controller.close()
        } catch (error) {
          if (!closed) { try { controller.error(error) } catch { /* 已关闭 */ } }
        } finally {
          if (timer) { clearTimeout(timer); timer = null }
          detach()
        }
      }
      pump()
    },
    pull() {
      if (resumeResolve) { const r = resumeResolve; resumeResolve = null; r() }
    },
    cancel(reason) {
      closed = true
      if (timer) { clearTimeout(timer); timer = null }
      detachCaller()
      if (resumeResolve) { const r = resumeResolve; resumeResolve = null; r() }
      try { return reader.cancel(reason)?.catch?.(() => {}) } catch { /* 已结束 */ }
    },
  })
  return new Response(stream, { status: response.status, statusText: response.statusText, headers })
}

/** 上游把图片格式当成整条请求有误的两句文案（2026-11-08 实测，逐字抄自错误体） */
const IMAGE_FORMAT_SAID = /请求有误，请重试；若多次出现请更新应用版本|暂不支持该图片格式/

/**
 * 上游是不是因为图片投递形态整条拒了 —— 只认 **400 + 上面那两句文案**。
 *
 * ⚠ 用 `clone()` 读：不重发时原 Response 必须原样交回去（照 `rewriteTooLongRefusal` 的做法）。
 * ⚠ 先判状态码再读 body：只有 400 会读，2xx/SSE 连 clone 都不做。
 */
async function isImageFormatRefusal(response) {
  if (response?.status !== 400) return false
  let payload
  try {
    payload = await response.clone().json()
  } catch {
    return false // 不是 JSON 错误信封 ⇒ 跟我们无关
  }
  // ⚠ 必须是**上游错误信封**，且 `error.message` 以那句话开头。
  //   只做 `text.includes(文案)` 会误触发：用户把报错贴进对话、或把日志当图片喂回来时，
  //   body 里本来就含这串字（本机真实发生过 —— 本会话上下文里就有它的回声）。
  //   那时任何 400（哪怕与图片无关）都会让插件把同一个大请求再发一遍，白烧一次额度。
  const message = payload?.error?.message
  if (typeof payload?.error?.type !== "string" || typeof message !== "string") return false
  return IMAGE_FORMAT_REFUSAL_MESSAGE.test(message.trim())
}

/**
 * 上游错误信封里的**完整**文案（不是出现在任意位置的花絮）。
 *
 * 用 `^…` 锚定 `error.message` 的开头：`iflytek-spark-loomy` / `alibaba-dashscope`
 * 就是把这句话当 `message` 整句给出的（实测原文，见 docs/internals.md 的矩阵节）。
 */
const IMAGE_FORMAT_REFUSAL_MESSAGE = /^(请求有误，请重试|暂不支持该图片格式)/

/**
 * 把 body 改写成 `<image_base64>` 标记形态；
 * 没有 data URI 图片块时返回 `null`（用来判「本次请求到底带没带图」）。
 */
function taggedBody(bodyText) {
  if (!bodyText) return null
  try {
    const parsed = JSON.parse(bodyText)
    // 已经是标记形态 ⇒ 没有「第二次」可做。不拦这一条，body 里另有多张 data URI 图时
    // 会绕过 `alreadyTagged` 把同一个请求再发一遍（图片还是会重复计费）。
    if (hasImageBase64Tag(parsed)) return null
    const rewritten = rewriteImagesToTags(parsed)
    return rewritten === parsed ? null : JSON.stringify(rewritten)
  } catch {
    return null // 非 JSON body 谈不上图片块
  }
}

/** body 里是否已经有 `<image_base64>` 标记（说明上游要的形态已经就位） */
function hasImageBase64Tag(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  for (const message of messages) {
    const content = message?.content
    if (typeof content === "string") {
      if (content.includes(IMAGE_BASE64_OPEN)) return true
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (block?.type === "text" && typeof block.text === "string" && block.text.includes(IMAGE_BASE64_OPEN)) {
          return true
        }
      }
    }
  }
  return false
}

const IMAGE_BASE64_OPEN = "<image_base64>"

/** 重发后的响应打上排障头（只加头，body 仍是上游那条流，不解包） */
function withImageRetryHeader(response) {
  const headers = new Headers(response.headers)
  headers.set("x-loomy-image-retry", "1")
  // fetch 已自动解压 body，但**保留** content-encoding 与压缩后的 content-length
  // （2026-12-10 实测：gzip 响应经 fetch 后头仍是 gzip / 47，body 已是明文 28）。
  // 重建 Response 时必须删掉这两个，否则下游按旧长度读、按 gzip 再解一次 → 截断或报错。
  headers.delete("content-length")
  headers.delete("content-encoding")
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

/** 「内容太长」的几种中文说法 —— 上游只说了长度，没说「上下文」 */
const TOO_LONG_SAID = /内容太长(了)?|内容过长/

/**
 * 上游「其实是超限」时才说得出的通用文案（2026-11-08 实测）。
 *
 * `iflytek-spark-loomy` / `volces-ark` / `alibaba-dashscope` 把「上下文超上限」统一抛成
 * 这两句。⚠ 它们**只在请求体很大时**才算长度问题：请求体很小时多半是图片形态问题
 * （走上面的兜底重发）或瞬时错误（按 502 换号）—— 所以不在这里、也不重发，
 * 一律留给 `rewriteTooLongRefusal` 按请求体大小分流。
 */
const GENERIC_OVERFLOW_SAID = /请求有误，请重试|暂不支持该图片格式/

/** 换成 magpie `tooLongRe` 认得的中文写法（`上下文…超` 命中） */
const TOO_LONG_REWORDED = "上下文超出长度限制"

/**
 * 请求体小于这个字符数，就不可能是「超过模型上限」。
 *
 * 判据（2026-10-30 实测）：Loomy 的 DeepSeek-V4.1-Flash 声明 1,048,576 token，
 * 而 **838,400 token 的请求是成功的**；按 2~4 字符/token 折算约 200~330 万字符。
 * 取 200 万字符作界，落在它下面的一律当「上游瞬时错误」而不是长度问题。
 */
const NOT_TOO_LONG_MAX_CHARS = 2_000_000

/**
 * 这句错误体里「上游到底说了哪一句」—— 认不出就返回 `null`。
 *
 * 两种形态都接受，但**都必须在 `error.message` 上**（或整份 body 本身就是一个裸 message）：
 *   ① 上游错误信封 `{"error":{"message":"…"}}` → 只看 `error.message`，且要求锚定开头
 *   ② 纯文本错误体（无 JSON）→ 整份文本即 message，同样要求锚定开头
 *
 * 这样「用户把报错贴进对话」带来的回声（出现在消息正文中间）不会被误认成上游的话。
 */
function messagePattern(text) {
  const tooLong = /^(内容太长(了)?|内容过长)/
  let message = null
  try {
    const payload = JSON.parse(text)
    const candidate = payload?.error?.message
    // 有 error 信封但 message 不是字符串 ⇒ 不是「上游在说这句话」
    if (typeof candidate !== "string") return null
    message = candidate.trim()
  } catch {
    // 不是 JSON：整份当消息文本（上游偶尔直接回纯文本错误）
    message = text.trim()
  }
  // 锚定开头：回声出现在正文中间的不算
  if (tooLong.test(message)) return TOO_LONG_SAID
  if (IMAGE_FORMAT_REFUSAL_MESSAGE.test(message)) return GENERIC_OVERFLOW_SAID
  return null
}

/**
 * 只把 `error.message` 里的那一句换成 magpie 认得的写法。
 *
 * ⚠ 绝不在整份 body 上裸 `text.replace`：错误体可能把请求内容回声进别的字段，
 *   且该字段序列化在 `error.message` **之前**（回声本机实测发生过）。裸替换会
 *   命中回声、真正的 message 原封不动 → magpie `tooLongRe` 仍不命中，整轮照旧
 *   失败（正是本改写要防的灾难）。JSON 信封：只改 message 字段后重新序列化；
 *   纯文本错误体：整份即 message，替换第一处（messagePattern 已锚定开头）。
 */
function rewordUpstreamMessage(text, said) {
  try {
    const payload = JSON.parse(text)
    if (typeof payload?.error?.message === "string") {
      payload.error.message = payload.error.message.replace(said, TOO_LONG_REWORDED)
      return JSON.stringify(payload)
    }
  } catch { /* 非 JSON：按纯文本处理 */ }
  return text.replace(said, TOO_LONG_REWORDED)
}

/**
 * 处理「内容太长了」的 400/413/422：
 *   · 请求体不大 → 502（让 magpie 换号重试）
 *   · 请求体确实大 → 改写成 `tooLongRe` 认得的中文写法，状态码不变
 *
 * ⚠ 只读 400/413/422 的响应体（错误响应很小），其它状态码连 clone 都不做。
 * ⚠ 只换那一句文案；JSON 结构、其它字段、状态码保留。解析/读取失败一律原样返回。
 */
async function rewriteTooLongRefusal(response, requestChars = 0) {
  const status = response?.status
  if (status !== 400 && status !== 413 && status !== 422) return null
  let text
  try {
    // clone 之后再读：不改写时把原 Response 原样交回去
    text = await response.clone().text()
  } catch {
    return null
  }
  // ⚠ 只认**上游错误信封里的 message**，不认「整个 body 里出现过这串字」。
  //   用户把报错贴进对话时，body 里就带着这句话；拿 text 裸匹配会把
  //   一个与长度无关的 400 改写成「上下文超限」，让 agent 白压一次上下文。
  const said = messagePattern(text)
  if (said === null) return null

  // 请求体远小于上限 ⇒ 这不是长度问题，是上游的瞬时错误（过载时它就这么说）
  const momentary = requestChars > 0 && requestChars < NOT_TOO_LONG_MAX_CHARS
  const rewritten = momentary ? text : rewordUpstreamMessage(text, said)
  // 上游错误体可能回声 session/手机号 → 脱敏后再交回（docs/security.md §1）
  const safe = redact(rewritten)
  const outStatus = momentary ? 502 : status
  const headers = new Headers(response.headers)
  // body 长度变了，原来的长度/编码头不再成立
  headers.delete("content-length")
  headers.delete("content-encoding")
  // 排障用：上游原本是几、我们判成了什么
  headers.set("x-loomy-vendor-status", String(status))
  if (momentary) headers.set("x-loomy-classified", "momentary")
  return new Response(safe, { status: outStatus, statusText: response.statusText, headers })
}

function jsonResponse(status, payload, headers = {}) {
  // ⚠ `Headers` 的条目不是可枚举属性 —— 直接 `{...headers}` 会把它整份丢掉。
  const merged = headers instanceof Headers ? new Headers(headers) : new Headers(headers)
  merged.set("Content-Type", "application/json")
  // 插件合成的错误（限流/没钱/忙/网络）都不是登录失效：显式 kept，
  // 防宿主按错误文案启发式把健康账号标 lapsed（skill A5/A6）。
  if (!merged.has("x-magpie-sign-in")) merged.set("x-magpie-sign-in", "kept")
  // 错误出口统一过脱敏（docs/security.md §1 的承诺，生产路径必须真接）
  const safe = payload?.error?.message
    ? { ...payload, error: { ...payload.error, message: redact(String(payload.error.message)) } }
    : payload
  return new Response(JSON.stringify(safe), { status, headers: merged })
}

// ════════════════════════════════════════════════════════════════════
// 上游失败分层（429 分「忙」和「没钱」，见 src/resilience.mjs）
// ════════════════════════════════════════════════════════════════════

/**
 * 需要读 body 才判得出的状态码。
 *
 * ⚠ 只放这七个：2xx 是 SSE 干流，读一下就废了；其余 4xx 的语义与文案无关。
 */
const INSPECT_STATUS = new Set([400, 429, 500, 502, 503, 504, 529])

/**
 * 读一份错误体（clone，原 Response 仍可交回调用方/后续分支）。
 *
 * ⚠ 这份文本**同时**用于分类和重建交回的 body（`busyGiveUp` 的 5xx 分支），
 *   所以不能按分类需要只截 8 KiB —— 那样会把 9 KB JSON 错误体截成非法 JSON 交给宿主。
 *   上限放到 256 KiB：真实错误体远小于它，又给「无尽错误流」留了一道有界闸。
 */
const ERROR_PEEK_LIMIT = (() => {
  const raw = process.env.LOOMY_PEEK_TEST_CAP
  const n = raw === undefined || raw.trim() === "" ? NaN : Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.min(n, 256 * 1024) : 256 * 1024
})()

/**
 * 错误体的空闲上限（毫秒）：**没有新数据**超过这么久就当场收手并 `cancel()`。
 *
 * ⚠ 为什么必须限时（2026-12-13 第 11 轮自检）：旧写法是
 *   `await response.clone().text()` —— **整份读完才 slice**，那个 slice 只限长度、不限时间。
 *   上游回了一个 429/503 却把 body 挂在半空（或极慢地滴）时，这一次读会一直悬着，
 *   而它发生在首字节看门狗与 2xx SSE 看门狗**之外**，唯一兜底是 `CHAT_TIMEOUT_MS`
 *   （300 秒）。用户看到的就是「一次请求卡了五分钟」，且没有任何头绪。
 *   改成 reader 直读 + 空闲上限后，最坏多花 10 秒，不会再吃掉整轮对话。
 *   `ms <= 0` = 不限时（排障时可关，语义与 X4 一致）。
 */
const ERROR_PEEK_IDLE_MS = (() => {
  const raw = process.env.LOOMY_ERROR_PEEK_MS
  if (raw === undefined || raw.trim() === "") return 10_000
  const n = Number(raw)
  if (!Number.isFinite(n)) return 10_000
  return n <= 0 ? 0 : Math.min(n, 60_000) // 0 = 不限时（排障）；上限 60s
})()

const PEEK_TIMED_OUT = Symbol("peek-timed-out")

/** 在 `ms` 内完成 `promise`，超时返回哨兵而非 reject（调用方负责 cancel 流）。 */
function withinMs(promise, ms) {
  if (!(ms > 0)) return promise
  let timer
  const gate = new Promise((resolve) => {
    // ⚠ 绝不能 unref()：被计时的那个 promise 常常不持有任何 event-loop handle
    //   （`reader.read()` 挂在一个永不 settle 的流上就是如此）。unref 之后事件循环
    //   没有别的 handle 会立刻排空 —— 在宿主里是「超时看门狗永不触发」，
    //   在 node --test 里是 `cancelledByParent: Promise resolution is still pending
    //   but the event loop has already resolved`（KNOWN_ISSUES 陷阱 #9 同族）。
    //   这里的 timer 由下面的 finally 精确清理，不会把进程钉住。
    timer = setTimeout(() => resolve(PEEK_TIMED_OUT), ms)
  })
  return Promise.race([promise, gate]).finally(() => clearTimeout(timer))
}

async function peekErrorText(response) {
  let copy
  try {
    copy = response.clone() // clone 之后再读：原 Response 仍可交回调用方
  } catch {
    return ""
  }

  // 极少数运行时 clone 出来没有 body 流：退回整体读，仍限时。
  if (!copy.body) {
    try {
      const text = await withinMs(copy.text(), ERROR_PEEK_IDLE_MS)
      if (text === PEEK_TIMED_OUT) return ""
      return text.length > ERROR_PEEK_LIMIT ? text.slice(0, ERROR_PEEK_LIMIT) : text
    } catch {
      return ""
    }
  }

  return readErrorStream(copy.body.getReader())
}

/** 从 reader 直读：空闲上限 + 定量截断 + 到量 cancel。 */
async function readErrorStream(reader) {
  const parts = []
  let total = 0
  try {
    for (;;) {
      const step = await withinMs(reader.read(), ERROR_PEEK_IDLE_MS)
      if (step === PEEK_TIMED_OUT) {
        reader.cancel()?.catch?.(() => {}) // cancel 可能返回 rejected promise：必须吞掉
        break
      }
      if (step.done) break
      const chunk = step.value
      if (!chunk?.byteLength) continue
      parts.push(chunk)
      total += chunk.byteLength
      if (total >= ERROR_PEEK_LIMIT) {
        reader.cancel()?.catch?.(() => {}) // 到量就停，不再等上游把无尽流吐完
        break
      }
    }
  } catch {
    // 读失败 / 流已被取消：用已经拿到的部分，绝不把异常抛给分类逻辑
  }

  const take = Math.min(total, ERROR_PEEK_LIMIT)
  const buf = new Uint8Array(take)
  let at = 0
  for (const part of parts) {
    if (at >= take) break
    const n = Math.min(part.byteLength, take - at)
    buf.set(part.subarray(0, n), at)
    at += n
  }
  return new TextDecoder().decode(buf.subarray(0, at))
}

/**
 * 从错误体里取「上游自己说的那句话」。
 *
 * 上游两种形态都有：`{error:{message}}` 信封，和裸文本/`desc`。取不到就给空串，
 * 由调用方补一句自己的话（不许把「服务异常」这种空话当 message —— R7）。
 */
function upstreamSaid(text) {
  const raw = String(text ?? "").trim()
  if (!raw) return ""
  try {
    const payload = JSON.parse(raw)
    const candidate = payload?.error?.message ?? payload?.desc ?? payload?.message ?? payload?.msg
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim().slice(0, 300)
  } catch {
    // 非 JSON：整份当消息
  }
  return raw.slice(0, 300)
}

/**
 * 请求**没拿到响应**时的回答（ERROR-CODES §2 / R8）。
 *
 * ⚠ 不许落 502：502 的意思是「上游给了明确的错误体，请求本身有问题」——
 *   宿主读到它既不退避也不换号，把一次网络抖动摔成硬失败（本机实测过一次
 *   `fetch failed` 就这样变成了用户看到的 502）。
 *   超时 → 504 `upstream_timeout`；断连/拒连/DNS → 503 `upstream_unavailable`。
 */
function networkFailure(error) {
  const detail = String(error?.message ?? error)
  const cause = error?.cause?.code ? ` · ${error.cause.code}` : ""
  const timedOut =
    error?.name === "TimeoutError" || error?.name === "AbortError" || error?.code === "ABORT_ERR"
  return timedOut
    ? jsonResponse(504, {
        error: {
          message: `Loomy 请求超时：${CHAT_TIMEOUT_MS / 1000} 秒内没有完成（${detail}${cause}）`,
          type: "upstream_error",
          code: ERROR_CODES.upstreamTimeout,
          status: 504,
        },
      })
    : jsonResponse(503, {
        error: {
          message: `Loomy 连不上上游（${detail}${cause}）`,
          type: "upstream_error",
          code: ERROR_CODES.upstreamUnavailable,
          status: 503,
        },
      })
}

/**
 * 「积分余额不足」→ 429 `rate_limited` + 到业务日重置的 `Retry-After`。
 *
 * 为什么不原样透传那个 400：400 在宿主眼里是「这次请求本身有问题」——
 * 不换号、不退避，用户只能反复撞同一堵墙。而钱没了是**账号级**状态，
 * 词表里对应的就是 429 `rate_limited`（可退避、换号有救）。
 */
function vendorOutOfPoints(text, vendorStatus) {
  const said = upstreamSaid(text)
  return jsonResponse(
    429,
    {
      error: {
        message: `Loomy 积分余额不足${said ? `（上游原文：${said}）` : ""}；额度按业务日重置，今日内不会自行恢复`,
        type: "rate_limit_error",
        code: ERROR_CODES.rateLimited,
        status: 429,
      },
    },
    {
      "retry-after": String(secondsUntilReset()),
      "x-loomy-vendor-status": String(vendorStatus),
    },
  )
}

/**
 * 重试次数/预算用尽。
 *
 * · 上游本来就是 5xx ⇒ **原样**交回（宿主的判据一样，别编一个别的状态码）；
 * · 上游是 429「忙」  ⇒ 改成 **503 `upstream_unavailable`**（见文件顶部说明）。
 */
async function busyGiveUp(text, response, tries) {
  const said = upstreamSaid(text)
  const status = Number(response?.status)
  const headers = new Headers(response?.headers)
  headers.set("x-loomy-busy-retries", String(tries))
  if (!headers.has("x-magpie-sign-in")) headers.set("x-magpie-sign-in", "kept")
  // 重建 Response 一律先摘掉这两个：fetch 解压后仍留着 gzip 头与压缩长度（实测见
  // `withImageRetryHeader`），沿用会让下游读不够字节或二次解压失败。
  headers.delete("content-length")
  headers.delete("content-encoding")
  if (status !== 429 && status !== 529) {
    // 5xx 原样透传状态码，错误体过脱敏。直接用已读到的 text 重建 body ——
    // 不能再抓 response.body：前面多次 clone() 已把原流 tee/锁住，
    // 把旧 body 引用塞进新 Response 会抛「body disturbed or locked」。
    return new Response(redact(text), {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  }
  const passthrough = new Headers(response?.headers)
  // body 换成了我们自己的 JSON，原 length/encoding 不再成立
  passthrough.delete("content-length")
  passthrough.delete("content-encoding")
  passthrough.set("x-loomy-vendor-status", "429")
  passthrough.set("x-loomy-busy-retries", String(tries))
  return jsonResponse(
    503,
    {
      error: {
        message: `Loomy 上游繁忙${said ? `（上游原文：${said}）` : ""}，已重试 ${Math.max(0, tries - 1)} 次仍不可用`,
        type: "upstream_error",
        code: ERROR_CODES.upstreamUnavailable,
        status: 503,
      },
    },
    passthrough,
  )
}

/** 重试后成功：只加排障头，body 仍是上游那条流（不解包）。 */
function withBusyRetryHeader(response, tries) {
  const headers = new Headers(response.headers)
  headers.set("x-loomy-busy-retries", String(tries))
  // 同 withImageRetryHeader：复用上游 body 流时必须摘掉 gzip 头与压缩长度，
  // 否则忙重试成功后的 JSON 响应会被下游按旧长度读短 / 二次解压失败。
  headers.delete("content-length")
  headers.delete("content-encoding")
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

/** 可被调用方 abort 打断的等待。 */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("aborted"))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason ?? new Error("aborted"))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort)
      resolve()
    }, ms)
    signal?.addEventListener?.("abort", onAbort, { once: true })
  })
}

export { businessCode, isAuthErrorCode, rewriteTooLongRefusal }

/** 仅供单测：错误体限时限量读取；可传 ReadableStream 或 Response。 */
export function _peekErrorTextForTest(responseOrStream) {
  if (typeof responseOrStream?.getReader === "function") {
    return readErrorStream(responseOrStream.getReader())
  }
  return peekErrorText(responseOrStream)
}
