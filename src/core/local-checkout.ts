/** Shared local Git boundary for the orchestrator and the native runtime. */
import { privateProfilePath, workspaceProfiles } from "./profile.js"
import { PROJECT_STATE_DIRS, STATE_DIR } from "./types.js"
import { execFile, execFileSync } from "node:child_process"
import {
  accessSync,
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  opendirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs"
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { promisify } from "node:util"
import { setImmediate as yieldToRuntime } from "node:timers/promises"

const execute = promisify(execFile)
export const objectId = (id: string) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id)
const filters = ["--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--ignore-submodules=all"]
const excludedState = PROJECT_STATE_DIRS.flatMap((dir) => [
  ":(exclude,icase,glob)**/" + dir,
  ":(exclude,icase,glob)**/" + dir + "/**",
])
function excludedPaths(root: string) {
  const profiles = workspaceProfiles(root)
  if (profiles.includes("")) throw new WorkspaceIssue("The OpenComms profile cannot be inspected as a project.")
  return [...excludedState, ...profiles.map((path) => ":(top,icase,exclude,literal)" + path)]
}
const internal = (name: string) => name.toLowerCase() === ".git" || PROJECT_STATE_DIRS.includes(name.toLowerCase())
const rootError = "Select the exact Git repository root or a verified linked checkout."
const metadataError =
  "Unsafe or unrelated Git metadata. Check the selected root, local includes and worktree registration."
const readError =
  "Git inspection failed or exceeded its limits. Check the repository, permissions and local Git installation."
const createError =
  "Git could not verify isolated creation. Inspect the selected root, HEAD and retained worktree before retrying."

export class WorkspaceIssue extends Error {
  constructor(
    message: string,
    readonly code: "unsupported" | "temporarily_unavailable" = "unsupported",
  ) {
    super(message)
  }
}

const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false })
const canonical = (path: string) => realpathSync.native(resolve(path))
const inside = (root: string, file: string) => {
  const path = relative(root, file)
  return path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path)
}

function nativeFile(path: string): boolean {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
  try {
    const header = Buffer.alloc(4)
    if (readSync(fd, header, 0, 4, 0) !== 4) return false
    if (process.platform === "win32") return /\.exe$/i.test(path) && header.subarray(0, 2).toString("ascii") === "MZ"
    return ["7f454c46", "feedface", "cefaedfe", "feedfacf", "cffaedfe", "cafebabe", "cafebabf"].includes(
      header.toString("hex"),
    )
  } finally {
    closeSync(fd)
  }
}
function executable(root: string, common: string): string {
  const windows = process.platform === "win32"
  const project = (path: string) => inside(root, path) || inside(dirname(common), path)
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(directory) || project(directory) || (windows && !/^[a-z]:[\\/]/i.test(directory))) continue
    try {
      const candidate = canonical(join(directory, windows ? "git.exe" : "git"))
      if (project(candidate) || !statSync(candidate).isFile() || !nativeFile(candidate)) continue
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      /* Continue past absent entries. Never search the project or cwd. */
    }
  }
  throw new WorkspaceIssue("Install Git on an absolute PATH outside the selected project.", "temporarily_unavailable")
}

function gitEnvironment(binary: string, root: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: dirname(binary),
    LANG: "C",
    LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    // Do not discover an enclosing project if this checkout becomes incomplete.
    GIT_CEILING_DIRECTORIES: dirname(root),
    GIT_ATTR_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "",
    GIT_NO_LAZY_FETCH: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_PAGER: "",
    GIT_LFS_SKIP_SMUDGE: "1",
  }
  for (const key of ["SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR"]) {
    if (process.env[key]) env[key] = process.env[key]
  }
  return env
}

interface Metadata {
  root: string
  common: string
  directory: string
  binary: string
  env: NodeJS.ProcessEnv
  configs: string[]
}
export interface LocalCheckout extends Metadata {
  disabledFilters: number
}

