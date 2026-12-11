#!/usr/bin/env node
// Unified self-check: privacy scan + manifest + contract shape + encoding hygiene.
//   node scripts/check.mjs            # check current dir
//   node scripts/check.mjs ../plugin
// Exit 0 = pass, 2 = violations found, 1 = usage error.
//
// Complements check-ua.mjs (outbound UA). This one guards the delivery gate:
//   1. no real phone / absolute user path / leaked key in shipped source
//   2. package.json manifest + registry-entry.json package name agree
//   3. index.mjs exports a single factory + a non-function _internal object
//   4. no U+FFFD corruption or stray control chars in source/docs

import { readFileSync, readdirSync, existsSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

const root = resolve(process.argv[2] ?? ".")
const fails = []
const warns = []
const ok = (m) => console.log("  ok   " + m)
const bad = (m) => { fails.push(m); console.log("  FAIL " + m) }
const warn = (m) => { warns.push(m); console.log("  warn " + m) }

const SKIP = new Set(["node_modules", ".git", "dist", "coverage", ".github"])
function walk(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) { if (!SKIP.has(e.name)) walk(join(dir, e.name), out); continue }
    out.push(join(dir, e.name))
  }
  return out
}
const all = walk(root)
const rel = (p) => p.slice(root.length + 1).replace(/\\/g, "/")
const shippedSrc = all.filter((p) => /\.(mjs|cjs|js)$/.test(p) && /(^|\/)(src\/|index\.mjs)/.test(rel(p)) && !/\.test\.|\.spec\./.test(p))
const textFiles = all.filter((p) => /\.(mjs|cjs|js|md|json)$/.test(p) && !/node_modules/.test(p))

console.log("== 1. privacy scan (shipped source) ==")
// Public client constants that are intentionally embedded (HMAC app key/id) are allowlisted.
const ALLOWLIST = [/2thryby66wxi53sk/, /zsak6eadrbawz683wf5r3m2snrwj868r/, /GM3LOOMY/]
const PHONE = /(?<!\d)1[3-9]\d{9}(?!\d)/g
const ABS_USER_PATH = /[A-Za-z]:\\Users\\[^\\\s"']+/g
const LANKEY = /lanKey|Bearer\s+[A-Za-z0-9._-]{24,}/g
let privacyHits = 0
for (const p of shippedSrc) {
  const t = readFileSync(p, "utf8")
  const lines = t.split("\n")
  lines.forEach((l, i) => {
    if (ALLOWLIST.some((re) => re.test(l))) return
    const line = l.replace(/\{\{[^}]*\}\}/g, "").replace(/placeholder:\s*"[^"]*"/g, "") // strip fill-in placeholders & UI example values
    for (const [re, label] of [[PHONE, "phone"], [ABS_USER_PATH, "abs-user-path"], [LANKEY, "key-like"]]) {
      re.lastIndex = 0
      if (re.test(line)) { bad(`${rel(p)}:${i + 1} ${label}: ${l.trim().slice(0, 70)}`); privacyHits++ }
    }
  })
}
if (privacyHits === 0) ok("no phone / abs-user-path / leaked key in shipped source")

console.log("== 2. encoding hygiene (source + docs) ==")
let encHits = 0
for (const p of textFiles) {
  const t = readFileSync(p, "utf8")
  const fffd = (t.match(/\uFFFD+/g) || []).length
  const ctrl = [...t].filter((c) => { const n = c.codePointAt(0); return n < 32 && n !== 9 && n !== 10 && n !== 13 }).length
  if (fffd) { bad(`${rel(p)}: ${fffd} U+FFFD run(s)`); encHits++ }
  if (ctrl) { bad(`${rel(p)}: ${ctrl} stray control char(s)`); encHits++ }
}
if (encHits === 0) ok("no U+FFFD / control chars")

console.log("== 3. manifest ==")
const pkgPath = join(root, "package.json")
if (!existsSync(pkgPath)) bad("package.json missing")
else {
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"))
  if (!pkg.name) bad("package.json name missing"); else ok("name " + pkg.name)
  if (!pkg.version) bad("package.json version missing"); else ok("version " + pkg.version)
  if (!pkg.magpie?.name) warn("magpie.name missing (display name falls back to package name)")
  else ok("magpie.name " + pkg.magpie.name)
  if (!pkg.magpie?.icon) warn("magpie.icon missing")
  const entry = pkg.exports ?? pkg.main
  if (!entry) bad("no exports/main"); else ok("entry " + entry)
  const files = pkg.files ?? []
  if (!files.includes("index.mjs")) warn("files whitelist missing index.mjs")
  if (!files.includes("src")) warn("files whitelist missing src")
  const regPath = join(root, "registry-entry.json")
  if (existsSync(regPath)) {
    const reg = JSON.parse(readFileSync(regPath, "utf8"))
    if (reg.package && reg.package !== pkg.name) bad(`registry-entry package "${reg.package}" != package.json name "${pkg.name}"`)
    else ok("registry-entry package agrees")
  }
}

console.log("== 4. contract shape ==")
const indexPath = join(root, "index.mjs")
if (!existsSync(indexPath)) bad("index.mjs missing")
else {
  const mod = await import(pathToFileURL(indexPath).href)
  const factories = Object.entries(mod).filter(([k, v]) => typeof v === "function" && k !== "_internal")
  if (factories.length === 0) bad("no factory function export")
  else ok("factory export(s): " + factories.map(([k]) => k).join(", "))
  if (mod._internal === undefined) warn("no _internal export")
  else if (typeof mod._internal === "function") bad("_internal must be a non-function object")
  else if (typeof mod._internal !== "object") bad("_internal must be an object")
  else ok("_internal is a non-function object (" + Object.keys(mod._internal).length + " keys)")
}

console.log("")
console.log(`RESULT: ${fails.length} fail, ${warns.length} warn`)
process.exit(fails.length ? 2 : 0)