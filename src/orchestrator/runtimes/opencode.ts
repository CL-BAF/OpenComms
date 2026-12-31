/**
 * One shared loopback serve per project, launched with argv and env-only credentials.
 * Managed sessions require a verified model pin and exact identity before delivery.
 * Session abort stops one agent; killing the shared serve stops every session.
 */

import { managedEnvironment, runtimeExecutable } from "./executable.js"
import { checkOpenCodeV1, openCodeOrigin, OpenCodeHealthError } from "./opencode-health.js"
import { spawn as nodeSpawn, execFileSync, type ChildProcess } from "node:child_process"
import { existsSync } from "node:fs"
import { isAbsolute, join, relative } from "node:path"
import { createHash, randomBytes } from "node:crypto"
import { projectBinding } from "../../core/document.js"
import { RuntimeClaim, RuntimeUnavailable, type RuntimeOwnership } from "../runtime.js"
import type { AgentHandle, AgentRuntime, RuntimeDetectResult, SpawnRequest, SpawnResult } from "../runtime.js"
import type { AgentRecord } from "../state.js"

export const OPENCODE_NATIVE_BIN_ENV = "OPENCOMMS_OPENCODE_BIN"

export const SERVE_READY_TIMEOUT_MS = 30_000
/** How long a failed launch waits to SEE its own child end after asking it to. Capped, so the whole failure path stays bounded. */
export const SERVE_EXIT_WAIT_MS = 3_000
const SERVE_EXIT_WAIT_CAP_MS = 10_000

/** Resolve a native executable: Windows npm shims cannot be spawned directly. */
export function resolveOpencodeBinary(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[OPENCODE_NATIVE_BIN_ENV]?.trim()
  if (override) return override
  const direct = join("node_modules", "opencode-ai", "bin", "opencode.exe")
  for (const base of [env.APPDATA ? join(env.APPDATA, "npm") : null].filter(Boolean) as string[]) {
    // Return exactly the path checked for existence.
    const candidate = join(base, direct)
    if (existsSync(candidate)) return candidate
  }
  // Fall back to PATH; ensureServe handles missing executables without unhandled errors.
  return "opencode"
}

export interface OpencodeRuntimeOptions {
  /** Project directory (serve cwd + agent worktree base). */
  projectDir: string
  /** Root of the shared project serve, including sessions in managed worktrees. */
  coordinatorDir?: string
  /** Chosen serve port; the caller records it on the node record. */
  port: number
  /** Injected env (tests); defaults to process.env. */
  env?: NodeJS.ProcessEnv
  /** Compatibility option; shared serve spawning is configured through ensureServe. */
  spawnFn?: (cmd: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }) => ChildProcess
  /** Compatibility option; delivery no longer waits for assistant completion. */
  turnTimeoutMs?: number

  pollMs?: number
  /** Injected transport for SDK calls (tests); production builds fetch-based. */
  transport?: OpencodeTransport
}

/** Narrow host transport used by the managed runtime. */
export interface OpencodeTransport {
  /** Verify the persisted identity against this server, without creating it. */
  getSession?(sessionId: string): Promise<{ id: string }>
  sessionStatus?(sessionId: string): Promise<{ type: string; detail?: string } | null>
  createSession(title: string): Promise<{ id: string }>
  prompt(sessionId: string, text: string, model?: { providerID: string; modelID: string }): Promise<void>
  abort(sessionId: string): Promise<void>
  messages(sessionId: string): Promise<
    Array<{
      info: {
        role: string
        error?: { data?: { message?: string } } | null
        time?: { completed?: number }
      }
      parts: Array<{ type: string; text?: string }>
    }>
  >
  /**
   * The host's global permission list is filtered to this exact session.
   * Returns null only for an unsupported list route on older serves.
   */
  permissionsList(sessionId: string): Promise<Array<{ permission_id: string; request?: unknown }> | null>
  permissionsRespond(
    sessionId: string,
    permissionId: string,
    response: "allow" | "deny",
    authorize?: (request: unknown) => boolean,
  ): Promise<void>
}

/** Basic-auth header helper (loopback-only; header form, never ?auth_token=). */
export function basicAuthHeader(username: string, password: string): string {
  return `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`
}

/** Return the last assistant text with its host completion and error fields. */
export function lastAssistantText(
  rows: Array<{
    info: {
      role: string
      error?: { data?: { message?: string } } | null
      time?: { completed?: number }
    }
    parts: Array<{ type: string; text?: string }>
  }>,
): { text: string; completed: boolean; error: string | null } {
  const assistantRows = rows.filter((r) => r.info?.role === "assistant")
  const last = assistantRows[assistantRows.length - 1]
  if (!last) return { text: "", completed: false, error: "no assistant message" }
  const text = (last.parts ?? [])
    .filter((p) => p.type === "text")
    .map((p) => p.text ?? "")
    .join(" | ")
  return {
    text,
    completed: Boolean(last.info?.time?.completed),
    error: last.info?.error?.data?.message ?? null,
  }
}

