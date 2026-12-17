// 上游错误体的单一解析口径。
//
// Loomy / 网关会混用多种信封：
//   {error:{message}} / {error:{desc}} / {desc} / {message} / {msg} / 裸文本
// 聊天重试、忙闲分类、too-long 改写必须用同一套字段，否则一条路径认得出、
// 另一条路径认不出，用户会看到「有时会换号、有时整轮 400」。

const MESSAGE_PATHS = [
  (payload) => payload?.error?.message,
  (payload) => payload?.error?.desc,
  (payload) => payload?.error?.msg,
  (payload) => payload?.desc,
  (payload) => payload?.message,
  (payload) => payload?.msg,
]

function messageFields(payload) {
  if (!payload || typeof payload !== "object") return []
  return MESSAGE_PATHS
    .map((read) => read(payload))
    .filter((value) => typeof value === "string" && value.trim() !== "")
    .map((value) => value.trim())
}

/**
 * 只返回上游消息字段；JSON 信封里没有任何消息字段时返回空串。
 * 非 JSON 的裸文本（openresty HTML 等）整份作为消息。
 */
export function upstreamMessageOf(text) {
  const raw = String(text ?? "").trim()
  if (!raw) return ""
  try {
    const payload = JSON.parse(raw)
    const fields = messageFields(payload)
    return fields.length ? fields.join("\n") : ""
  } catch {
    return raw
  }
}

/**
 * 分类用文本：优先消息字段；JSON 里没有消息字段时退回整份原文，
 * 这样 `no_provider_error` 这类机器标记仍能命中。
 */
export function upstreamTextOf(text) {
  const message = upstreamMessageOf(text)
  return message || String(text ?? "").trim()
}

/**
 * 只改第一个消息字段（优先 `error.message`），保留其余 JSON 结构。
 * 非 JSON 时整份文本就是消息。返回 `null` 表示找不到可改字段。
 */
export function rewordErrorText(text, pattern, replacement) {
  const raw = String(text ?? "")
  try {
    const payload = JSON.parse(raw)
    for (const [holder, key] of [
      [payload?.error, "message"],
      [payload?.error, "desc"],
      [payload?.error, "msg"],
      [payload, "desc"],
      [payload, "message"],
      [payload, "msg"],
    ]) {
      if (holder && typeof holder[key] === "string" && holder[key].trim()) {
        holder[key] = holder[key].replace(pattern, replacement)
        return JSON.stringify(payload)
      }
    }
    return null
  } catch {
    return raw.replace(pattern, replacement)
  }
}