function pointer(path: string, base: string, gitfile = false): string {
  const file = stat(path)
  if (!file?.isFile() || file.size > 8192 || file.nlink !== 1) throw new WorkspaceIssue(metadataError)
  let value = readFileSync(path, "utf8").replace(/\r?\n$/, "")
  if (gitfile) {
    if (!value.startsWith("gitdir: ")) throw new WorkspaceIssue(metadataError)
    value = value.slice(8)
  }
  if (!value || /[\u0000-\u001f]|^[\\/]{2}/.test(value)) throw new WorkspaceIssue(metadataError)
  return resolve(base, value)
}

/** Validate the backlink before consulting the configuration or any refs. */
function metadata(project: string, expectedCommon?: string): Metadata {
  const root = canonical(project)
  const dotgit = join(root, ".git")
  const info = stat(dotgit)
  if (!info) throw new WorkspaceIssue(rootError)
  let directory = dotgit
  let common = dotgit
  if (!info.isDirectory()) {
    directory = pointer(dotgit, root, true)
    common = dirname(dirname(directory))
    if (expectedCommon && common !== expectedCommon) throw new WorkspaceIssue(metadataError)
    if (
      basename(common) !== ".git" ||
      basename(dirname(directory)) !== "worktrees" ||
      !stat(directory)?.isDirectory() ||
      canonical(directory) !== directory ||
      pointer(join(directory, "gitdir"), directory) !== dotgit ||
      pointer(join(directory, "commondir"), directory) !== common
    )
      throw new WorkspaceIssue(metadataError)
  } else if (expectedCommon || stat(join(directory, "commondir"))) throw new WorkspaceIssue(metadataError)
  for (const path of [common, join(common, "objects"), join(common, "refs")])
    if (!stat(path)?.isDirectory()) throw new WorkspaceIssue(metadataError)
  const objectInfo = stat(join(common, "objects", "info"))
  if (objectInfo && !objectInfo.isDirectory()) throw new WorkspaceIssue(metadataError)
  if (stat(join(common, "objects", "info", "alternates"))) throw new WorkspaceIssue(metadataError)
  if (!stat(join(directory, "HEAD"))?.isFile()) throw new WorkspaceIssue(metadataError)
  for (const path of [join(directory, "index"), join(common, "packed-refs")]) {
    const current = stat(path)
    if (current && !current.isFile()) throw new WorkspaceIssue(metadataError)
  }
  const configs = [join(common, "config"), join(directory, "config.worktree")].filter((path) => {
    const current = stat(path)
    if (!current) return false
    if (!current.isFile() || current.size > 1_048_576 || current.nlink !== 1) throw new WorkspaceIssue(metadataError)
    return true
  })
  const binary = executable(root, common)
  return { root, common, directory, binary, env: gitEnvironment(binary, root), configs }
}

function gitArgs(repo: Metadata, args: string[]) {
  // A regular file is never a hooks directory. Command-line overrides also
  // apply to Git's own checkout subprocess during worktree creation.
  return [
    "--no-pager",
    "--no-optional-locks",
    "-c",
    "core.hooksPath=" + repo.binary,
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.untrackedCache=false",
    // A plain diff can still refresh the on-disk index with optional locks off.
    "-c",
    "diff.autoRefreshIndex=false",
    "-c",
    "core.pager=",
    "-c",
    "core.attributesFile=/dev/null",
    "-c",
    "core.excludesFile=/dev/null",
    "-c",
    "submodule.recurse=false",
    "-c",
    "status.submoduleSummary=false",
    "-c",
    "status.showStash=false",
    "-c",
    "maintenance.auto=false",
    "-c",
    "gc.auto=0",
    "-c",
    "credential.helper=",
    "-c",
    "protocol.allow=never",
    "-c",
    "log.showSignature=false",
    ...args,
  ]
}

function configArgs(path: string) {
  return ["config", "--no-includes", "--file", path, "--null", "--name-only", "--list"]
}