class HostRejection extends Error {
  constructor(
    readonly status: number,
    path: string,
  ) {
    super("opencode " + path.replace(/^\/(session|permission)\/[^/]+/, "/$1/[id]") + " failed (" + status + ")")
  }
}
function safeRejection(error: unknown): boolean {
  return (
    error instanceof OpenCodeHealthError ||
    (error instanceof HostRejection && [400, 401, 403, 404, 409, 422].includes(error.status))
  )
}
function identifier(value: unknown): value is string {
  return (
    typeof value === "string" && /^[^\s/\\\u0000-\u001f\u007f]{1,512}$/.test(value) && value !== "." && value !== ".."
  )
}
function segment(value: string): string {
  if (!identifier(value)) throw new Error("OpenCode supplied an invalid session or permission ID")
  return encodeURIComponent(value)
}

/** Loopback transport with in-memory credentials and an explicit runtime directory. */
export function createHttpTransport(
  baseUrl: string,
  password: string,
  username = "orchestrator",
  directory?: string,
  guard?: { signal: AbortSignal; current: () => boolean },
): OpencodeTransport {
  const origin = openCodeOrigin(baseUrl)
  if (!password.trim() || /[\r\n]/.test(password) || !username.trim() || /[:\r\n]/.test(username))
    throw new OpenCodeHealthError("Configure credentials for the selected loopback OpenCode V1 server.")
  const authorization = basicAuthHeader(username, password)
  const headers: Record<string, string> = {
    Authorization: authorization,
    "Content-Type": "application/json",
  }
  const current = () => {
    if (guard && (guard.signal.aborted || !guard.current()))
      throw new OpenCodeHealthError("OpenCode ownership changed. Inspect the original coordinator before retrying.")
  }
  const call = async (
    path: string,
    init?: RequestInit,
    permission?: { latest: () => Promise<unknown>; authorize?: (request: unknown) => boolean },
  ): Promise<unknown> => {
    const endpoint = new URL(path, origin)
    if (directory) endpoint.searchParams.set("directory", directory)
    current()
    await checkOpenCodeV1(origin, authorization, { directory, signal: guard?.signal })
    current()
    if (permission) {
      // Take the final permission snapshot after preflight. A request with
      // the same ID may have changed while the server check was pending.
      const latest = await permission.latest()
      current()
      if (permission.authorize?.(latest) === false)
        throw new Error("Managed permission scope changed. Refresh before answering.")
    }
    const timeout = AbortSignal.timeout(30_000)
    const signal = guard ? AbortSignal.any([guard.signal, timeout]) : timeout
    const res = await fetch(endpoint, { headers, signal, ...init, redirect: "error" })
    if (!res.ok) {
      // Host bodies may contain credentials, prompt contents or tool output.
      await res.body?.cancel().catch(() => {})
      throw new HostRejection(res.status, path)
    }
    if (res.status === 204) return undefined
    if (res.status !== 200 || !res.body) {
      await res.body?.cancel().catch(() => {})
      throw new Error("OpenCode did not provide the expected HTTP acknowledgement.")
    }
    const reader = res.body.getReader()
    const data: Uint8Array[] = []
    let bytes = 0
    try {
      for (;;) {
        const part = await reader.read()
        if (part.done) break
        bytes += part.value.byteLength
        if (bytes > 2_000_000) throw new Error()
        data.push(part.value)
      }
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(data)))
    } catch {
      await reader.cancel().catch(() => {})
      throw new Error("OpenCode returned invalid or oversized protocol data.")
    } finally {
      reader.releaseLock()
    }
  }
  const row = (value: unknown): value is Record<string, unknown> =>
    !!value && typeof value === "object" && !Array.isArray(value)
  const session = (value: unknown, expected?: string) => {
    if (
      !row(value) ||
      value.ok === false ||
      value.error != null ||
      (value.data !== undefined && value.id !== undefined)
    )
      throw new Error("OpenCode returned an invalid session response.")
    const record = value.data ?? value
    if (
      !row(record) ||
      !identifier(record.id) ||
      record.ok === false ||
      record.error != null ||
      (expected && record.id !== expected)
    )
      throw new Error("OpenCode returned a different session identity.")
    const actual = record.directory
    if (
      directory &&
      !(
        typeof actual === "string" &&
        (actual === directory || (isAbsolute(actual) && isAbsolute(directory) && relative(directory, actual) === ""))
      )
    )
      throw new Error("OpenCode did not confirm the selected worktree. Check the managed server and project.")
    return { id: record.id }
  }
  return {
    async getSession(sessionId) {
      return session(await call("/session/" + segment(sessionId)), sessionId)
    },
    async sessionStatus(sessionId) {
      // The host omits idle sessions. First verify both identity and worktree.
      session(await call("/session/" + segment(sessionId)), sessionId)
      const payload = (await call("/session/status")) as Record<string, { type: string }>
      if (
        !row(payload) ||
        Object.values(payload).some((value) => !row(value) || !["busy", "retry", "idle"].includes(value.type))
      )
        throw new Error("opencode session status returned an invalid response")
      return Object.hasOwn(payload, sessionId) ? (payload[sessionId] ?? null) : { type: "idle" }
    },
    async createSession(title) {
      return session(await call("/session", { method: "POST", body: JSON.stringify({ title }) }))
    },
    async prompt(sessionId, text, model) {
      const body: Record<string, unknown> = { parts: [{ type: "text", text }] }
      if (model) body.model = model
      // 204 confirms host acceptance. Completion belongs to execution state,
      // so delivery never waits for an assistant response or retries its work.
      const accepted = await call(`/session/${segment(sessionId)}/prompt_async`, {
        method: "POST",
        body: JSON.stringify(body),
      })
      if (accepted !== undefined) throw new Error("opencode did not confirm prompt acceptance")
    },
    async abort(sessionId) {
      const accepted = await call(`/session/${segment(sessionId)}/abort`, { method: "POST", body: "{}" })
      if (accepted !== true) throw new Error("opencode did not confirm interruption")
    },
    async messages(sessionId) {
      const payload = (await call(`/session/${segment(sessionId)}/message`)) as
        | Array<{ info: { role: string }; parts: Array<{ type: string; text?: string }> }>
        | { data?: Array<{ info: { role: string }; parts: Array<{ type: string; text?: string }> }> }
      return Array.isArray(payload) ? payload : (payload.data ?? [])
    },
    async permissionsList(sessionId) {
      // Official SDK permission.list: GET /permission. Its list spans all
      // sessions, so never expose another agent's approval requests.
      try {
        const payload = await call("/permission")
        if (!Array.isArray(payload)) throw new Error("opencode permission list returned an invalid response")
        const ids = new Set<string>()
        for (const item of payload) {
          if (!row(item) || !identifier(item.id) || !identifier(item.sessionID) || ids.has(item.id))
            throw new Error("OpenCode returned invalid or conflicting permission identities.")
          ids.add(item.id)
        }
        return payload
          .filter((row: unknown): row is { id: string; sessionID: string } => {
            if (typeof row !== "object" || row === null) return false
            const value = row as Record<string, unknown>
            return value.sessionID === sessionId && identifier(value.id)
          })
          .map((row) => ({ permission_id: row.id, request: row }))
      } catch (error) {
        if (error instanceof HostRejection && error.status === 404) return null
        throw error
      }
    },
    async permissionsRespond(sessionId, permissionId, response, authorize) {
      const accepted = await call(
        `/permission/${segment(permissionId)}/reply`,
        {
          method: "POST",
          body: JSON.stringify({ reply: response === "allow" ? "once" : "reject" }),
        },
        {
          authorize,
          latest: async () => {
            const pending = await this.permissionsList(sessionId)
            if (pending === null) throw new Error("opencode permission API is unsupported by this server")
            const reviewed = pending.find((row) => row.permission_id === permissionId)
            if (!reviewed) throw new Error("permission request is not pending for this agent")
            return reviewed.request
          },
        },
      )
      if (accepted !== true) throw new Error("opencode did not confirm permission response")
    },
  }
}

