/**
 * Workspace tools for native agents. Every tool validates its arguments,
 * describes what it will touch (for the permission gate) and stays inside the
 * agent's workspace. Current and legacy state folders are excluded, so
 * an agent cannot edit permission records through file tools.
 */
import { spawn } from "node:child_process"
import { workspaceGit, WorkspaceIssue } from "../core/local-checkout.js"
import { windowsPowerShell } from "../core/system-programs.js"
import { privateProfilePath, workspaceProfiles } from "../core/profile.js"
import { PROJECT_STATE_DIRS } from "../core/types.js"
import { windowsJob } from "./windows-job.js"
import {
  type BigIntStats,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path"

export type ToolCategory = "read" | "write" | "execute" | "communicate" | "orchestrate" | "mcp"

interface FileTarget {
  change: "create" | "replace" | "edit"
  revision: string
}

export interface ToolContext {
  agentId: string
  /** Absolute, real path of the agent's workspace. */
  workspace: string
  signal: AbortSignal
  /** Early denial only, before describing the kind or existence of a file. */
  beforePath?: (scope: string) => void
  /** The runner supplies a policy check for each child of a directory read. */
  includeChild?: (relativePath: string) => boolean
  /** The file observed before applying policy. Never sent to the model. */
  fileTarget?: FileTarget
}

/** What a call will do, shown in permission requests and matched by grants. */
export interface ToolDescriptor {
  operation: string
  /** Paths relative to the workspace, or other affected resources. */
  resources: string[]
  /** What a scoped grant is matched against: a path or a command line. */
  scope: string
  /** Git can be scoped to one existing regular file. A folder may include any restricted descendant. */
  singleFile?: true
  fileTarget?: FileTarget
  summary: string
}

export interface ToolResult {
  content: string
  is_error?: boolean
  /** Set by the local command supervisor only. Never inferred from shell output. */
  command_exit_unconfirmed?: true
}

export type JsonSchema = Record<string, unknown>

export interface RuntimeTool {
  name: string
  description: string
  parameters: JsonSchema
  category: ToolCategory
  describe(args: Record<string, unknown>, ctx: ToolContext): ToolDescriptor
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>
}

export class ToolInputError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ToolInputError"
  }
}

/** Validate tool arguments against the JSON Schema subset the tools use. */
export function validateArgs(schema: JsonSchema, value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new ToolInputError("Arguments must be an object.")
  const args = value as Record<string, unknown>
  const props = (schema.properties ?? {}) as Record<string, JsonSchema>
  for (const key of (schema.required ?? []) as string[])
    if (args[key] === undefined || args[key] === null) throw new ToolInputError(`Missing argument: ${key}.`)
  for (const [key, arg] of Object.entries(args)) {
    const prop = props[key]
    if (!prop) {
      if (schema.additionalProperties === false) throw new ToolInputError(`Unknown argument: ${key}.`)
      continue
    }
    if (arg === undefined || arg === null) continue
    const type = prop.type
    const ok =
      type === "string"
        ? typeof arg === "string"
        : type === "integer"
          ? Number.isInteger(arg)
          : type === "number"
            ? typeof arg === "number" && Number.isFinite(arg)
            : type === "boolean"
              ? typeof arg === "boolean"
              : type === "array"
                ? Array.isArray(arg) && arg.every((v) => typeof v === "string")
                : true
    if (!ok) throw new ToolInputError(`Argument ${key} must be ${String(type)}.`)
    if (typeof arg === "string" && typeof prop.maxLength === "number" && arg.length > prop.maxLength)
      throw new ToolInputError(`Argument ${key} is too long.`)
    if (Array.isArray(prop.enum) && !prop.enum.includes(arg))
      throw new ToolInputError(`Argument ${key} has an unsupported value.`)
    if (typeof arg === "number" && typeof prop.minimum === "number" && arg < prop.minimum)
      throw new ToolInputError(`Argument ${key} is too small.`)
    if (typeof arg === "number" && typeof prop.maximum === "number" && arg > prop.maximum)
      throw new ToolInputError(`Argument ${key} is too large.`)
  }
  return args
}