// This query runs next to the pinned Git binary, never in the project. Only
// this process sees host config. Do not pass its environment to a checkout.
const endingArgs = ["config", "--no-includes", "--show-scope", "--null", "--get-regexp", "^core\\.(autocrlf|eol)$"]
function endingSource(repo: Metadata): Metadata {
  const env: NodeJS.ProcessEnv = { ...repo.env, GIT_CEILING_DIRECTORIES: dirname(dirname(repo.binary)) }
  if (!process.env.GIT_CONFIG_NOSYSTEM || process.env.GIT_CONFIG_NOSYSTEM === "0") delete env.GIT_CONFIG_NOSYSTEM
  const home = process.env.HOME || process.env.USERPROFILE
  if (home && !process.env.GIT_CONFIG_GLOBAL) {
    const xdg = process.env.XDG_CONFIG_HOME || join(home, ".config")
    const safe = (file: string) => {
      if (!isAbsolute(file) || /^[\\/]{2}/.test(file)) return false
      const info = stat(file)
      if (!info) return true
      if (!info.isFile() || info.nlink !== 1 || info.size > 1_048_576) return false
      const path = canonical(file)
      return !inside(repo.root, path) && !inside(dirname(repo.common), path)
    }
    try {
      if (safe(join(home, ".gitconfig")) && safe(join(xdg, "git", "config"))) {
        delete env.GIT_CONFIG_GLOBAL
        env.HOME = home
        env.XDG_CONFIG_HOME = xdg
      }
    } catch {
      // Unreadable user configuration is optional. Keep the isolated default.
    }
  }
  return { ...repo, env }
}

// With --null --show-scope each pair is scope NUL key [LF value] NUL.
// Keep only fixed values, in Git's order. A bare boolean key means true.
function lineEndings(output: string): Map<string, string> {
  const values = new Map<string, string>()
  const fields = output.split("\0")
  for (let i = 0; i + 1 < fields.length; i += 2) {
    if (fields[i] !== "system" && fields[i] !== "global") continue
    const entry = fields[i + 1]!
    const at = entry.indexOf("\n")
    const key = (at < 0 ? entry : entry.slice(0, at)).toLowerCase()
    const value = at < 0 ? "true" : entry.slice(at + 1).toLowerCase()
    values.delete(key)
    if (key === "core.eol" && ["lf", "crlf", "native"].includes(value)) values.set(key, value)
    if (key === "core.autocrlf") {
      if (["true", "yes", "on", "1"].includes(value)) values.set(key, "true")
      if (["false", "no", "off", "0", ""].includes(value)) values.set(key, "false")
      if (value === "input") values.set(key, value)
    }
  }
  return values
}

/** Older Git releases can treat core.fsmonitor=false as a hook pathname. */
function checkVersion(value: string): void {
  const match = /^git version (\d+)\.(\d+)\./.exec(value)
  if (!match || Number(match[1]) < 2 || (Number(match[1]) === 2 && Number(match[2]) < 36))
    throw new WorkspaceIssue("Git 2.36 or newer is required to disable external filesystem monitors safely.")
}

/** Never run external clean/smudge/process helpers to compute status or populate a managed checkout. */
function checked(repo: Metadata, configs: string[], endings: string): LocalCheckout {
  const inherited = lineEndings(endings)
  const drivers = new Set<string>()
  for (const data of configs) {
    for (const key of data.split("\0")) {
      if (!key) continue
      // Command overrides take priority over both local and worktree config.
      // Leave the key entirely to Git if the checkout sets it.
      inherited.delete(key.toLowerCase())
      if (/^(?:include|includeif)\.|^core\.worktree$|^extensions\.partialclone$|^remote\..*\.promisor$/i.test(key))
        throw new WorkspaceIssue(metadataError)
      if (!/^filter\./i.test(key)) continue
      const driver = /^filter\.([a-z0-9_.-]{1,64})\.[a-z0-9-]+$/i.exec(key)?.[1]
      if (!driver || drivers.size >= 32) throw new WorkspaceIssue(metadataError)
      drivers.add(driver)
    }
  }
  let i = 0
  for (const driver of drivers) {
    for (const setting of ["clean", "smudge", "process", "required"]) {
      repo.env["GIT_CONFIG_KEY_" + i] = "filter." + driver + "." + setting
      repo.env["GIT_CONFIG_VALUE_" + i] = setting === "required" ? "false" : ""
      i++
    }
  }
  for (const [key, value] of inherited) {
    repo.env["GIT_CONFIG_KEY_" + i] = key
    repo.env["GIT_CONFIG_VALUE_" + i] = value
    i++
  }
  repo.env.GIT_CONFIG_COUNT = String(i)
  return { ...repo, disabledFilters: drivers.size }
}