/** Shared serve child; credentials stay in memory and child env only. */
interface OwnedServe {
  owner: RuntimeClaim
  child: ChildProcess
  port: number
  digest: string
  lifetime: AbortController
  version?: string
  /** An exit or close event of THIS child was observed (kept from the spawn on, so one that already happened is not missed). */
  ended: boolean
  whenEnded: Promise<void>
  /** How many times this launch asked its child to end. A request is made once per launch. */
  asked: number
}
const serveOwners = new Map<string, OwnedServe>()
const serveDigest = (password: string) => createHash("sha256").update(password).digest("hex")

function liveOwner(key: string, local: OwnedServe) {
  return (
    serveOwners.get(key) === local &&
    !local.lifetime.signal.aborted &&
    !local.child.killed &&
    local.child.exitCode === null &&
    local.owner.ownership() === "local"
  )
}

export interface ServeLaunchResult {
  ok: boolean
  port: number
  version?: string
  detail: string
  child: ChildProcess | null
  /** Memory-only serve auth header; never persist, log or return it through an API. */
  authHeader: string | null
  /**
   * INTERNAL, for the owner console only (never part of an API response, a log or telemetry). Set only on a failure, and only when
   * the child THIS call launched was asked to end and has not been SEEN to end: a signal is not an exit. The owner keeps it until
   * its exit or close is observed and does not start another launch or switch project meanwhile.
   */
  retiring?: ChildProcess | null
}

