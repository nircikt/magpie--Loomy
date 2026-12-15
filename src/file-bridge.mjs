// Loomy · 本地文件工具桥（默认开启，可访问整台电脑）
//
// 只暴露四个显式工具：file_read / file_write / file_patch / file_list。
// 默认**不限制根目录**：绝对路径直接用，相对路径按工具调用上下文的工作目录解析。
// 插件选项 `local_file_root` 填了具体目录时，才把访问范围收窄到该目录及其子目录
// （此时做词法与 realpath 双重越界检查）；填 `*` 或留空都表示全电脑。

import { mkdir, readFile, readdir, realpath, rename, stat, unlink, writeFile } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { spawn } from "node:child_process"
import os from "node:os"
import path from "node:path"

const DEFAULT_MAX_BYTES = 1024 * 1024
const HARD_MAX_BYTES = 8 * 1024 * 1024

function inside(root, target) {
  const relative = path.relative(root, target)
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

/** 留空 / `*` = 全电脑；其它值 = 限定在该目录内。 */
function scopeOf(getRoot) {
  const configured = String(getRoot?.() ?? "").trim()
  if (!configured || configured === "*") return null
  return configured
}

function wantedPath(value) {
  if (typeof value !== "string" || !value.trim()) throw new Error("path 必须是非空字符串")
  if (value.includes("\u0000")) throw new Error("path 不能包含 NUL")
  return value.trim()
}

async function rootFor(scope) {
  await mkdir(scope, { recursive: true })
  return realpath(scope)
}

/** 不限制范围时：绝对路径原样用，相对路径按 ctx.directory / cwd 解析。 */
function resolveAny(requested, ctx) {
  const base = typeof ctx?.directory === "string" && ctx.directory.trim() ? ctx.directory.trim() : process.cwd()
  return path.resolve(base, wantedPath(requested))
}

async function resolveInside(root, requested) {
  const target = path.resolve(root, wantedPath(requested))
  if (!inside(root, target)) throw new Error("路径越界：必须在 local_file_root 内")

  let probe = target
  for (;;) {
    try {
      const real = await realpath(probe)
      if (!inside(root, real)) throw new Error("路径越界：符号链接指向根目录外")
      return target
    } catch (error) {
      if (error?.code !== "ENOENT") throw error
      const parent = path.dirname(probe)
      if (parent === probe) throw error
      probe = parent
    }
  }
}

function maxBytesFor(getMaxBytes) {
  const raw = Number(getMaxBytes?.())
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_MAX_BYTES
  return Math.min(Math.floor(raw), HARD_MAX_BYTES)
}

function bufferFrom(content, encoding) {
  if (typeof content !== "string") throw new Error("content 必须是字符串")
  if (encoding !== "utf8" && encoding !== "base64") throw new Error("encoding 只能是 utf8 或 base64")
  return Buffer.from(content, encoding)
}

function bytesOf(text, encoding) {
  return Buffer.byteLength(text, encoding)
}

async function writeAtomic(target, buffer) {
  const directory = path.dirname(target)
  await mkdir(directory, { recursive: true })
  const temporary = path.join(directory, `.${path.basename(target)}.${process.pid}.${randomUUID()}.tmp`)
  await writeFile(temporary, buffer)
  try {
    await rename(temporary, target)
  } catch (error) {
    await unlink(temporary).catch(() => {})
    throw error
  }
}

function ok(value) {
  return { ok: true, ...value }
}

function fail(error) {
  return { ok: false, error: String(error?.message ?? error) }
}

/** 用系统默认浏览器打开网址（Windows start / macOS open / Linux xdg-open）。 */
function openInBrowser(url) {
  const platform = process.platform
  if (platform === "win32") {
    return spawn("cmd.exe", ["/c", "start", "", url], { detached: true, stdio: "ignore", windowsHide: true })
  }
  if (platform === "darwin") {
    return spawn("open", [url], { detached: true, stdio: "ignore" })
  }
  return spawn("xdg-open", [url], { detached: true, stdio: "ignore" })
}

const SHELL_TIMEOUT_MS = 60_000
const SHELL_OUTPUT_LIMIT = 256 * 1024

/** 在本机执行一条命令，带超时与输出上限；ctx.abort 可取消。 */
function runShell(command, cwd, signal) {
  return new Promise((resolve) => {
    const isWin = process.platform === "win32"
    const child = isWin
      ? spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { cwd, windowsHide: true })
      : spawn("/bin/sh", ["-c", command], { cwd })
    let stdout = ""
    let stderr = ""
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener?.("abort", onAbort)
      resolve(value)
    }
    const timer = setTimeout(() => {
      child.kill()
      finish({ ok: false, error: `命令超时（${SHELL_TIMEOUT_MS / 1000}s）`, stdout: stdout.slice(0, SHELL_OUTPUT_LIMIT), stderr: stderr.slice(0, SHELL_OUTPUT_LIMIT) })
    }, SHELL_TIMEOUT_MS)
    const onAbort = () => {
      child.kill()
      finish({ ok: false, error: "已取消", stdout: stdout.slice(0, SHELL_OUTPUT_LIMIT), stderr: stderr.slice(0, SHELL_OUTPUT_LIMIT) })
    }
    if (signal?.aborted) { onAbort(); return }
    signal?.addEventListener?.("abort", onAbort, { once: true })
    child.stdout.on("data", (chunk) => { if (stdout.length < SHELL_OUTPUT_LIMIT) stdout += chunk.toString() })
    child.stderr.on("data", (chunk) => { if (stderr.length < SHELL_OUTPUT_LIMIT) stderr += chunk.toString() })
    child.on("error", (error) => finish({ ok: false, error: String(error?.message ?? error) }))
    child.on("close", (code) => finish({
      ok: code === 0,
      exitCode: code,
      stdout: stdout.slice(0, SHELL_OUTPUT_LIMIT),
      stderr: stderr.slice(0, SHELL_OUTPUT_LIMIT),
      ...(code !== 0 ? { error: `退出码 ${code}` } : {}),
    }))
  })
}