function options(repo: Metadata, timeout: number, config = false) {
  return {
    cwd: config ? dirname(repo.binary) : repo.root,
    env: repo.env,
    windowsHide: true,
    shell: false as const,
    encoding: "utf8" as const,
    timeout,
    maxBuffer: 2 * 1024 * 1024,
  }
}
async function readGitBytes(repo: Metadata, args: string[], deadline: number, config = false): Promise<Buffer> {
  const timeout = Math.min(5000, deadline - Date.now())
  if (timeout <= 0) throw new WorkspaceIssue(readError, "temporarily_unavailable")
  try {
    const { stdout } = await execute(repo.binary, gitArgs(repo, args), {
      ...options(repo, timeout, config),
      encoding: "buffer",
    })
    return stdout
  } catch {
    throw new WorkspaceIssue(readError, "temporarily_unavailable")
  }
}
async function readGit(repo: Metadata, args: string[], deadline: number, config = false): Promise<string> {
  return (await readGitBytes(repo, args, deadline, config)).toString("utf8")
}
function syncGit(repo: Metadata, args: string[], config = false): string {
  try {
    return execFileSync(repo.binary, gitArgs(repo, args), {
      ...options(repo, config ? 3000 : 30_000, config),
      stdio: ["ignore", "pipe", "pipe"],
    })
  } catch {
    throw new WorkspaceIssue(createError, "temporarily_unavailable")
  }
}

export async function inspectCheckout(
  project: string,
  deadline: number,
  expectedCommon?: string,
): Promise<LocalCheckout> {
  const repo = metadata(project, expectedCommon)
  checkVersion(await readGit(repo, ["version"], deadline, true))
  const [configs, endings] = await Promise.all([
    Promise.all(repo.configs.map((path) => readGit(repo, configArgs(path), deadline, true))),
    readGit(endingSource(repo), endingArgs, deadline, true).catch(() => ""),
  ])
  const result = checked(repo, configs, endings)
  const top = await readGit(result, ["rev-parse", "--show-toplevel"], deadline)
  if (canonical(top.replace(/\r?\n$/, "")) !== repo.root) throw new WorkspaceIssue(rootError)
  return result
}

type Observation =
  | { kind: "status" | "staged" | "unstaged" }
  | { kind: "history" | "commit"; head: string }
  | { kind: "base" | "paths"; head: string; other: string }

/** Fixed operations only. Object IDs are sourced from this checkout's own Git responses. */
export function queryCheckout(repo: LocalCheckout, query: Observation, deadline: number): Promise<string> {
  if (("head" in query && !objectId(query.head)) || ("other" in query && !objectId(query.other)))
    throw new WorkspaceIssue(metadataError)
  const run = (args: string[]) => readGit(repo, args, deadline)
  const selectedPaths = ["--", ".", ...excludedPaths(repo.root)]
  switch (query.kind) {
    case "status":
      return run([
        "status",
        "--porcelain=v2",
        "--branch",
        "-z",
        "--no-ahead-behind",
        "--no-renames",
        "--untracked-files=all",
        "--ignore-submodules=all",
        ...selectedPaths,
      ])
    case "staged":
    case "unstaged":
      return run([
        "diff",
        ...(query.kind === "staged" ? ["--cached"] : []),
        ...filters,
        "--numstat",
        "-z",
        ...selectedPaths,
      ])
    case "history":
      return run(["rev-list", "--max-count=256", query.head, "--"])
    case "commit":
      return run([
        "diff-tree",
        "--root",
        "-r",
        "--no-commit-id",
        "--diff-merges=first-parent",
        ...filters,
        "--numstat",
        "-z",
        query.head,
        ...selectedPaths,
      ])
    case "base":
      return run(["merge-base", "--all", query.head, query.other])
    case "paths":
      return run(["diff", ...filters, "--name-only", "-z", query.head, query.other, ...selectedPaths])
  }
}