/**
 * The state of the claim file of this process's serve launch for one project, as this process knows it. Nothing here is a
 * guarantee about a record another claim wrote. `releasing` is a release in flight, `unconfirmed` a release that failed in a way a
 * later try may repair, `review` one that failed because the record could not be confirmed as this launch's (missing, malformed, unreadable or someone
 * else's: the claim cannot tell which, so it is preserved untouched and needs an operator).
 */
type ClaimPhase = "releasing" | "unconfirmed" | "review"
interface ClaimState {
  owner: RuntimeClaim
  phase: ClaimPhase
  done: Promise<void>
}
const claimStates = new Map<string, ClaimState>()

/** Release a claim and remember the outcome. A callback from an older release never changes a state a newer one owns. */
function releaseClaim(key: string, owner: RuntimeClaim): Promise<void> {
  const state: ClaimState = { owner, phase: "releasing", done: Promise.resolve() }
  state.done = owner.release().then(
    () => {
      if (claimStates.get(key) === state) claimStates.delete(key)
    },
    (error: unknown) => {
      // RuntimeUnavailable covers a record that is missing, malformed, unreadable or someone else's, so it proves none of them. The
      // record is preserved untouched and is not retried: it stays unknown until an operator has reviewed it.
      if (claimStates.get(key) === state) state.phase = error instanceof RuntimeUnavailable ? "review" : "unconfirmed"
    },
  )
  claimStates.set(key, state)
  return state.done
}

/** Whether this process still has serve-claim work for a project: none, in flight, retryable, or needing review. */
export function serveClaimState(projectDir: string): "none" | ClaimPhase {
  return claimStates.get(projectBinding(projectDir))?.phase ?? "none"
}

/**
 * Settle this process's serve claim for a project: wait for a release in flight and try an unconfirmed one again, once. Returns
 * the state afterwards. It never touches a record that is not this process's own launch.
 */
export async function settleServeClaim(projectDir: string): Promise<"none" | ClaimPhase> {
  const key = projectBinding(projectDir)
  let state = claimStates.get(key)
  if (!state) return "none"
  if (state.phase === "releasing") await state.done // a release in flight is waited for, not repeated
  state = claimStates.get(key)
  if (!state) return "none"
  // A failed release that a later try may repair is tried again ONCE per settle: the explicit retry. An unknown record never is.
  if (state.phase === "unconfirmed") await releaseClaim(key, state.owner)
  return claimStates.get(key)?.phase ?? "none"
}

/** Exit is evidence only when the child says so with a real value: undefined or null fields (older fakes, a running child) are not. */
const exitObserved = (child: ChildProcess): boolean =>
  typeof child.exitCode === "number" || typeof child.signalCode === "string"
const endObserved = (launch: OwnedServe): boolean => launch.ended || exitObserved(launch.child)

/**
 * Ask the child THIS launch created to end, once per launch, and wait a bounded time to SEE it end. Evidence is the exit or close
 * event observed since the spawn (so one that already happened, or a close that arrives alone, counts) or the child's own exit
 * fields. It returns the child when its end was not observed (the request was refused or threw, or it did not end in time) and null
 * only on observed evidence. No listener is added here, and the timer is always cleared. The exact child object is the only thing
 * acted on: no PID, name or other project is ever involved.
 */