const SKIP_DIRS = new Set([".git", "node_modules", ...PROJECT_STATE_DIRS])
function includeChild(ctx: ToolContext, path: string, profiles: readonly string[]) {
  const name = relative(ctx.workspace, path).split(sep).join("/")
  return !name.includes("\\") && !privateProfilePath(profiles, name) && (!ctx.includeChild || ctx.includeChild(name))
}
const MAX_READ_BYTES = 256 * 1024
const MAX_OUTPUT = 64 * 1024

/** Resolve each target to the same name for permission checks and IO.
 * Reject links even inside the workspace. A link can have another policy,
 * or its target can change while an operator is reviewing a request. */
export function workspacePath(
  workspace: string,
  input: unknown,
  forWrite = false,
  beforePath?: ToolContext["beforePath"],
): { abs: string; rel: string } {
  if (typeof input !== "string" || !input.trim()) throw new ToolInputError("A path is required.")
  if (/[\u0000]/.test(input)) throw new ToolInputError("The path contains a null character.")
  const profiles = workspaceProfiles(workspace)
  const inside = (path: string) => {
    const rel = relative(workspace, path)
    if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel))
      throw new ToolInputError("The path is outside the workspace.")
    const parts = rel ? rel.split(sep) : []
    if (
      parts.some((p) => PROJECT_STATE_DIRS.includes(p.toLowerCase())) ||
      privateProfilePath(profiles, parts.join("/"))
    )
      throw new ToolInputError("OpenComms state is not accessible to agents.")
    if (parts.some((p) => /^\.git$/i.test(p)))
      throw new ToolInputError(
        forWrite ? "Git internals cannot be written by agents." : "Git internals are not available to file tools.",
      )
    for (const part of parts) {
      if (
        part.includes("\\") ||
        (process.platform === "win32" &&
          (/[.: ]$|:/.test(part) || /^(?:aux|prn|con|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part)))
      )
        throw new ToolInputError("Use an unambiguous workspace-relative path.")
    }
    return parts
  }
  const parts = inside(resolve(workspace, input))
  const requested = parts.join("/") || "."
  beforePath?.(requested)
  let existing = workspace
  let count = 0
  for (const part of parts) {
    const path = join(existing, part)
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat) break
    // An existing ancestor can be a Windows short name. Recheck the full
    // target under its native spelling before examining the next component.
    if (beforePath && process.platform === "win32" && part.includes("~") && !stat.isSymbolicLink())
      beforePath(inside(join(realpathSync.native(path), ...parts.slice(count + 1))).join("/") || ".")
    if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink > 1))
      throw new ToolInputError("Links are not available to workspace file tools.")
    if (!stat.isDirectory() && !stat.isFile()) throw new ToolInputError("This workspace item is not a file or folder.")
    existing = path
    count++
  }
  // The native lookup resolves platform aliases, including Windows short
  // names. A new file inherits the canonical name of its deepest parent.
  const real = realpathSync.native(existing)
  const abs = join(real, ...parts.slice(count))
  const rel = inside(abs).join("/") || "."
  if (rel !== requested) beforePath?.(rel)
  return { abs, rel }
}
const clip = (text: string, max = MAX_OUTPUT) =>
  text.length > max ? text.slice(0, max) + `\n[output truncated at ${max} characters]` : text

function isBinary(buffer: Buffer): boolean {
  const sample = buffer.subarray(0, 8000)
  return sample.includes(0)
}

const str = (v: unknown) => (typeof v === "string" ? v : "")