/** Keep the patch as bytes through hashing. Git can include non-UTF-8 source. */
export function queryPatch(repo: LocalCheckout, scope: "staged" | "unstaged", deadline: number): Promise<Buffer> {
  return readGitBytes(
    repo,
    [
      "diff",
      ...(scope === "staged" ? ["--cached"] : []),
      ...filters,
      "--numstat",
      "-z",
      "--patch",
      "--unified=0",
      "--full-index",
      "--",
      ".",
      ...excludedPaths(repo.root),
    ],
    deadline,
  )
}

// A Git pathspec is not a filesystem boundary. In particular, Git for Windows
// can follow a junction to a different tree when refreshing a tracked path.
const unsafeTree =
  "Git cannot verify this selection. Check for links or special files, or request a permitted single-file diff."

// Git's icase matching can miss non-ASCII case changes. Broaden only the
// name lookup, preserving path depth. Never use this selector for a patch.
function candidateSpec(path: string) {
  return /[^\x00-\x7f]/.test(path)
    ? ":(top,icase,glob)" + path.normalize("NFC").replace(/[^a-zA-Z0-9_./-]+/g, "*")
    : ":(icase,literal)" + path
}
const folded = (name: string) => name.normalize("NFC").toUpperCase()
const namesText = (bytes: Buffer) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)

/** A missing or ambiguous answer means we still walk the directory. */
async function ignoredTrees(repo: LocalCheckout, names: string[], deadline: number): Promise<Set<string>> {
  try {
    // Prefix with ./ to avoid leading pathspec magic. Require the exact
    // echo of a directory, including its slash. Quoted names stay in scope.
    const paths = names.map((name) => "./" + name + "/")
    const output = await readGitBytes(repo, ["-c", "core.quotepath=off", "check-ignore", "--", ...paths], deadline)
    const reported = new Set(namesText(output).split("\n"))
    const candidates = names.filter((_, i) => reported.has(paths[i]!))
    if (!candidates.length) return new Set()
    const specs = candidates.flatMap((name) => {
      const spec = candidateSpec(name)
      return spec.startsWith(":(top,icase,glob)") ? [spec, spec + "/**"] : [spec]
    })
    const index = await readGitBytes(repo, ["ls-files", "--cached", "--full-name", "-z", "--", ...specs], deadline)
    const tracked = namesText(index).split("\0").map(folded)
    return new Set(
      candidates.filter((name) => {
        const key = folded(name)
        return !tracked.some((file) => file === key || file.startsWith(key + "/"))
      }),
    )
  } catch {
    return new Set()
  }
}

/** Never open file content. Fail the complete read on a link, uncertainty,
 * cancellation or limit. A narrow diff does not walk unrelated subtrees. */
