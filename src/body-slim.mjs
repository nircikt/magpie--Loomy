// src/body-slim.mjs —— 请求体无损瘦身（默认开，可关）
//
// Loomy 按**输入 token** 计积分（2026-12-07 实测：25 token → 1 分，
// 19,829 token → 5 分，≈每 4k token 1 分；响应里直接带 points_consumed）。
// 网关是 OpenAI 兼容、无会话记忆 → 历史必须全量携带，不能截断。
// 这里只做「可证明重复字节」的折叠：删除的内容逐字节等于保留的内容，
// 丢的是纯重复，不是信息。规则：
//   ① 相邻消息完全相同（同 role 同 content）→ 只留一条
//   ② 多份完全相同的 system/developer 消息 → 只留一份
//   ③ 消息数组恰好「前半段 == 后半段」（整体重复粘贴，magpie#3654 类）→ 砍半
// 快路径：请求体小于 minBytes（默认 1024 字节）直接返回 null，不解析。

function messageKey(message) {
  const role = String(message?.role ?? "")
  let content = ""
  if (typeof message?.content === "string") content = message.content
  else if (Array.isArray(message?.content) || (message?.content && typeof message.content === "object")) {
    content = JSON.stringify(message.content)
  }
  // ⚠ 工具调用/结果是有状态配对：助手发 tool_calls 时 content 通常为空，
  //   tool 消息的 content 也可能恰好相同。只按 role+content 判重会把
  //   第二条工具调用连同它的结果整段删掉（实测 4 条 → 2 条）。
  //   把 tool_calls / tool_call_id / legacy function_call / name 一并纳入键：
  //   任一不同 = 不同消息（name 区分 function 角色的不同函数结果）。
  const toolState = message?.tool_calls != null
    ? JSON.stringify(message.tool_calls)
    : (message?.tool_call_id != null ? String(message.tool_call_id) : "")
  const fnCall = message?.function_call != null ? JSON.stringify(message.function_call) : ""
  const name = typeof message?.name === "string" ? message.name : ""
  return role + "\u0000" + content + "\u0000" + toolState + "\u0000" + fnCall + "\u0000" + name
}

/** 这条消息是否携带工具状态——携带者一律不参与任何去重。 */
function hasToolState(message) {
  return message?.tool_calls != null || message?.tool_call_id != null ||
    message?.function_call != null || message?.role === "function" ||
    (typeof message?.name === "string" && message.name !== "")
}

/** 纯函数：折叠可证明重复的消息。返回新数组或原数组（引用相等 = 没改动）。 */
export function dedupeMessages(messages) {
  if (!Array.isArray(messages) || messages.length < 2) return messages

  let changed = false
  const out = []
  const seenSystem = new Set()
  let prevKey = null

  for (const message of messages) {
    // 工具状态消息永远原样保留，并重置相邻判重链：
    // assistant(tool_calls) 之后的 tool 结果即使内容相同，也属于不同的调用。
    if (hasToolState(message)) {
      out.push(message)
      prevKey = null
      continue
    }
    const key = messageKey(message)
    const isSystem = message?.role === "system" || message?.role === "developer"
    if (prevKey !== null && key === prevKey) {
      changed = true // ① 相邻重复
      continue
    }
    if (isSystem) {
      if (seenSystem.has(key)) {
        changed = true // ② 重复 system
        // ⚠ 被跳过的 system 也要推进相邻判重链：否则它后面的 user 会与
        //   **更前面**那条 user 比相邻，把合法的第二轮误判成重复砍掉
        //   （[sysA,userX,sysA,userX,userY] 里第二个 userX 被误删）。
        prevKey = key
        continue
      }
      seenSystem.add(key)
    }
    out.push(message)
    prevKey = key
  }

  // ③ 整段重复：数组恰好前半 == 后半 → 留前半
  //    含工具状态时一律不砍半：tool_call_id 唯一，两段相同的工具链不是重复粘贴。
  if (out.length >= 4 && out.length % 2 === 0 && !out.some(hasToolState)) {
    const half = out.length / 2
    let duplicated = true
    for (let i = 0; i < half; i++) {
      if (messageKey(out[i]) !== messageKey(out[i + half])) {
        duplicated = false
        break
      }
    }
    if (duplicated) {
      out.length = half
      changed = true
    }
  }

  return changed ? out : messages
}

/**
 * 纯函数：对 chat/completions 请求体做无损瘦身。
 * @param {string} bodyText 原始请求体（JSON 文本）
 * @param {{minBytes?:number}} [opts] 低于 minBytes 不解析（快路径）
 * @returns {string|null} 改写过的新文本；没得改返回 null（调用方原样转发）
 */
export function slimChatBody(bodyText, { minBytes = 1024 } = {}) {
  if (typeof bodyText !== "string" || !bodyText) return null
  // ⚠ 阈值按**字节**而非 UTF-16 码元：中文正文 400 字 = 1200 字节，
  //   用 String.length(400) 会漏掉 1024B–3KB 区间的多字节正文（少省积分）。
  const bytes = typeof Buffer !== "undefined" ? Buffer.byteLength(bodyText, "utf8") : bodyText.length
  if (bytes < minBytes) return null

  let body
  try {
    body = JSON.parse(bodyText)
  } catch {
    return null
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return null
  if (!Array.isArray(body.messages)) return null

  const deduped = dedupeMessages(body.messages)
  if (deduped === body.messages) return null
  return JSON.stringify({ ...body, messages: deduped })
}