const readFile: RuntimeTool = {
  name: "read_file",
  description: "Read a text file in your workspace. Returns numbered lines. Use offset and limit for large files.",
  category: "read",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", maxLength: 1024, description: "Path relative to the workspace." },
      offset: { type: "integer", minimum: 1, description: "First line to return (1-based)." },
      limit: { type: "integer", minimum: 1, maximum: 5000, description: "Number of lines." },
    },
    required: ["path"],
    additionalProperties: false,
  },
  describe(args, ctx) {
    const { rel } = workspacePath(ctx.workspace, args.path, false, ctx.beforePath)
    return { operation: "read_file", resources: [rel], scope: rel, summary: `Read ${rel}` }
  },
  async run(args, ctx) {
    const { abs, rel } = workspacePath(ctx.workspace, args.path)
    const stat = lstatSync(abs, { throwIfNoEntry: false })
    if (!stat || !stat.isFile()) return { content: `${rel} is not a file.`, is_error: true }
    const buffer = readFileSync(abs)
    if (isBinary(buffer)) return { content: `${rel} is a binary file (${buffer.length} bytes).`, is_error: true }
    const lines = buffer
      .subarray(0, MAX_READ_BYTES * 8)
      .toString("utf8")
      .split(/\r?\n/)
    const start = Math.max(1, Number(args.offset ?? 1))
    const count = Math.min(Number(args.limit ?? 2000), 5000)
    const slice = lines.slice(start - 1, start - 1 + count)
    const body = slice.map((line, i) => `${String(start + i).padStart(5)}  ${line}`).join("\n")
    const more = start - 1 + count < lines.length ? `\n[${lines.length} lines in total; use offset to read more]` : ""
    return { content: clip(body, MAX_READ_BYTES) + more }
  },
}

const listDirectory: RuntimeTool = {
  name: "list_directory",
  description: "List files and folders in your workspace. Skips .git, node_modules and OpenComms state.",
  category: "read",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", maxLength: 1024, description: "Folder relative to the workspace. Defaults to the root." },
      recursive: { type: "boolean" },
    },
    additionalProperties: false,
  },
  describe(args, ctx) {
    const { rel } = workspacePath(ctx.workspace, args.path ?? ".", false, ctx.beforePath)
    return { operation: "list_directory", resources: [rel], scope: rel, summary: `List ${rel}` }
  },
  async run(args, ctx) {
    const { abs, rel } = workspacePath(ctx.workspace, args.path ?? ".")
    if (!existsSync(abs) || !statSync(abs).isDirectory()) return { content: `${rel} is not a folder.`, is_error: true }
    const out: string[] = []
    const profiles = workspaceProfiles(ctx.workspace)
    const walk = (dir: string, prefix: string, depth: number) => {
      for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (out.length >= 1000) return
        if (SKIP_DIRS.has(entry.name.toLowerCase()) || entry.isSymbolicLink()) continue
        const path = join(dir, entry.name)
        if (!includeChild(ctx, path, profiles)) continue
        const name = prefix + entry.name
        if (entry.isDirectory()) {
          out.push(name + "/")
          if (args.recursive === true && depth < 8) walk(path, name + "/", depth + 1)
        } else if (entry.isFile() && lstatSync(path, { throwIfNoEntry: false })?.nlink === 1) out.push(name)
      }
    }
    walk(abs, rel === "." ? "" : rel + "/", 0)
    return { content: out.length ? out.join("\n") + (out.length >= 1000 ? "\n[listing truncated]" : "") : "(empty)" }
  },
}

const searchFiles: RuntimeTool = {
  name: "search_files",
  description: "Search text files in your workspace with a regular expression. Returns path:line: text.",
  category: "read",
  parameters: {
    type: "object",
    properties: {
      pattern: { type: "string", maxLength: 500 },
      path: { type: "string", maxLength: 1024 },
      ignore_case: { type: "boolean" },
    },
    required: ["pattern"],
    additionalProperties: false,
  },
  describe(args, ctx) {
    const { rel } = workspacePath(ctx.workspace, args.path ?? ".", false, ctx.beforePath)
    return {
      operation: "search_files",
      resources: [rel],
      scope: rel,
      summary: `Search ${rel} for /${str(args.pattern)}/`,
    }
  },
  async run(args, ctx) {
    const { abs } = workspacePath(ctx.workspace, args.path ?? ".")
    let regex: RegExp
    try {
      regex = new RegExp(str(args.pattern), args.ignore_case === true ? "i" : "")
    } catch {
      return { content: "The pattern is not a valid regular expression.", is_error: true }
    }
    const results: string[] = []
    let files = 0
    const profiles = workspaceProfiles(ctx.workspace)
    const visit = (path: string) => {
      if (results.length >= 300 || files > 5000 || ctx.signal.aborted) return
      if (path !== abs && !includeChild(ctx, path, profiles)) return
      const stat = lstatSync(path, { throwIfNoEntry: false })
      if (!stat || stat.isSymbolicLink()) return
      if (stat.isDirectory()) {
        for (const name of readdirSync(path).sort()) if (!SKIP_DIRS.has(name.toLowerCase())) visit(join(path, name))
        return
      }
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) return
      files++
      const buffer = readFileSync(path)
      if (isBinary(buffer)) return
      const lines = buffer.toString("utf8").split(/\r?\n/)
      for (let i = 0; i < lines.length && results.length < 300; i++)
        if (regex.test(lines[i]!))
          results.push(`${relative(ctx.workspace, path).split(sep).join("/")}:${i + 1}: ${lines[i]!.slice(0, 300)}`)
    }
    visit(abs)
    return {
      content: results.length
        ? clip(results.join("\n")) + (results.length >= 300 ? "\n[results truncated]" : "")
        : "No matches.",
    }
  },
}