async function checkWorkspaceSelection(
  repo: LocalCheckout,
  path: string,
  singleFile: boolean,
  deadline: number,
  signal?: AbortSignal,
) {
  const guard = () => {
    if (signal?.aborted || Date.now() >= deadline) throw new WorkspaceIssue(readError, "temporarily_unavailable")
  }
  const inspect = (file: string) => {
    const entry = stat(file)
    if (entry && !(entry.isDirectory() || (entry.isFile() && entry.nlink === 1))) throw new WorkspaceIssue(unsafeTree)
    return entry
  }
  guard()
  if (!inspect(repo.root)?.isDirectory() || canonical(repo.root) !== repo.root) throw new WorkspaceIssue(unsafeTree)
  const profiles = workspaceProfiles(repo.root)
  if (privateProfilePath(profiles, path)) throw new WorkspaceIssue(unsafeTree)
  let current = repo.root
  for (const part of path === "." ? [] : path.split("/")) {
    if (!part || part === "." || part === ".." || part.includes("\\") || internal(part))
      throw new WorkspaceIssue(unsafeTree)
    current = join(current, part)
    if (!inside(repo.root, current)) throw new WorkspaceIssue(unsafeTree)
    if (!inspect(current)) {
      if (singleFile) throw new WorkspaceIssue(unsafeTree)
      return // a deleted tracked file or directory
    }
  }
  if (singleFile) {
    if (!inspect(current)?.isFile()) throw new WorkspaceIssue(unsafeTree)
    return
  }
  if (!inspect(current)?.isDirectory()) return
  let entries = 0
  const dirs = [current]
  const pending: string[] = []
  let chars = 0
  const flush = async () => {
    guard()
    const ignored = await ignoredTrees(repo, pending, deadline)
    guard()
    for (const name of pending) if (!ignored.has(name)) dirs.push(join(repo.root, name))
    pending.length = chars = 0
  }
  while (dirs.length || pending.length) {
    guard()
    if (!dirs.length) await flush()
    if (!dirs.length) break
    const dir = dirs.pop()!
    if (!inspect(dir)?.isDirectory() || canonical(dir) !== dir) throw new WorkspaceIssue(unsafeTree)
    const stream = opendirSync(dir, { bufferSize: 128 })
    try {
      for (let entry = stream.readSync(); entry; entry = stream.readSync()) {
        if (++entries > 100_000) throw new WorkspaceIssue(readError, "temporarily_unavailable")
        if (entries % 128 === 0) {
          await yieldToRuntime()
          guard()
        }
        if (internal(entry.name)) continue
        const file = join(dir, entry.name)
        if (profiles.length && privateProfilePath(profiles, relative(repo.root, file).split(sep).join("/"))) continue
        const info = inspect(file)
        if (!info) throw new WorkspaceIssue(unsafeTree)
        if (!info.isDirectory()) continue
        const name = relative(repo.root, file).split(sep).join("/")
        // Bound each Git argument list, including selectors on Windows.
        // Keep processing batches until the ordinary walk limits are met.
        if (name.length > 4096) {
          dirs.push(file)
          continue
        }
        if (pending.length >= 96 || chars + name.length > 6144) await flush()
        pending.push(name)
        chars += name.length
      }
    } finally {
      stream.closeSync()
    }
  }
}

/** The index can retain the old spelling after a case-only folder rename.
 * Ask for candidate names only. The patch always uses one literal path, and
 * an alternate spelling must resolve to the same unlinked file on this disk. */
async function literalFile(
  repo: LocalCheckout,
  requested: string,
  staged: boolean,
  deadline: number,
  signal?: AbortSignal,
) {
  const selector = candidateSpec(requested)
  const bytes = await readGitBytes(
    repo,
    staged
      ? ["diff", "--cached", "--name-only", "-z", ...filters, "--", selector]
      : ["ls-files", "--cached", "--full-name", "-z", "--", selector],
    deadline,
  )
  const names = new Set(namesText(bytes).split("\0"))
  const normalized = folded(requested)
  const actual = canonical(join(repo.root, requested))
  let confirmed: string | undefined
  for (const name of names) {
    if (!name || folded(name) !== normalized) continue
    if (name !== requested) {
      const file = join(repo.root, name)
      if (!stat(file)) continue
      await checkWorkspaceSelection(repo, name, true, deadline, signal)
      if (canonical(file) !== actual) continue
    }
    if (confirmed !== undefined)
      throw new WorkspaceIssue(
        "The Git index has several spellings for this file. Review the checkout before requesting a diff.",
      )
    confirmed = name
  }
  return confirmed ?? requested
}