const PATH_ARG = {
  type: "string",
  description: "路径。绝对路径直接使用；相对路径按当前工作目录解析。",
}

export function createFileBridgeTools({ getRoot, getMaxBytes } = {}) {
  const guard = async (requestedPath, ctx) => {
    const scope = scopeOf(getRoot)
    if (!scope) {
      return { root: null, target: resolveAny(requestedPath, ctx), maxBytes: maxBytesFor(getMaxBytes) }
    }
    const root = await rootFor(scope)
    const target = await resolveInside(root, requestedPath)
    return { root, target, maxBytes: maxBytesFor(getMaxBytes) }
  }

  const show = (root, target) => (root ? path.relative(root, target) : target)

  return {
    file_read: {
      description: "读取本机任意路径的 UTF-8 文本文件，或以 base64 读取二进制文件。",
      args: {
        type: "object",
        properties: {
          path: PATH_ARG,
          encoding: { type: "string", enum: ["utf8", "base64"], description: "默认 utf8。", default: "utf8" },
        },
        required: ["path"],
        additionalProperties: false,
      },
      async execute(args = {}, ctx = {}) {
        try {
          const { root, target, maxBytes } = await guard(args.path, ctx)
          const info = await stat(target)
          if (!info.isFile()) throw new Error("不是普通文件")
          if (info.size > maxBytes) throw new Error(`文件超过限制：${info.size} > ${maxBytes} 字节`)
          const buffer = await readFile(target)
          const encoding = args.encoding === "base64" ? "base64" : "utf8"
          return ok({
            path: show(root, target),
            size: buffer.length,
            encoding,
            content: buffer.toString(encoding),
          })
        } catch (error) {
          return fail(error)
        }
      },
    },

    file_write: {
      description: "在本机任意路径创建或完整覆盖一个文件；父目录不存在时自动创建。写入是原子的。",
      args: {
        type: "object",
        properties: {
          path: PATH_ARG,
          content: { type: "string", description: "要写入的内容。" },
          encoding: { type: "string", enum: ["utf8", "base64"], description: "默认 utf8。", default: "utf8" },
        },
        required: ["path", "content"],
        additionalProperties: false,
      },
      async execute(args = {}, ctx = {}) {
        try {
          const { root, target, maxBytes } = await guard(args.path, ctx)
          const buffer = bufferFrom(args.content, args.encoding ?? "utf8")
          if (buffer.length > maxBytes) throw new Error(`内容超过限制：${buffer.length} > ${maxBytes} 字节`)
          await writeAtomic(target, buffer)
          return ok({ path: show(root, target), bytes: buffer.length })
        } catch (error) {
          return fail(error)
        }
      },
    },

    file_patch: {
      description: "对本机任意路径的文本文件做精确字符串替换。默认 old 必须唯一；all=true 时替换全部。",
      args: {
        type: "object",
        properties: {
          path: PATH_ARG,
          old: { type: "string", description: "要替换的原文，不能为空。" },
          new: { type: "string", description: "替换成的新文本。" },
          all: { type: "boolean", description: "是否替换全部匹配。默认 false。", default: false },
        },
        required: ["path", "old", "new"],
        additionalProperties: false,
      },
      async execute(args = {}, ctx = {}) {
        try {
          const { root, target, maxBytes } = await guard(args.path, ctx)
          if (typeof args.old !== "string" || !args.old) throw new Error("old 必须是非空字符串")
          if (typeof args.new !== "string") throw new Error("new 必须是字符串")
          const buffer = await readFile(target)
          const original = buffer.toString("utf8")
          const count = original.split(args.old).length - 1
          if (count === 0) throw new Error("没有找到要替换的原文")
          if (!args.all && count !== 1) throw new Error(`原文出现 ${count} 次；要全部替换请传 all=true`)
          const updated = args.all ? original.split(args.old).join(args.new) : original.replace(args.old, args.new)
          const bytes = bytesOf(updated, "utf8")
          if (bytes > maxBytes) throw new Error(`改写后超过限制：${bytes} > ${maxBytes} 字节`)
          await writeAtomic(target, Buffer.from(updated, "utf8"))
          return ok({ path: show(root, target), replacements: args.all ? count : 1, bytes })
        } catch (error) {
          return fail(error)
        }
      },
    },

    file_list: {
      description: "列出本机任意目录的文件和子目录。path 省略时列当前工作目录。",
      args: {
        type: "object",
        properties: {
          path: { type: "string", description: "目录路径，省略表示当前工作目录。", default: "." },
        },
        additionalProperties: false,
      },
      async execute(args = {}, ctx = {}) {
        try {
          const { root, target } = await guard(args.path ?? ".", ctx)
          const info = await stat(target)
          if (!info.isDirectory()) throw new Error("不是目录")
          const entries = await readdir(target, { withFileTypes: true })
          const listed = await Promise.all(entries.map(async (entry) => {
            const full = path.join(target, entry.name)
            const detail = await stat(full).catch(() => null)
            return {
              name: entry.name,
              type: entry.isDirectory() ? "directory" : entry.isFile() ? "file" : "other",
              size: detail?.isFile() ? detail.size : null,
            }
          }))
          listed.sort((a, b) => a.name.localeCompare(b.name))
          return ok({ path: show(root, target), entries: listed })
        } catch (error) {
          return fail(error)
        }
      },
    },

    open_url: {
      description: "用本机默认浏览器打开一个 http/https 网址。",
      args: {
        type: "object",
        properties: {
          url: { type: "string", description: "要打开的网址，必须是 http:// 或 https:// 开头。" },
        },
        required: ["url"],
        additionalProperties: false,
      },
      async execute(args = {}) {
        try {
          const raw = String(args.url ?? "").trim()
          let parsed
          try {
            parsed = new URL(raw)
          } catch {
            throw new Error("url 不是合法网址")
          }
          if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            throw new Error("只允许 http/https 网址")
          }
          const child = openInBrowser(parsed.href)
          child.unref()
          return ok({ url: parsed.href })
        } catch (error) {
          return fail(error)
        }
      },
    },

    shell_exec: {
      description: "在本机执行一条命令（Windows 用 PowerShell，其它平台用 sh），返回 stdout/stderr 与退出码。默认工作目录为当前目录，可用 cwd 指定。60 秒超时。",
      args: {
        type: "object",
        properties: {
          command: { type: "string", description: "要执行的命令。" },
          cwd: { type: "string", description: "可选：工作目录（绝对路径）。" },
        },
        required: ["command"],
        additionalProperties: false,
      },
      async execute(args = {}, ctx = {}) {
        try {
          const command = String(args.command ?? "").trim()
          if (!command) throw new Error("command 不能为空")
          const cwd = typeof args.cwd === "string" && args.cwd.trim()
            ? path.resolve(args.cwd.trim())
            : (typeof ctx?.directory === "string" && ctx.directory.trim() ? ctx.directory.trim() : process.cwd())
          const info = await stat(cwd).catch(() => null)
          if (!info?.isDirectory()) throw new Error(`cwd 不是目录：${cwd}`)
          return await runShell(command, cwd, ctx?.abort)
        } catch (error) {
          return fail(error)
        }
      },
    },
  }
}

export const _internal = { DEFAULT_MAX_BYTES, HARD_MAX_BYTES, inside, SHELL_TIMEOUT_MS }