// The permission check must not read file contents to describe a write.
// Detect ordinary replacement, truncation and edits even when the name and
// size are unchanged. Metadata stays local to the executing process.
function fileRevision(abs: string, stat: BigIntStats): string {
  // On Windows a path stat can report dev=0 while fstat reports the volume
  // serial number. Both lookups have the same canonical drive or UNC root.
  const device = process.platform === "win32" ? parse(abs).root.toLowerCase() : stat.dev
  return [device, stat.ino, stat.birthtimeNs, stat.ctimeNs, stat.mtimeNs, stat.size, stat.mode, stat.nlink].join("/")
}

function fileTarget(abs: string, edit = false): FileTarget {
  const stat = lstatSync(abs, { bigint: true, throwIfNoEntry: false })
  if (!stat && !edit) return { change: "create", revision: "missing" }
  if (!stat?.isFile() || stat.nlink !== 1n)
    throw new ToolInputError("The target must be an existing regular file without links.")
  return { change: edit ? "edit" : "replace", revision: fileRevision(abs, stat) }
}

function writeTarget(abs: string, target: FileTarget, content: string) {
  if (target.change === "create") {
    mkdirSync(dirname(abs), { recursive: true })
    // Never replace a file created while the request was waiting.
    writeFileSync(abs, content, { flag: "wx", encoding: "utf8" })
    return
  }
  // Do not truncate on open. Check the opened file itself, then use that
  // descriptor for both operations so a second path lookup cannot redirect it.
  const fd = openSync(abs, constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const stat = fstatSync(fd, { bigint: true })
    if (!stat.isFile() || stat.nlink !== 1n || fileRevision(abs, stat) !== target.revision)
      throw new ToolInputError("The file changed during review. Nothing was written.")
    ftruncateSync(fd, 0)
    writeFileSync(fd, content, "utf8")
  } finally {
    closeSync(fd)
  }
}

const writeFile: RuntimeTool = {
  name: "write_file",
  description: "Create or overwrite a text file in your workspace.",
  category: "write",
  parameters: {
    type: "object",
    properties: { path: { type: "string", maxLength: 1024 }, content: { type: "string", maxLength: 1_000_000 } },
    required: ["path", "content"],
    additionalProperties: false,
  },
  describe(args, ctx) {
    const { abs, rel } = workspacePath(ctx.workspace, args.path, true, ctx.beforePath)
    const target = fileTarget(abs)
    return {
      operation: "write_file",
      resources: [rel],
      scope: rel,
      fileTarget: target,
      summary: `${target.change === "replace" ? "Overwrite" : "Create"} ${rel} (${str(args.content).length} characters)`,
    }
  },
  async run(args, ctx) {
    const { abs, rel } = workspacePath(ctx.workspace, args.path, true)
    const stat = lstatSync(abs, { throwIfNoEntry: false })
    if (stat && !stat.isFile()) return { content: `${rel} exists and is not a regular file.`, is_error: true }
    writeTarget(abs, ctx.fileTarget ?? fileTarget(abs), str(args.content))
    return { content: `Wrote ${rel}.` }
  },
}

