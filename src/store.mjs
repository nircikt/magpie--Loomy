// 本机 magpie 凭据仓的**只读**访问层 —— 只给 tool 钩子用。
//
// 为什么 tool 需要自己读盘：`auth.usage/auth.checkin` 由宿主把 `getAuth()` 递进来，
// 天然带账号作用域（inScope）；`tool.execute(args, ctx)` 没有 getAuth，只有 ctx.abort /
// ctx.directory。所以 tool 必须自己从 plugin-auth.json 找到本插件账号的记录。
//
// ⚠ 只读，不写。写凭据一律走 `client.auth.set`（宿主负责账号作用域与合并语义），
//   在 tool 里直接落盘会绕过宿主的内存态，触发 KNOWN_ISSUES 陷阱 #185 那一类
//   「下一次配置写盘把旧值回写」的事故。
import { existsSync, readFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"

/** magpie 配置目录。环境变量优先，便于测试与便携安装。 */
export function configDir(directory = "") {
  const fromEnv = process.env.MAGPIE_CONFIG_DIR
  if (typeof fromEnv === "string" && fromEnv.trim()) return fromEnv.trim()
  if (typeof directory === "string" && directory.trim()) {
    // ctx.directory 是**工作目录**，不是配置目录；只有当它自己就带着
    // plugin-auth.json 时才当配置目录用（测试隔离靠这个）。
    const candidate = path.join(directory.trim(), "plugin-auth.json")
    if (existsSync(candidate)) return directory.trim()
  }
  return path.join(os.homedir(), ".config", "magpie")
}

/** 读 plugin-auth.json；不存在/坏 JSON 一律回 {}（tool 里不崩，交给上层报「未登录」）。 */
export function readAuthFile({ directory = "" } = {}) {
  const file = path.join(configDir(directory), "plugin-auth.json")
  try {
    const raw = readFileSync(file, "utf8")
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * 在凭据仓里找本插件的账号记录。
 *
 * 键的形状是 `<providerId>` 或 `<providerId>#<账号后缀>`（多账号），值是一条 auth 记录。
 * 只挑 `credentialOf()` 能解析出 session 的那些 —— 「有记录」不等于「有凭据」。
 */
export function pickCredential({ authFile, provider, credentialOf } = {}) {
  const store = authFile && typeof authFile === "object" ? authFile : {}
  const ids = []
  for (const key of Object.keys(store)) {
    if (key === provider || key.startsWith(`${provider}#`)) ids.push(key)
  }
  // 裸 id 优先（宿主建的默认账号），其余按名字排序保证同一份磁盘状态给同一个结果
  ids.sort((a, b) => (a === provider ? -1 : b === provider ? 1 : a.localeCompare(b)))
  for (const id of ids) {
    const record = store[id]
    if (!record || typeof record !== "object") continue
    const credential = credentialOf(record)
    if (credential) return { id, record, credential }
  }
  return null
}