async function retireOwnChild(launch: OwnedServe, waitMs: number): Promise<ChildProcess | null> {
  if (endObserved(launch)) return null
  if (launch.asked === 0) {
    launch.asked++
    try {
      launch.child.kill("SIGTERM") // a request: whatever it returns or throws says nothing about the process
    } catch {
      /* refused: the child stays accounted for */
    }
  }
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([
      launch.whenEnded,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, waitMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
  return endObserved(launch) ? null : launch.child
}

/** Reuse the project serve or launch one with bounded readiness and failure cleanup. */
export async function ensureServe(opts: {
  projectDir: string
  preferredPort: number
  /** Injected env (tests); the generated password is WRITTEN here only. */
  env?: NodeJS.ProcessEnv
  spawnFn?: (cmd: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }) => ChildProcess
  /** Existing managed child from a prior call (idempotence). */
  existing?: ChildProcess | null
  existingPort?: number
  readyTimeoutMs?: number
  /** How long a failed launch waits to see its own child end (default 3000, at most 10000). */
  exitWaitMs?: number
  /** Local fixtures inject a response without opening a host connection. */
  healthFetch?: typeof fetch
}): Promise<ServeLaunchResult> {
  const env = opts.env ?? process.env
  const key = projectBinding(opts.projectDir)
  const owner = new RuntimeClaim(opts.projectDir, "opencode", "serve")
  const local = serveOwners.get(key)
  const unavailable = {
    ok: false,
    port: 0,
    detail: "OpenCode serve ownership is unavailable. Inspect the original coordinator before starting another.",
    child: null,
    authHeader: null,
  }
  if (opts.existing && !opts.existing.killed && opts.existing.exitCode === null) {
    if (
      !local ||
      !local.version ||
      local.child !== opts.existing ||
      !liveOwner(key, local) ||
      local.port !== (opts.existingPort ?? opts.preferredPort)
    )
      return unavailable
    return {
      ok: true,
      port: local.port,
      version: local.version,
      detail: "serve already running",
      child: opts.existing,
      authHeader: null,
    }
  }
  if (!Number.isInteger(opts.preferredPort) || opts.preferredPort < 1 || opts.preferredPort > 65535)
    return { ok: false, port: 0, detail: "Select a valid local port.", child: null, authHeader: null }
  if (opts.readyTimeoutMs !== undefined && (!Number.isFinite(opts.readyTimeoutMs) || opts.readyTimeoutMs <= 0))
    return { ...unavailable, detail: "Select a positive startup timeout." }
  if (opts.exitWaitMs !== undefined && (!Number.isFinite(opts.exitWaitMs) || opts.exitWaitMs <= 0))
    return { ...unavailable, detail: "Select a positive exit wait." }
  const exitWait = Math.min(opts.exitWaitMs ?? SERVE_EXIT_WAIT_MS, SERVE_EXIT_WAIT_CAP_MS)
  const name = resolveOpencodeBinary(env)
  const exe = opts.spawnFn ? name : runtimeExecutable(name, env)
  if (!exe)
    return {
      ok: false,
      port: 0,
      detail: "OpenCode executable unavailable. Set OPENCOMMS_OPENCODE_BIN to its native path.",
      child: null,
      authHeader: null,
    }
  const password = `ocserve-${randomBytes(16).toString("base64url")}`
  const username = "orchestrator"
  let child: ChildProcess
  if (local) return unavailable
  // A release still in flight or one that failed earlier is settled first. A failed one is tried again here, and a record that is
  // not this launch's is never touched: nothing new starts while this process still has release work for the project.
  const earlier = claimStates.get(key)
  if (earlier) {
    const settled = await settleServeClaim(opts.projectDir)
    if (settled !== "none")
      return {
        ...unavailable,
        detail:
          settled === "review"
            ? "OpenCode serve ownership could not be confirmed as this console's. The record was preserved. An operator must review it. Nothing was started."
            : "OpenCode serve ownership release is unconfirmed. Nothing new was started.",
      }
  }
  try {
    owner.claim()
  } catch {
    return unavailable
  }
  try {
    child = (opts.spawnFn ?? defaultServeSpawn)(
      exe,
      ["serve", "--port", String(opts.preferredPort), "--hostname", "127.0.0.1"],
      {
        cwd: opts.projectDir,
        env: { ...managedEnvironment(env), OPENCODE_SERVER_PASSWORD: password, OPENCODE_SERVER_USERNAME: username },
      },
    )
  } catch (error) {
    // No process was created (spawn threw): the slot is freed, and if freeing it fails that stays visible for the next try.
    await releaseClaim(key, owner)
    const released = !claimStates.has(key)
    return {
      ok: false,
      port: 0,
      detail:
        (released ? "" : "Ownership release is unconfirmed. ") +
        "serve spawn failed: " +
        (String((error as Error)?.message).match(/\b(?:ENOENT|EACCES|EINVAL|EPERM)\b/)?.[0] ?? "unavailable") +
        ". Check the executable and permissions.",
      child: null,
      authHeader: null,
    }
  }
  // Prevent unhandled child errors; readiness fails on exit or timeout. The end of this child is observed from here on.
  const lifetime = new AbortController()
  let markEnded!: () => void
  const whenEnded = new Promise<void>((resolve) => (markEnded = resolve))
  const launched: OwnedServe = {
    owner,
    child,
    port: opts.preferredPort,
    digest: serveDigest(password),
    lifetime,
    ended: false,
    whenEnded,
    asked: 0,
  }
  // An error alone is not an end. An exit or a close event is, whichever comes first. The claim is released ONCE per launch, from
  // the first of them: the process is gone at the exit, and waiting for a close that may lag would leave the record held while
  // everything else reports the child as ended. A later event of the same launch only repeats the evidence and releases nothing,
  // so it can never touch a newer owner's record.
  let released = false
  const onEnd = (): void => {
    launched.ended = true
    markEnded()
    lifetime.abort()
    if (released) return
    released = true
    if (serveOwners.get(key) === launched) serveOwners.delete(key)
    void releaseClaim(key, owner)
  }
  child.on?.("error", () => lifetime.abort())
  child.on?.("exit", onEnd)
  child.on?.("close", onEnd)
  serveOwners.set(key, launched)
  try {
    owner.claim(child.pid)
  } catch {
    // Ownership could not be attached to the child: it is asked to end and its end is waited for, never assumed.
    return { ...unavailable, retiring: await retireOwnChild(launched, exitWait) }
  }

  const timeout = Math.min(opts.readyTimeoutMs ?? SERVE_READY_TIMEOUT_MS, SERVE_READY_TIMEOUT_MS)
  const deadline = Date.now() + timeout
  const ready = await pollServeReady(child, opts.preferredPort, timeout)
  const authHeader = basicAuthHeader(username, password)
  if (ready.ok && liveOwner(key, launched)) {
    try {
      const version = await checkOpenCodeV1("http://127.0.0.1:" + opts.preferredPort, authHeader, {
        directory: opts.projectDir,
        signal: lifetime.signal,
        timeoutMs: deadline - Date.now(),
        send: opts.healthFetch,
      })
      if (liveOwner(key, launched)) {
        launched.version = version
        return {
          ok: true,
          port: opts.preferredPort,
          version,
          detail: "OpenCode " + version + " ready on 127.0.0.1:" + opts.preferredPort,
          child,
          authHeader,
        }
      }
    } catch (error) {
      if (error instanceof OpenCodeHealthError) unavailable.detail = error.message
    }
  }
  // Only the child spawned by this invocation can be retired on startup failure, and its end is seen, not assumed. The claim stays
  // until its close event; whatever is not seen to end is handed back to the owner.
  const retiring = serveOwners.get(key) === launched ? await retireOwnChild(launched, exitWait) : null
  return { ...(ready.ok ? unavailable : { ...unavailable, detail: ready.detail }), retiring }
}

function defaultServeSpawn(cmd: string, args: string[], spOpts: { cwd: string; env: NodeJS.ProcessEnv }): ChildProcess {
  return nodeSpawn(cmd, args, { ...spOpts, stdio: ["ignore", "pipe", "pipe"], shell: false, windowsHide: true })
}

/** Readiness resolves on a listening line, child exit or timeout. */
async function pollServeReady(
  child: ChildProcess,
  port: number,
  timeoutMs: number,
): Promise<{ ok: true } | { ok: false; detail: string }> {
  return new Promise((resolve) => {
    let settled = false
    const settle = (result: { ok: true } | { ok: false; detail: string }): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve(result)
    }
    const timer = setTimeout(() => {
      settle({
        ok: false,
        detail: `serve did not report listening within ${timeoutMs}ms. Verify the selected loopback port and host permissions.`,
      })
    }, timeoutMs)
    // Keep the timeout referenced: unref could leave the awaited promise unresolved.
    // The V1 serve command prints a complete line. A chunk can end halfway
    // through a longer port number. Never combine stdout and stderr fragments.
    const expected = "opencode server listening on http://127.0.0.1:" + port
    const lineReader = () => {
      let pending = ""
      return (chunk: Buffer | string): void => {
        const lines = (pending + chunk.toString()).split("\n")
        pending = lines.pop()!.slice(-4096)
        if (lines.some((line) => line.trim() === expected)) settle({ ok: true })
      }
    }
    const stdout = lineReader()
    const stderr = lineReader()
    const onExit = (code: number | null): void => {
      settle({
        ok: false,
        detail: `serve exited during startup (code ${code}). Check loopback port availability.`,
      })
    }
    const onError = () => settle({ ok: false, detail: "Serve failed to start. Verify the configured executable." })
    const cleanup = (): void => {
      clearTimeout(timer)
      child.stdout?.off("data", stdout)
      child.stderr?.off("data", stderr)
      child.off("exit", onExit)
      child.off("close", onExit)
      child.off("error", onError)
      child.stdout?.resume?.()
      child.stderr?.resume?.()
    }
    child.stdout?.on("data", stdout)
    child.stderr?.on("data", stderr)
    child.on("exit", onExit)
    child.on("close", onExit)
    child.on("error", onError)
  })
}