/** Only fixed operations and literal paths supplied by the workspace tools. */
export async function workspaceGit(
  project: string,
  kind: "status" | "staged" | "unstaged",
  path = ".",
  singleFile = false,
  signal?: AbortSignal,
): Promise<string> {
  const deadline = Date.now() + 30_000
  if (signal?.aborted) throw new WorkspaceIssue(readError, "temporarily_unavailable")
  const repo = await inspectCheckout(project, deadline)
  await checkWorkspaceSelection(repo, path, singleFile, deadline, signal)
  const selected = singleFile ? await literalFile(repo, path, kind === "staged", deadline, signal) : path
  const output = await readGit(
    repo,
    [
      "-c",
      "core.quotepath=off",
      ...(kind === "status"
        ? ["status", "--short", "--branch", "--no-renames", "--ignored=no", "--ignore-submodules=all"]
        : ["diff", "--relative", ...filters, ...(kind === "staged" ? ["--cached"] : [])]),
      "--",
      ":(literal)" + selected,
      // A file may have replaced a directory in HEAD or the index.
      ...(singleFile ? [":(exclude,glob)" + "*/".repeat(path.split("/").length) + "**"] : []),
      ...excludedPaths(repo.root),
    ],
    deadline,
  )
  await checkWorkspaceSelection(repo, path, singleFile, deadline, signal)
  if (selected !== path) {
    await checkWorkspaceSelection(repo, selected, true, deadline, signal)
    if (canonical(join(repo.root, path)) !== canonical(join(repo.root, selected))) throw new WorkspaceIssue(unsafeTree)
  }
  return output
}

/** Creates a detached checkout of source HEAD. Never clean up an ambiguous result. */
export function createAgentCheckout(projectDir: string, id: string, kind: "managed" | "native"): string {
  const managed = kind === "managed"
  if (!(managed ? /^agt_[a-f0-9]{24}$/ : /^agt_[a-f0-9]{20}$/).test(id)) throw new WorkspaceIssue(createError)
  const repo = metadata(projectDir)
  checkVersion(syncGit(repo, ["version"], true))
  let endings = ""
  try {
    endings = syncGit(endingSource(repo), endingArgs, true)
  } catch {
    // git config exits with status 1 when neither setting exists.
  }
  const checkout = checked(
    repo,
    repo.configs.map((path) => syncGit(repo, configArgs(path), true)),
    endings,
  )
  if (canonical(syncGit(checkout, ["rev-parse", "--show-toplevel"]).replace(/\r?\n$/, "")) !== repo.root)
    throw new WorkspaceIssue(rootError)
  const head = syncGit(checkout, ["rev-parse", "--verify", "HEAD^{commit}"]).trim()
  if (!objectId(head)) throw new WorkspaceIssue(createError)
  const parents = managed ? [STATE_DIR, "agents", id] : [STATE_DIR, "runtime", "worktrees"]
  const actual = join(repo.root, ...parents, managed ? "worktree" : id)
  let parent = repo.root
  for (const name of parents) {
    parent = join(parent, name)
    if (!stat(parent)) mkdirSync(parent, { mode: 0o700 })
    if (!stat(parent)?.isDirectory() || canonical(parent) !== parent)
      throw new WorkspaceIssue("Managed worktree parent must be a real project directory.")
  }
  if (stat(actual)) throw new WorkspaceIssue("Managed worktree path already exists. No files were replaced.")
  syncGit(checkout, ["worktree", "add", "--detach", actual, head])
  const created = metadata(actual, repo.common)
  const verified = checked(
    created,
    created.configs.map((path) => syncGit(created, configArgs(path), true)),
    endings,
  )
  if (
    canonical(actual) !== actual ||
    syncGit(verified, ["rev-parse", "--verify", "HEAD"]).trim() !== head ||
    syncGit(verified, ["rev-parse", "--abbrev-ref", "HEAD"]).trim() !== "HEAD"
  )
    throw new WorkspaceIssue(createError)
  return actual
}
