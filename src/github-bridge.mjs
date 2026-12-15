// Loomy · GitHub 工具桥
//
// 三个显式工具：github_read / github_write / github_push。
// 鉴权用本机 gh CLI 的登录态（gh auth token），全部走 GitHub REST API ——
// 不需要 git 直连（有些网络环境 git push 会被重置，API 却通）。
// github_write 是「读-改-写」单文件提交；github_push 把本地目录里的多个文件
// 一次性提交到指定分支（blobs → tree → commit → ref）。

import { spawn } from "node:child_process"
import { readFile, stat } from "node:fs/promises"
import path from "node:path"

const API = "https://api.github.com"
const TOKEN_TIMEOUT_MS = 15_000
const REQUEST_TIMEOUT_MS = 60_000

function ghToken(signal) {
  return new Promise((resolve, reject) => {
    const child = spawn("gh", ["auth", "token"], { windowsHide: true })
    let out = ""
    let err = ""
    let settled = false
    const finish = (fn, value) => { if (!settled) { settled = true; clearTimeout(timer); signal?.removeEventListener?.("abort", onAbort); fn(value) } }
    const timer = setTimeout(() => { child.kill(); finish(reject, new Error("gh auth token 超时")) }, TOKEN_TIMEOUT_MS)
    const onAbort = () => { child.kill(); finish(reject, new Error("已取消")) }
    if (signal?.aborted) { onAbort(); return }
    signal?.addEventListener?.("abort", onAbort, { once: true })
    child.stdout.on("data", (chunk) => { out += chunk.toString() })
    child.stderr.on("data", (chunk) => { err += chunk.toString() })
    child.on("error", (error) => finish(reject, new Error(`找不到 gh CLI：${error?.message ?? error}。请先安装并 gh auth login`)))
    child.on("close", (code) => {
      const token = out.trim()
      if (code === 0 && token) finish(resolve, token)
      else finish(reject, new Error(`gh auth token 失败（退出码 ${code}）${err.trim() ? `：${err.trim().slice(0, 200)}` : ""}。请先 gh auth login`))
    })
  })
}