export function createOpencodeRuntime(opts: OpencodeRuntimeOptions): AgentRuntime {
  const env = opts.env ?? process.env
  const exe = resolveOpencodeBinary(env)
  const port = opts.port
  const baseUrl = `http://127.0.0.1:${port}`
  const transports = new Map<string, OpencodeTransport>()
  const lifetime = new AbortController()
  const root = opts.coordinatorDir ?? opts.projectDir
  const key = projectBinding(root)
  const observer = new RuntimeClaim(root, "opencode", "serve")
  const ownership = (): RuntimeOwnership => {
    const local = serveOwners.get(key)
    if (!local) return observer.ownership()
    if (!local.version || !liveOwner(key, local)) return "unknown"
    // The claim covers one shared serve, not each of its independently resumed sessions.
    return local.port === port && local.digest === serveDigest(env["OPENCOMMS_ORCH_SERVE_PASSWORD"] ?? "")
      ? "vacant"
      : "other"
  }

  const ensureTransport = (directory = opts.projectDir): OpencodeTransport => {
    if (lifetime.signal.aborted || ownership() !== "vacant")
      throw new Error("OpenCode serve belongs to a different or unverified coordinator.")
    if (!env["OPENCOMMS_ORCH_SERVE_PASSWORD"]?.trim()) {
      throw new Error("serve password not configured (OPENCOMMS_ORCH_SERVE_PASSWORD is empty)")
    }
    if (opts.transport) return opts.transport
    let transport = transports.get(directory)
    if (!transport) {
      const selected = serveOwners.get(key)
      transport = createHttpTransport(baseUrl, env["OPENCOMMS_ORCH_SERVE_PASSWORD"] ?? "", "orchestrator", directory, {
        signal: selected ? AbortSignal.any([lifetime.signal, selected.lifetime.signal]) : lifetime.signal,
        current: () => serveOwners.get(key) === selected && ownership() === "vacant",
      })
      transports.set(directory, transport)
    }
    return transport
  }

  const makeHandle = (sessionId: string, directory: string, model: ReturnType<typeof parseModel>): AgentHandle => ({
    ...(!model
      ? {
          delivery_blocker:
            "No OpenCode model pin. Configure a provider/model pin and recheck the managed session before sending.",
        }
      : {}),
    async deliver(framed) {
      if (!model) return "failed"
      try {
        const t = ensureTransport(directory)
        await t.prompt(sessionId, framed, model)
        return "delivered"
      } catch (error) {
        // A failed transport after submitting can leave accepted work. Never
        // label that safe to retry; the coordinator retains the delivery id.
        return safeRejection(error) ? "failed" : "uncertain"
      }
    },
    async abort() {
      await ensureTransport(directory).abort(sessionId)
    },
    async status() {
      try {
        const t = ensureTransport(directory)
        if (!t.sessionStatus) return { status: "stale", detail: "runtime status is unavailable" }
        const observed = await t.sessionStatus(sessionId)
        if (observed?.type === "idle") return { status: "idle" }
        if (observed?.type === "busy" || observed?.type === "retry") return { status: "running", detail: observed.type }
        return { status: "stale", detail: "host did not report this session's activity" }
      } catch (error) {
        return { status: "stale", detail: (error as Error).message }
      }
    },
    async stop() {
      // Abort this session; process shutdown would stop every shared-serve agent.
      await ensureTransport(directory).abort(sessionId)
    },
    async permissionsDrain() {
      const rows = await ensureTransport(directory).permissionsList(sessionId)
      if (rows === null) return null
      return rows.map((r) => ({ permission_id: r.permission_id, request: r.request as unknown }))
    },
    async permissionsRespond(permissionId, response, authorize) {
      try {
        await ensureTransport(directory).permissionsRespond(sessionId, permissionId, response, authorize)
        return { ok: true, message: "OpenCode confirmed the one-time permission response." }
      } catch (error) {
        return { ok: false, message: (error as Error).message }
      }
    },
  })

  return {
    runtime: "opencode",
    host: "opencode",
    ownership,
    detect(): RuntimeDetectResult {
      const binary = runtimeExecutable(exe, env)
      const selected = serveOwners.get(key)
      const version = selected && ownership() === "vacant" ? selected.version : undefined
      return {
        available: !!binary,
        ...(version ? { version } : {}),
        detail: version
          ? "Owned OpenCode " +
            version +
            " reported at startup. Provider authentication and model response remain unverified."
          : binary
            ? "OpenCode executable located. Requires V1 >=1.18.0 and <2. Host version, account and response remain unverified."
            : "Set OPENCOMMS_OPENCODE_BIN to an accessible native OpenCode executable.",
        providers: [],
      }
    },
    async create(req: SpawnRequest) {
      let result: SpawnResult | undefined
      let submitted = false
      try {
        const t = ensureTransport(req.worktree)
        const model = parseModel(req.model ?? env["OPENCOMMS_ORCH_SERVE_MODEL"])
        if (!model)
          return {
            ok: false,
            message: "A valid provider/model pin is required before creating a managed OpenCode session.",
          }
        const created = await t.createSession(req.name)
        if (!identifier(created.id)) throw new Error("OpenCode returned an invalid session identity")
        result = { host_session_id: created.id, spawn_cmd_redacted: redact(exe, port) }
        await req.onSessionCreated?.(result)
        // Inline the role prompt so headless sessions receive it without plugin injection.
        const first = `You are ${req.role} in OpenComms. ${req.role_prompt}`.trim()
        submitted = true
        await t.prompt(created.id, first, model)
        return {
          ok: true,
          result,
          handle: makeHandle(created.id, req.worktree, model),
        }
      } catch (error) {
        const uncertain = submitted && !safeRejection(error)
        return {
          ok: false,
          result,
          uncertain,
          message: uncertain
            ? "Initial prompt acceptance is uncertain. Inspect the recorded OpenCode session before proceeding."
            : (error as Error).message,
        }
      }
    },
    async resume(rec: AgentRecord) {
      if (!identifier(rec.host_session_id))
        return { ok: false, message: "agent record has no valid host_session_id to resume" }
      try {
        const directory = rec.worktree || opts.projectDir
        const pin = rec.model ?? env["OPENCOMMS_ORCH_SERVE_MODEL"]
        const model = parseModel(pin)
        if (!model && (rec.model != null || !!pin))
          throw new Error("Invalid managed OpenCode model pin. Verify provider/model.")
        const t = ensureTransport(directory)
        if (t.getSession) {
          if ((await t.getSession(rec.host_session_id)).id !== rec.host_session_id)
            throw new Error("OpenCode returned a different session identity")
        } else await t.messages(rec.host_session_id)
        return { ok: true, handle: makeHandle(rec.host_session_id, directory, model) }
      } catch (error) {
        return { ok: false, message: `Cannot resume the recorded session: ${(error as Error).message}` }
      }
    },
    async shutdownNode() {
      lifetime.abort()
      transports.clear()
    },
  }
}