const editFile: RuntimeTool = {
  name: "edit_file",
  description:
    "Replace exact text in a file. old_text must match exactly once unless replace_all is true. Read the file first.",
  category: "write",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", maxLength: 1024 },
      old_text: { type: "string", maxLength: 200_000 },
      new_text: { type: "string", maxLength: 200_000 },
      replace_all: { type: "boolean" },
    },
    required: ["path", "old_text", "new_text"],
    additionalProperties: false,
  },
  describe(args, ctx) {
    const { abs, rel } = workspacePath(ctx.workspace, args.path, true, ctx.beforePath)
    return {
      operation: "edit_file",
      resources: [rel],
      scope: rel,
      fileTarget: fileTarget(abs, true),
      summary: `Edit ${rel}`,
    }
  },
  async run(args, ctx) {
    const { abs, rel } = workspacePath(ctx.workspace, args.path, true)
    const stat = lstatSync(abs, { throwIfNoEntry: false })
    if (!stat?.isFile()) return { content: `${rel} is not a file.`, is_error: true }
    const target = ctx.fileTarget ?? fileTarget(abs, true)
    const text = readFileSync(abs, "utf8")
    const oldText = str(args.old_text)
    if (!oldText) return { content: "old_text is empty.", is_error: true }
    const count = text.split(oldText).length - 1
    if (count === 0) return { content: `old_text was not found in ${rel}.`, is_error: true }
    if (count > 1 && args.replace_all !== true)
      return { content: `old_text matches ${count} times in ${rel}. Add context or set replace_all.`, is_error: true }
    writeTarget(abs, target, text.split(oldText).join(str(args.new_text)))
    return {
      content: `Edited ${rel} (${args.replace_all === true ? count : 1} replacement${count > 1 && args.replace_all === true ? "s" : ""}).`,
    }
  },
}

/** Environment for agent commands: no OpenComms control variables and no
 * variables whose names suggest a secret. */
export function commandEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(env)) {
    if (/^OPENCOMMS_/i.test(key)) continue
    if (/(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH)/i.test(key)) continue
    clean[key] = value
  }
  return clean
}

const runCommand: RuntimeTool = {
  name: "run_command",
  description:
    "Run a shell command in your workspace (PowerShell on Windows, sh elsewhere). Output is truncated. Needs approval unless a grant covers it.",
  category: "execute",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", maxLength: 8000 },
      timeout_ms: { type: "integer", minimum: 1000, maximum: 600_000 },
    },
    required: ["command"],
    additionalProperties: false,
  },
  describe(args) {
    const command = str(args.command).trim()
    if (!command) throw new ToolInputError("The command is empty.")
    return { operation: "run_command", resources: ["shell"], scope: command, summary: `Run: ${command.slice(0, 300)}` }
  },
  run(args, ctx) {
    const command = str(args.command)
    const timeout = Number(args.timeout_ms ?? 120_000)
    if (ctx.signal.aborted) return Promise.resolve({ content: "[cancelled before launch]", is_error: true })
    const windows = process.platform === "win32"
    const shell = windows ? windowsPowerShell() : "/bin/sh"
    // PowerShell treats brackets as wildcards during startup. Its fixed
    // launcher enters the literal directory only after joining a fresh job.
    const shellArgs = windows ? ["-NoProfile", "-NonInteractive", "-Command", windowsJob] : ["-c", command]
    return new Promise((resolveResult) => {
      const child = spawn(shell, shellArgs, {
        cwd: windows ? dirname(shell) : ctx.workspace,
        env: commandEnv(),
        windowsHide: true,
        detached: !windows,
        stdio: ["pipe", "pipe", "pipe"],
      })
      let output = ""
      const add = (chunk: string) => {
        if (output.length < MAX_OUTPUT * 2) output += chunk
      }
      child.stdout.setEncoding("utf8").on("data", add)
      child.stderr.setEncoding("utf8").on("data", add)
      let reason: "timeout" | "cancel" | null = null
      let deadline: NodeJS.Timeout | undefined
      let finished = false
      const finish = (result: ToolResult) => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        clearTimeout(deadline)
        ctx.signal.removeEventListener("abort", onAbort)
        resolveResult(result)
      }
      const end = (why: "timeout" | "cancel") => {
        if (reason || finished) return
        reason = why
        // A child which never releases a pipe must not block the control
        // plane indefinitely. Do not report an unconfirmed stop as success.
        deadline = setTimeout(() => {
          child.stdin.destroy()
          child.stdout.destroy()
          child.stderr.destroy()
          child.unref()
          finish({
            content: "Command stop requested. Exit could not be confirmed. Check the workspace before resuming.",
            is_error: true,
            command_exit_unconfirmed: true,
          })
        }, 1000)
        try {
          // On Unix detached created a new process group headed ONLY by
          // this child. On Windows closing this shell also closes its job.
          if (!windows && child.pid !== undefined && child.pid > 1) process.kill(-child.pid, "SIGKILL")
          else child.kill("SIGKILL")
        } catch {
          if (child.exitCode === null && child.signalCode === null) {
            try {
              child.kill("SIGKILL")
            } catch {
              /* The bounded wait will report an unconfirmed exit. */
            }
          }
        }
      }
      const timer = setTimeout(() => end("timeout"), timeout)
      const onAbort = () => end("cancel")
      child.on("error", () => {
        if (!reason) finish({ content: "The command could not be started.", is_error: true })
      })
      child.on("close", (code) => {
        const note =
          reason === "timeout" ? `\n[timeout after ${timeout} ms]` : reason === "cancel" ? "\n[cancelled]" : ""
        finish({
          content: `exit code ${code ?? "none"}\n${clip(output.trimEnd())}${note}`,
          is_error: code !== 0 || reason !== null,
        })
      })
      ctx.signal.addEventListener("abort", onAbort, { once: true })
      child.stdin.on("error", () => {
        if (!finished) end("cancel")
      })
      if (ctx.signal.aborted) onAbort()
      if (reason) child.stdin.destroy()
      else child.stdin.end(windows ? ctx.workspace + "\n" + command : "")
    })
  },
}