async function api(token, method, endpoint, body, signal) {
  const response = await fetch(`${API}${endpoint}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "loomy-github-bridge",
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.any([AbortSignal.timeout(REQUEST_TIMEOUT_MS), ...(signal ? [signal] : [])]),
  })
  const text = await response.text()
  let payload = null
  try { payload = JSON.parse(text) } catch { /* 非 JSON */ }
  if (!response.ok) {
    const message = payload?.message ?? text.slice(0, 200)
    throw new Error(`GitHub ${method} ${endpoint} → ${response.status}：${message}`)
  }
  return payload
}

function repoParts(repo) {
  const raw = String(repo ?? "").trim().replace(/^https:\/\/github\.com\//, "").replace(/\.git$/, "")
  const parts = raw.split("/")
  if (parts.length !== 2 || !parts[0] || !parts[1]) throw new Error("repo 必须是 owner/name 形式")
  return raw
}

function ok(value) { return { ok: true, ...value } }
function fail(error) { return { ok: false, error: String(error?.message ?? error) } }

const REPO_ARG = { type: "string", description: "仓库，owner/name 形式，例如 nircikt/magpie--Loomy。" }
const PATH_ARG = { type: "string", description: "仓库内文件路径，例如 README.md 或 src/index.mjs。" }
const BRANCH_ARG = { type: "string", description: "可选：分支名。默认仓库默认分支。" }

export function createGithubBridgeTools() {
  return {
    github_read: {
      description: "读取 GitHub 仓库里某个文件的内容（UTF-8 文本；二进制自动转 base64）。用本机 gh 登录态鉴权。",
      args: {
        type: "object",
        properties: {
          repo: REPO_ARG,
          path: PATH_ARG,
          branch: BRANCH_ARG,
        },
        required: ["repo", "path"],
        additionalProperties: false,
      },
      async execute(args = {}, ctx = {}) {
        try {
          const repo = repoParts(args.repo)
          const filePath = String(args.path ?? "").replace(/^\/+/, "")
          if (!filePath) throw new Error("path 不能为空")
          const token = await ghToken(ctx?.abort)
          const ref = args.branch ? `?ref=${encodeURIComponent(String(args.branch))}` : ""
          const data = await api(token, "GET", `/repos/${repo}/contents/${filePath.split("/").map(encodeURIComponent).join("/")}${ref}`, undefined, ctx?.abort)
          if (Array.isArray(data)) {
            return ok({ repo, path: filePath, type: "directory", entries: data.map((entry) => ({ name: entry.name, type: entry.type, size: entry.size })) })
          }
          const buffer = Buffer.from(String(data.content ?? ""), "base64")
          const isText = !buffer.includes(0)
          return ok({
            repo,
            path: filePath,
            sha: data.sha,
            size: buffer.length,
            encoding: isText ? "utf8" : "base64",
            content: buffer.toString(isText ? "utf8" : "base64"),
          })
        } catch (error) {
          return fail(error)
        }
      },
    },

    github_write: {
      description: "创建或更新 GitHub 仓库里的单个文件并直接提交推送（Contents API，自动带旧文件 sha）。",
      args: {
        type: "object",
        properties: {
          repo: REPO_ARG,
          path: PATH_ARG,
          content: { type: "string", description: "新的完整文件内容（UTF-8）。" },
          message: { type: "string", description: "提交信息。" },
          branch: BRANCH_ARG,
        },
        required: ["repo", "path", "content", "message"],
        additionalProperties: false,
      },
      async execute(args = {}, ctx = {}) {
        try {
          const repo = repoParts(args.repo)
          const filePath = String(args.path ?? "").replace(/^\/+/, "")
          if (!filePath) throw new Error("path 不能为空")
          if (typeof args.content !== "string") throw new Error("content 必须是字符串")
          const message = String(args.message ?? "").trim()
          if (!message) throw new Error("message 不能为空")
          const token = await ghToken(ctx?.abort)
          const encodedPath = filePath.split("/").map(encodeURIComponent).join("/")
          const branch = args.branch ? String(args.branch) : undefined
          const refQuery = branch ? `?ref=${encodeURIComponent(branch)}` : ""
          let oldSha
          try {
            const existing = await api(token, "GET", `/repos/${repo}/contents/${encodedPath}${refQuery}`, undefined, ctx?.abort)
            if (!Array.isArray(existing)) oldSha = existing.sha
          } catch (error) {
            if (!/→ 404/.test(String(error?.message ?? ""))) throw error
          }
          const result = await api(token, "PUT", `/repos/${repo}/contents/${encodedPath}`, {
            message,
            content: Buffer.from(args.content, "utf8").toString("base64"),
            ...(oldSha ? { sha: oldSha } : {}),
            ...(branch ? { branch } : {}),
          }, ctx?.abort)
          return ok({ repo, path: filePath, commit: result?.commit?.sha ?? null, url: result?.content?.html_url ?? null })
        } catch (error) {
          return fail(error)
        }
      },
    },

    github_push: {
      description: "把本地目录里的多个文件一次性提交推送到 GitHub 仓库分支（Git Data API：blobs→tree→commit→ref）。files 是相对仓库根的路径数组，内容从 local_dir 下同名路径读取。",
      args: {
        type: "object",
        properties: {
          repo: REPO_ARG,
          local_dir: { type: "string", description: "本地目录绝对路径，files 里的路径相对它解析。" },
          files: { type: "array", items: { type: "string" }, description: "要推送的文件路径列表（相对仓库根，同时也是 local_dir 下的相对路径）。" },
          message: { type: "string", description: "提交信息。" },
          branch: BRANCH_ARG,
        },
        required: ["repo", "local_dir", "files", "message"],
        additionalProperties: false,
      },
      async execute(args = {}, ctx = {}) {
        try {
          const repo = repoParts(args.repo)
          const localDir = path.resolve(String(args.local_dir ?? "").trim())
          const info = await stat(localDir).catch(() => null)
          if (!info?.isDirectory()) throw new Error(`local_dir 不是目录：${localDir}`)
          const files = Array.isArray(args.files) ? args.files.map((entry) => String(entry).replace(/\\/g, "/").replace(/^\/+/, "")) : []
          if (!files.length) throw new Error("files 不能为空")
          const message = String(args.message ?? "").trim()
          if (!message) throw new Error("message 不能为空")
          const token = await ghToken(ctx?.abort)

          const repoInfo = await api(token, "GET", `/repos/${repo}`, undefined, ctx?.abort)
          const branch = args.branch ? String(args.branch) : repoInfo.default_branch
          const head = await api(token, "GET", `/repos/${repo}/git/ref/heads/${encodeURIComponent(branch)}`, undefined, ctx?.abort)
          const parentSha = head.object.sha
          const parentCommit = await api(token, "GET", `/repos/${repo}/git/commits/${parentSha}`, undefined, ctx?.abort)

          const tree = []
          for (const filePath of files) {
            const full = path.resolve(localDir, filePath)
            const relative = path.relative(localDir, full)
            if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error(`文件越界：${filePath}`)
            const buffer = await readFile(full)
            const blob = await api(token, "POST", `/repos/${repo}/git/blobs`, {
              content: buffer.toString("base64"),
              encoding: "base64",
            }, ctx?.abort)
            tree.push({ path: filePath, mode: "100644", type: "blob", sha: blob.sha })
          }
          const newTree = await api(token, "POST", `/repos/${repo}/git/trees`, {
            base_tree: parentCommit.tree.sha,
            tree,
          }, ctx?.abort)
          const commit = await api(token, "POST", `/repos/${repo}/git/commits`, {
            message,
            tree: newTree.sha,
            parents: [parentSha],
          }, ctx?.abort)
          await api(token, "PATCH", `/repos/${repo}/git/refs/heads/${encodeURIComponent(branch)}`, {
            sha: commit.sha,
            force: false,
          }, ctx?.abort)
          return ok({ repo, branch, commit: commit.sha, files: files.length, url: `https://github.com/${repo}/commit/${commit.sha}` })
        } catch (error) {
          return fail(error)
        }
      },
    },
  }
}