/** Parse an explicit provider/model pin; missing pins remain undefined. */
export function parseModel(value: string | undefined): { providerID: string; modelID: string } | undefined {
  if (typeof value !== "string" || value !== value.trim() || /[\u0000-\u001f\u007f]/.test(value)) return undefined
  const raw = value
  if (!raw) return undefined
  const [providerID, ...rest] = raw.split("/")
  if (!providerID || rest.length === 0 || rest.some((part) => !part) || /\s/.test(raw) || raw.length > 512)
    return undefined
  return { providerID, modelID: rest.join("/") }
}

/** Explicit catalogue queries only. Passive discovery never launches the host. */
const MODELS_TIMEOUT_MS = 30_000

/** Parse public opencode models output without invoking a process. */
export function parseModelsOutput(out: string): Array<{ provider: string; models: string[] }> {
  const byProvider = new Map<string, Set<string>>()
  for (const rawLine of out.split(/\r?\n/)) {
    const line = rawLine.trim()
    const slash = line.indexOf("/")
    if (slash <= 0 || slash === line.length - 1) continue
    const provider = line.slice(0, slash)
    const model = line.slice(slash + 1)
    if (!provider || !model) continue
    let set = byProvider.get(provider)
    if (!set) {
      set = new Set()
      byProvider.set(provider, set)
    }
    set.add(model)
  }
  return [...byProvider.entries()].map(([provider, models]) => ({ provider, models: [...models].sort() }))
}

export function listModelsCatalog(binary: string, cwd: string): Array<{ provider: string; models: string[] }> {
  let out: string
  try {
    const file = runtimeExecutable(binary, process.env)
    if (!file) return []
    out = execFileSync(file, ["models"], {
      encoding: "utf8",
      timeout: MODELS_TIMEOUT_MS,
      cwd,
      windowsHide: true,
      env: managedEnvironment(process.env),
    })
  } catch {
    return []
  }
  return parseModelsOutput(out)
}

function redact(exe: string, port: number): string {
  return `${exe} serve --port ${port} --hostname 127.0.0.1 (password via env only)`.replace(/\\+/g, "\\")
}
