/** Only the selected checkout and reciprocal, project-owned managed worktrees are in scope. */
import { execFile, execFileSync } from "node:child_process"
import {
  accessSync,
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs"
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { promisify } from "node:util"
import { agentWorktreeDir } from "./runtime.js"

const execute = promisify(execFile)
export const objectId = (id: string) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id)
const filters = ["--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--ignore-submodules=all"]
const selectedPaths = ["--", ".", ":(top,exclude).opencomms", ":(top,exclude).opencode-comms"]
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

/** Older Git releases can treat core.fsmonitor=false as a hook pathname. */
function checkVersion(value: string): void {
  const match = /^git version (\d+)\.(\d+)\./.exec(value)
  if (!match || Number(match[1]) < 2 || (Number(match[1]) === 2 && Number(match[2]) < 36))
    throw new WorkspaceIssue("Git 2.36 or newer is required to disable external filesystem monitors safely.")
}

/** Never run external clean/smudge/process helpers to compute status or populate a managed checkout. */
function checked(repo: Metadata, configs: string[]): LocalCheckout {
  const drivers = new Set<string>()
  for (const data of configs) {
    for (const key of data.split("\0")) {
      if (!key) continue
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
  const configs = await Promise.all(repo.configs.map((path) => readGit(repo, configArgs(path), deadline, true)))
  const result = checked(repo, configs)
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
      ...selectedPaths,
    ],
    deadline,
  )
}

/** Creates a detached checkout of source HEAD. Never clean up an ambiguous result. */
export function createManagedWorktree(projectDir: string, worktree: string): void {
  const source = resolve(projectDir)
  const target = resolve(worktree)
  const id = basename(dirname(target))
  if (!/^agt_[a-f0-9]{24}$/.test(id) || target !== agentWorktreeDir(source, id))
    throw new WorkspaceIssue("Managed worktree target must match the reserved agent directory in this project.")
  const repo = metadata(source)
  checkVersion(syncGit(repo, ["version"], true))
  const checkout = checked(
    repo,
    repo.configs.map((path) => syncGit(repo, configArgs(path), true)),
  )
  if (canonical(syncGit(checkout, ["rev-parse", "--show-toplevel"]).replace(/\r?\n$/, "")) !== repo.root)
    throw new WorkspaceIssue(rootError)
  const head = syncGit(checkout, ["rev-parse", "--verify", "HEAD^{commit}"]).trim()
  if (!objectId(head)) throw new WorkspaceIssue(createError)
  const actual = agentWorktreeDir(repo.root, id)
  let parent = repo.root
  for (const name of [".opencomms", "agents", id]) {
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
  )
  if (
    canonical(actual) !== actual ||
    syncGit(verified, ["rev-parse", "--verify", "HEAD"]).trim() !== head ||
    syncGit(verified, ["rev-parse", "--abbrev-ref", "HEAD"]).trim() !== "HEAD"
  )
    throw new WorkspaceIssue(createError)
}
