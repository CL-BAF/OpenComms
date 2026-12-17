/** Keep installer writes within the selected project and distinguish generated files from operator edits. */
import { createHash, randomUUID } from "node:crypto"
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { dirname, join, resolve } from "node:path"
import { createPrivateFile } from "../core/atomic-file.js"

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
const maxInstallerBytes = 32 * 1024 * 1024

/** Never follow a symlink/junction, use a device/stream, or replace another file through a hardlink. */
function checkedPath(projectDir: string, relativePath: string, createParents: boolean, directory = false): string {
  const parts = relativePath.split(/[\\/]/)
  if (
    parts.some(
      (part) =>
        !part ||
        part === "." ||
        part === ".." ||
        /[:"<>|?*\x00-\x1f]|[. ]$/.test(part) ||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part),
    )
  ) {
    throw new Error(`Unsafe project-relative path: ${relativePath}`)
  }
  let current = resolve(projectDir)
  if (!lstatSync(current).isDirectory()) throw new Error("Select an existing project directory without symlinks.")
  for (const [index, part] of parts.entries()) {
    current = join(current, part)
    const file = !directory && index === parts.length - 1
    let stats = lstatSync(current, { throwIfNoEntry: false })
    if (!stats && !file && createParents) {
      try {
        mkdirSync(current, { mode: 0o700 })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      }
      stats = lstatSync(current)
    }
    if (stats && (file ? !stats.isFile() || stats.nlink !== 1 : !stats.isDirectory())) {
      throw new Error(`Unsafe project path ${relativePath}. Refusing links and non-regular files.`)
    }
  }
  return current
}

export function projectFile(projectDir: string, relativePath: string): string {
  return checkedPath(projectDir, relativePath, false)
}

export function readProjectFile(projectDir: string, relativePath: string): string | null {
  const path = projectFile(projectDir, relativePath)
  const stats = lstatSync(path, { throwIfNoEntry: false })
  if (!stats) return null
  if (stats.size > maxInstallerBytes) throw new Error(`Installer file exceeds 32 MiB: ${relativePath}`)
  return utf8.decode(readFileSync(path))
}

function assertCurrent(projectDir: string, relativePath: string, expected: string | null): void {
  if (readProjectFile(projectDir, relativePath) !== expected) {
    throw new Error(`${relativePath} changed during installation. Review it and retry.`)
  }
}

/** Stage on the same filesystem, then publish. An absent target must still be absent at creation. */
export function writeProjectFile(
  projectDir: string,
  relativePath: string,
  contents: string,
  expected?: string | null,
): boolean {
  const before = readProjectFile(projectDir, relativePath)
  if (expected !== undefined && before !== expected) {
    throw new Error(`${relativePath} changed during installation. Review it and retry.`)
  }
  if (before === contents) return false
  if (Buffer.byteLength(contents) > maxInstallerBytes) throw new Error(`Installer file exceeds 32 MiB: ${relativePath}`)
  const dest = checkedPath(projectDir, relativePath, true)
  if (before === null) {
    if (!createPrivateFile(dest, contents))
      throw new Error(`${relativePath} appeared during installation. Review it and retry.`)
    return true
  }
  // Existing host configs keep their permission bits and are rechecked after staging.
  const temp = join(dirname(dest), `.opencomms-${randomUUID()}.tmp`)
  const fd = openSync(temp, "wx", lstatSync(dest).mode & 0o777)
  let published = false
  try {
    try {
      writeFileSync(fd, contents, "utf8")
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    assertCurrent(projectDir, relativePath, before)
    renameSync(temp, dest)
    published = true
  } finally {
    if (!published) unlinkSync(temp)
  }
  return true
}

export function removeProjectFile(projectDir: string, relativePath: string, expected: string): boolean {
  if (readProjectFile(projectDir, relativePath) === null) return false
  assertCurrent(projectDir, relativePath, expected)
  unlinkSync(projectFile(projectDir, relativePath))
  return true
}

export interface ProjectFileChange {
  path: string
  before: string | null
  after: string | null
}

/** Adapter reports list user-facing artifacts, excluding internal receipts and recovery metadata. */
export function isIntegrationArtifact(path: string): boolean {
  return (
    !path.startsWith(".opencomms/owned-files/") &&
    path !== ".opencomms/integration.json" &&
    !path.startsWith(".opencomms/integration.rejected.")
  )
}

/** Validate every input first. Undo completed changes on I/O failure while preserving concurrent edits. */
export function applyProjectChanges(projectDir: string, changes: ProjectFileChange[]): string[] {
  for (const change of changes) assertCurrent(projectDir, change.path, change.before)
  // A marker is evidence that every artifact and ownership receipt has been published.
  const ordered = changes
    .filter((change) => change.path !== ".opencomms/integration.json")
    .concat(changes.filter((change) => change.path === ".opencomms/integration.json"))
  const written: ProjectFileChange[] = []
  const apply = (path: string, before: string | null, after: string | null) => {
    if (after === null) {
      if (before !== null && !removeProjectFile(projectDir, path, before))
        throw new Error(`${path} disappeared during removal.`)
    } else writeProjectFile(projectDir, path, after, before)
  }
  try {
    for (const change of ordered) {
      if (change.before === change.after) continue
      apply(change.path, change.before, change.after)
      written.push(change)
    }
  } catch (error) {
    const failed = []
    for (const change of written.reverse()) {
      try {
        apply(change.path, change.after, change.before)
      } catch {
        failed.push(change.path)
      }
    }
    if (failed.length)
      throw new Error(`Installation interrupted. Inspect these files before retrying: ${failed.join(", ")}`, {
        cause: error,
      })
    throw error
  }
  return written.map((change) => change.path)
}

const digest = (value: string): string => createHash("sha256").update(value).digest("hex")

/**
 * Only the caller's fixed allowlist supplies paths. A receipt never supplies
 * paths, executable content, or permission to touch anything else. It records
 * the previous build's hashes for upgrades, not a trusted release signature.
 */
export function prepareOwnedFiles(projectDir: string, owner: string, files: Record<string, string>) {
  if (!/^[a-z][a-z0-9-]*$/.test(owner)) throw new Error("Invalid file owner.")
  const receipt = `.opencomms/owned-files/${owner}.json`
  const raw = readProjectFile(projectDir, receipt)
  const previous: Record<string, string> = Object.create(null)
  let variant: string | undefined
  if (raw !== null) {
    try {
      const saved = JSON.parse(raw)
      if (
        saved?.schema !== 1 ||
        saved.owner !== owner ||
        !saved.files ||
        typeof saved.files !== "object" ||
        Array.isArray(saved.files) ||
        Object.keys(saved.files).length !== Object.keys(files).length
      )
        throw new Error()
      if (saved.variant !== undefined && (typeof saved.variant !== "string" || !/^[a-z-]{1,32}$/.test(saved.variant)))
        throw new Error()
      variant = saved.variant
      for (const path of Object.keys(files)) {
        const hash = saved.files[path]
        if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) throw new Error()
        previous[path] = hash
      }
    } catch {
      throw new Error(`Invalid ownership record ${receipt}. Restore it from backup or compare files manually.`)
    }
  }

  const missing: string[] = []
  const modified: string[] = []
  const outdated: string[] = []
  const hashes: Record<string, string> = Object.create(null)
  const changes = Object.entries(files).map(([path, after]) => {
    const before = readProjectFile(projectDir, path)
    hashes[path] = digest(after)
    if (before === null) missing.push(path)
    else if (before !== after) {
      if (digest(before) === previous[path]) outdated.push(path)
      else modified.push(path)
    }
    return { path, before, after }
  })
  const plan = (remove: boolean, extra: ProjectFileChange[], nextVariant?: string): ProjectFileChange[] => {
    if (nextVariant !== undefined && !/^[a-z-]{1,32}$/.test(nextVariant))
      throw new Error("Invalid installation variant.")
    if (modified.length)
      throw new Error(
        `Foreign or edited files preserved: ${modified.join(", ")}. Move them aside or restore the original build before retrying.`,
      )
    const artifacts = remove ? changes.map((change) => ({ ...change, after: null })) : changes
    const after = remove
      ? null
      : JSON.stringify({ schema: 1, owner, variant: nextVariant, files: hashes }, null, 2) + "\n"
    return [...(remove ? [...extra, ...artifacts] : [...artifacts, ...extra]), { path: receipt, before: raw, after }]
  }
  const commit = (changes: ProjectFileChange[]) =>
    applyProjectChanges(projectDir, changes).filter(isIntegrationArtifact)
  return {
    modified,
    missing,
    outdated,
    recorded: raw !== null,
    variant,
    installChanges: (nextVariant = variant) => plan(false, [], nextVariant),
    uninstallChanges: () => plan(true, []),
    install: (extra: ProjectFileChange[] = [], nextVariant = variant) => commit(plan(false, extra, nextVariant)),
    uninstall: (extra: ProjectFileChange[] = []) => commit(plan(true, extra)),
  }
}

/** A non-recursive removal leaves every unknown file and directory in place. */
export function removeEmptyDirectory(projectDir: string, relativePath: string): boolean {
  const path = checkedPath(projectDir, relativePath, false, true)
  try {
    rmdirSync(path)
    return true
  } catch (error) {
    if (["ENOENT", "ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) return false
    throw error
  }
}

interface Token {
  text: string
  start: number
  end: number
  depth: number
}

/** Mask comments without changing source offsets. JSON.parse still validates the entire document. */
export function stripJsoncComments(raw: string): string {
  return raw.replace(/"(?:[^"\\]|\\[\s\S])*"|\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)/g, (match) => {
    if (match.startsWith('"')) return match
    if (match.startsWith("/*") && (match.length < 4 || !match.endsWith("*/"))) {
      throw new Error("Unterminated JSONC comment.")
    }
    return match.replace(/[^\n\r]/g, " ")
  })
}