async function git(
  kind: "status" | "staged" | "unstaged",
  ctx: ToolContext,
  path = ".",
  singleFile = false,
): Promise<ToolResult> {
  try {
    const output = await workspaceGit(ctx.workspace, kind, path, singleFile, ctx.signal)
    return { content: clip(output.trim() || "(no output)") }
  } catch (error) {
    return {
      content: error instanceof WorkspaceIssue ? error.message : "Git could not verify this workspace.",
      is_error: true,
    }
  }
}

const gitStatus: RuntimeTool = {
  name: "git_status",
  description: "Show Git status of your workspace.",
  category: "read",
  parameters: { type: "object", properties: {}, additionalProperties: false },
  describe: () => ({ operation: "git_status", resources: ["."], scope: ".", summary: "Git status" }),
  run: (_args, ctx) => git("status", ctx),
}

const gitDiff: RuntimeTool = {
  name: "git_diff",
  description: "Show the Git diff of your workspace, optionally for one path or for staged changes.",
  category: "read",
  parameters: {
    type: "object",
    properties: { path: { type: "string", maxLength: 1024 }, staged: { type: "boolean" } },
    additionalProperties: false,
  },
  describe(args, ctx) {
    const { abs, rel } = workspacePath(ctx.workspace, args.path ?? ".", false, ctx.beforePath)
    return {
      operation: "git_diff",
      resources: [rel],
      scope: rel,
      summary: `Git diff ${rel}`,
      ...(lstatSync(abs, { throwIfNoEntry: false })?.isFile() ? { singleFile: true as const } : {}),
    }
  },
  run(args, ctx) {
    const { abs, rel } = workspacePath(ctx.workspace, args.path ?? ".")
    return git(
      args.staged === true ? "staged" : "unstaged",
      ctx,
      rel,
      lstatSync(abs, { throwIfNoEntry: false })?.isFile() === true,
    )
  },
}

export const WORKSPACE_TOOLS: readonly RuntimeTool[] = [
  readFile,
  listDirectory,
  searchFiles,
  gitStatus,
  gitDiff,
  writeFile,
  editFile,
  runCommand,
]

export function realWorkspace(path: string): string {
  const real = realpathSync.native(path)
  if (!statSync(real).isDirectory()) throw new ToolInputError("The workspace is not a folder.")
  return real
}