export function parseJsonDocument(raw: string, file: string, jsonc = false) {
  if (Buffer.byteLength(raw) > 4 * 1024 * 1024) throw new Error(`${file} exceeds the 4 MiB configuration edit limit.`)
  const masked = (jsonc ? stripJsoncComments(raw) : raw).replace(/^\uFEFF/, " ")
  // Strings stay opaque. Token positions allow edits to just the OpenComms entry,
  // without converting URLs, number literals, comments or nested plugin options.
  const tokens: Token[] = []
  let depth = 0
  for (const match of masked.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[a-zA-Z0-9.+-]+|[^\s]/g)) {
    if (tokens.length >= 100_000) throw new Error(`${file} is too complex to edit safely.`)
    const text = match[0]
    if (text === "}" || text === "]") depth--
    tokens.push({ text, start: match.index, end: match.index + text.length, depth })
    if (text === "{" || text === "[") depth++
  }
  const trailing = jsonc
    ? tokens.filter((token, index) => {
        if (token.text !== ",") return false
        const next = tokens[index + 1]?.text
        const prev = tokens[index - 1]?.text
        return (next === "}" || next === "]") && prev !== "," && prev !== "{" && prev !== "["
      })
    : []
  let text = masked
  if (trailing.length) {
    const chunks = []
    let start = 0
    for (const token of trailing) {
      chunks.push(masked.slice(start, token.start), " ")
      start = token.end
    }
    text = chunks.join("") + masked.slice(start)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error(`Could not parse ${file}. Fix its syntax and retry.`)
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${file} must contain an object.`)
  const keys: Set<string>[] = []
  for (const [index, token] of tokens.entries()) {
    if (token.depth > 128) throw new Error(`${file} is too nested to edit safely.`)
    if (token.text === "{") keys.push(new Set())
    else if (token.text === "}") keys.pop()
    else if (tokens[index + 1]?.text === ":") {
      const name = JSON.parse(token.text)
      const seen = keys.at(-1)!
      if (seen.has(name)) throw new Error(`Duplicate JSON keys in ${file}. Resolve them before installing.`)
      seen.add(name)
    }
  }
  return { parsed: parsed as Record<string, unknown>, tokens }
}

/** Strict JSON for host files that are reserialized. Refuse numbers that would change on write. */
export function parseProjectJson(raw: string, file: string): Record<string, unknown> {
  const { parsed, tokens } = parseJsonDocument(raw, file)
  for (const token of tokens) {
    if (/^[-0-9]/.test(token.text) && JSON.stringify(Number(token.text)) !== token.text) {
      throw new Error(`Numeric formatting in ${file} would change on write. Review those settings manually.`)
    }
  }
  return parsed
}
