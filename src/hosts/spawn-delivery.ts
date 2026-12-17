/**
 * Resume delivery uses argv-only child processes and persisted two-phase queues.
 * The host exposes no busy-check API; concurrent TUI turns may interleave.
 * Codex TUI-session resume remains unverified. Hosts without a verified native
 * session binding or resume command stay on pull delivery.
 */

import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import type { Member, State } from "../core/types.js"
import {
  commitDelivery,
  drainForDelivery,
  effectiveEndpointCapabilities,
  formatUntrustedMessage,
  requeueFailedDelivery,
  markDeliveryUncertain,
} from "../core/engine.js"

export interface SpawnCommand {
  /** Executable to spawn (resolved or bare name â€” resolved on PATH). */
  command: string
  /** argv WITHOUT the message; the framed message is appended LAST. */
  args: string[]
  /** Working directory: the member's project (session scoping). */
  cwd: string
}

export interface SpawnCommandBuilder {
  host: string
  /** CLI binary name used for detection + spawn. */
  binary: string
  /** Env var holding the binary-or-template override (P2-1). */
  envKey: string
  buildResumeCommand(input: { hostSessionId: string; cwd: string }): SpawnCommand
}

export const CLAUDE_CODE_SPAWN: SpawnCommandBuilder = {
  host: "claude-code",
  binary: "claude",
  envKey: "OPENCOMMS_CLAUDE_BIN",
  buildResumeCommand: ({ hostSessionId, cwd }) => {
    const { command, prependArgs } = resolveBinaryOverride(
      process.env[CLAUDE_CODE_SPAWN.envKey],
      CLAUDE_CODE_SPAWN.binary,
    )
    return { command, args: [...prependArgs, "--resume", hostSessionId, "--print"], cwd }
  },
}

export const CODEX_SPAWN: SpawnCommandBuilder = {
  host: "codex",
  binary: "codex",
  envKey: "OPENCOMMS_CODEX_BIN",
  buildResumeCommand: ({ hostSessionId, cwd }) => {
    const { command, prependArgs } = resolveBinaryOverride(process.env[CODEX_SPAWN.envKey], CODEX_SPAWN.binary)
    return { command, args: [...prependArgs, "exec", "resume", hostSessionId], cwd }
  },
}

const BUILDERS: Record<string, SpawnCommandBuilder> = {
  [CLAUDE_CODE_SPAWN.host]: CLAUDE_CODE_SPAWN,
  [CODEX_SPAWN.host]: CODEX_SPAWN,
}

/**
 * Windows argv budget: CreateProcess caps the WHOLE command
 * line at 32,767 chars; POSIX caps a single arg at 128 KiB
 * (MAX_ARG_STRLEN). Keep conservative headroom. Oversized batches are
 * refused BEFORE draining (queued mail preserved, never truncated) with an
 * actionable error.
 */
export const SPAWN_ARGV_BUDGET: Record<string, number> = { win32: 30_000, default: 120_000 }

export function spawnArgvBudget(platform: string = process.platform): number {
  return SPAWN_ARGV_BUDGET[platform] ?? SPAWN_ARGV_BUDGET["default"]!
}

/**
 * Split a command template safely WITHOUT shell semantics: tokens split on
 * whitespace, double-quoted segments stay ONE token (Windows paths with
 * spaces). No operators, variables, or escapes beyond `""` are interpreted.
 */
export function parseCommandTemplate(raw: string): string[] {
  const tokens: string[] = []
  let current = ""
  let inQuotes = false
  let hasContent = false
  for (const ch of raw) {
    if (ch === '"') {
      inQuotes = !inQuotes
      hasContent = true
      continue
    }
    if (!inQuotes && /\s/.test(ch)) {
      if (current.length > 0 || hasContent) {
        tokens.push(current)
        current = ""
        hasContent = false
      }
      continue
    }
    current += ch
    hasContent = true
  }
  if (inQuotes) throw new Error("unterminated quote in host command template")
  if (current.length > 0 || hasContent) tokens.push(current)
  return tokens
}

/**
 * Binary override resolution. The env value is either:
 *  - a plain executable path/name (argv[0] verbatim), or
 *  - a command template whose FIRST token is the executable and whose
 *    REMAINING tokens are PREPENDED to the builder's args — e.g.
 *    OPENCOMMS_CODEX_BIN="node C:\npm\codex.js" runs an npm shim's JS
 *    entrypoint on Windows without a shell (Node refuses to exec
 *    .bat/.cmd shims directly since the CVE-2024-27980 fix).
 */
export function resolveBinaryOverride(
  envValue: string | undefined,
  defaultBinary: string,
): { command: string; prependArgs: string[] } {
  const raw = envValue?.trim()
  if (!raw) return { command: defaultBinary, prependArgs: [] }
  // An existing unquoted path with spaces is a binary, not a template.
  if (existsSync(raw)) return { command: raw, prependArgs: [] }
  if (!/["\s]/.test(raw)) return { command: raw, prependArgs: [] }
  const tokens = parseCommandTemplate(raw)
  if (tokens.length === 0) return { command: defaultBinary, prependArgs: [] }
  const [command = defaultBinary, ...prependArgs] = tokens
  return { command, prependArgs }
}

/** Windows .cmd/.bat shims cannot be execFile-spawned (EINVAL since Node's CVE-2024-27980 fix). */
export function isWindowsShimPath(command: string): boolean {
  return process.platform === "win32" && /\.(cmd|bat)$/i.test(command.trim())
}

/** Builder for a member's host; null when the host has no resume API. */
export function spawnBuilderFor(host: string): SpawnCommandBuilder | null {
  return Object.hasOwn(BUILDERS, host) ? BUILDERS[host]! : null
}

/**
 * Pure gate: is this member spawn-deliverable RIGHT NOW?
 * Requires an explicit spawn_push delivery mode (or resume capability)
 * AND a bound host session id (identity is never guessed). An explicit
 * endpoint_capabilities row can DOWNGRADE the endpoint (resume:false)
 * even in spawn_push mode — capabilities outrank the coarse mode.
 */
export function spawnDeliveryRefusal(member: Member): string | null {
  if (member.stale) return "The member is stale. Verify the native session before resuming."
  if (member.delivery_mode !== "spawn_push") {
    return `member delivery mode is "${member.delivery_mode}", not "spawn_push"`
  }
  const caps = effectiveEndpointCapabilities(member)
  if (!caps.resume) {
    return "member endpoint capabilities disable resume (endpoint_capabilities.resume=false)"
  }
  if (!caps.push) {
    return "member endpoint capabilities disable push (endpoint_capabilities.push=false)"
  }
  if (!member.host_session_id || !member.host_session_id.trim()) {
    return "member has no bound host_session_id (the host lifecycle hook has not bound a session yet)"
  }
  if (member.host_session_id.startsWith("-") || /[\r\n\0]/.test(member.host_session_id)) {
    return "bound host_session_id is not a valid positional CLI identity"
  }
  if (!spawnBuilderFor(member.host)) {
    return `host "${member.host}" has no documented non-interactive resume API`
  }
  return null
}

/** Result of one spawn delivery attempt. */
export type SpawnOutcome =
  | { status: "delivered"; detail: string }
  | { status: "failed"; detail: string }
  | { status: "uncertain"; detail: string }
  | { status: "skipped"; detail: string }

/** Default spawner: execFile (argv array, NO shell â€” injection-proof). */
export function defaultSpawn(
  cmd: SpawnCommand,
  message: string,
): Promise<{ ok: true; stdout: string } | { ok: false; error: string; notStarted?: boolean }> {
  return new Promise((resolve) => {
    const child = execFile(
      cmd.command,
      [...cmd.args, message],
      { cwd: cmd.cwd, timeout: 10 * 60_000, maxBuffer: 10 * 1024 * 1024, windowsHide: true },
      (error, stdout) => {
        if (error) {
          // execFile's message contains the full argv, including peer content;
          // stdout/stderr may include secrets. Persist only process metadata.
          const failure = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string }
          resolve({
            ok: false,
            notStarted:
              ["ENOENT", "EACCES", "EINVAL", "ENOTDIR", "ENOEXEC"].includes(String(failure.code)) && !failure.killed,
            error: `host CLI failed (code ${failure.code ?? "unknown"}, signal ${failure.signal ?? "none"}, timed out ${failure.killed === true})`,
          })
        } else {
          resolve({ ok: true, stdout: stdout.slice(0, 2_000) })
        }
      },
    )
    // Never let a spawned host CLI keep the delivery process alive.
    child.stdin?.end()
    child.unref?.()
  })
}

/** Minimal store surface the hook needs (satisfied by StateStore). */
export interface SpawnStoreAdapter {
  withLock<T>(fn: () => T): Promise<T>
  load(): State
  save(state: State): void
  projectDir: string
}

/**
 * Production hook for MCP entrypoints + the OpenCode plugin: after any send,
 * push to every recipient that is spawn-deliverable. Errors are recorded,
 * never thrown â€” the SEND itself already succeeded.
 */
export function createSpawnDeliveryHook(
  store: SpawnStoreAdapter,
  recordError: (msg: string) => void,
): (recipients: string[]) => void {
  const delivering = new Set<string>()
  return (recipients: string[]) => {
    if (process.env.OPENCOMMS_ALLOW_SPAWN !== "1" || process.env.OPENCOMMS_NO_SPAWN === "1") return
    void (async () => {
      for (const recipientSessionId of recipients) {
        try {
          let member: Member | null = null
          await store.withLock(() => {
            const state = store.load()
            for (const channel of Object.values(state.channels)) {
              const m = channel.members.find((mm) => mm.session_id === recipientSessionId)
              if (m) {
                member = m
                break
              }
            }
            return null
          })
          if (!member) continue
          const m: Member = member
          if (spawnDeliveryRefusal(m)) continue
          const outcome = await deliverViaSpawn(
            {
              withLock: (fn) => store.withLock(fn),
              load: () => store.load(),
              save: (s) => store.save(s),
              spawn: defaultSpawn,
              recordError,
              cwd: store.projectDir,
              isDelivering: (id) => delivering.has(id),
              setDelivering: (id, value) => {
                if (value) delivering.add(id)
                else delivering.delete(id)
              },
            },
            m,
          )
          if (outcome.status === "failed" || outcome.status === "uncertain") {
            recordError(`Spawn delivery (${m.host}) for ${m.session_id}: ${outcome.detail}`)
          }
        } catch (error) {
          recordError(`Spawn delivery hook failed for ${recipientSessionId}: ${(error as Error).message}`)
        }
      }
    })()
  }
}

export interface SpawnRunnerDeps {
  /** State lock wrapper (exclusive, cross-process safe). */
  withLock<T>(fn: () => T): Promise<T>
  load(): State
  save(state: State): void
  /** Working directory for the resumed CLI session (the project dir). */
  cwd: string
  /** Injected process spawner (tests pass a fake). */
  spawn(
    cmd: SpawnCommand,
    message: string,
  ): Promise<{ ok: true; stdout: string } | { ok: false; error: string; notStarted?: boolean }>
  recordError(message: string): void
  /** Optional per-member serialization guard shared with other deliverers. */
  isDelivering?(memberId: string): boolean
  setDelivering?(memberId: string, value: boolean): void
}

/** Message ids already reported by the size guard (dedup per process). */
const sizeGuardReported = new Set<string>()
const activeSpawnDeliveries = new Set<string>()

/** Conservative CreateProcess quoting / POSIX UTF-8 argument accounting. */
export function spawnArgumentCost(value: string, platform = process.platform): number {
  return platform === "win32" ? 2 * value.length + 3 : Buffer.byteLength(value, "utf8") + 1
}

/** Reserve the member before any asynchronous work, including the drain. */
export async function deliverViaSpawn(deps: SpawnRunnerDeps, member: Member): Promise<SpawnOutcome> {
  const key = JSON.stringify([deps.cwd, member.session_id])
  if (activeSpawnDeliveries.has(key) || deps.isDelivering?.(member.session_id)) {
    return { status: "skipped", detail: "a spawn delivery is already in flight for this member" }
  }
  activeSpawnDeliveries.add(key)
  deps.setDelivering?.(member.session_id, true)
  try {
    return await deliverViaSpawnInner(deps, member)
  } finally {
    activeSpawnDeliveries.delete(key)
    deps.setDelivering?.(member.session_id, false)
  }
}

/**
 * Deliver ALL pending messages for one spawn_push member by resuming its
 * host session once with the framed batch. Two-phase + FIFO-requeue on
 * failure, identical guarantees to the OpenCode push path.
 *
 * Size the engine-selected batch on a private draft. Only publish a drain
 * if the whole frame fits, so a refusal charges no attempts or budgets.
 */
async function deliverViaSpawnInner(deps: SpawnRunnerDeps, member: Member): Promise<SpawnOutcome> {
  const refusal = spawnDeliveryRefusal(member)
  if (refusal) return { status: "skipped", detail: refusal }
  const builder = spawnBuilderFor(member.host)!
  const sameEndpoint = (m: Member) =>
    m.session_id === member.session_id &&
    m.host === member.host &&
    m.host_session_id === member.host_session_id &&
    m.surface === member.surface &&
    !spawnDeliveryRefusal(m)
  type Batch = { ids: string[]; framed: string; cmd: SpawnCommand }
  let batch: Batch | "oversize" | null
  try {
    batch = await deps.withLock((): Batch | "oversize" | null => {
      const state = deps.load()
      const members = Object.values(state.channels).flatMap((c) =>
        c.members.filter((m) => m.session_id === member.session_id),
      )
      if (state.coordination_stopped || !members.length || members.some((m) => !sameEndpoint(m))) return null
      const cmd = builder.buildResumeCommand({ hostSessionId: member.host_session_id!, cwd: deps.cwd })
      const queue = state.queues[member.session_id] ?? []
      if (!queue.length) return null
      // The core selector owns pauses, stale checks, uncertain predecessors,
      // cooldowns and lifetime budgets. Copy only the records drain/prune can
      // change, sharing immutable strings even for large project histories.
      const draft: State = {
        ...state,
        messages: { ...state.messages },
        delivered_to: { ...state.delivered_to },
        queues: { ...state.queues },
        channels: Object.fromEntries(
          Object.entries(state.channels).map(([name, c]) => [name, { ...c, cooldown_until: { ...c.cooldown_until } }]),
        ),
      }
      for (const id of queue) {
        const msg = state.messages[id]
        if (msg) draft.messages[id] = { ...msg }
      }
      const pairs = drainForDelivery(draft, member.session_id)
      const budget = spawnArgvBudget()
      let cost = [cmd.command, ...cmd.args].reduce((sum, arg) => sum + spawnArgumentCost(arg), 64)
      const frames: string[] = []
      for (const { message_id: id, channel_name } of pairs) {
        const frame = formatUntrustedMessage(draft.messages[id]!, channel_name)
        cost += spawnArgumentCost(frame + "\n\n---\n\n")
        if (cost > budget) {
          if (!sizeGuardReported.has(id)) {
            sizeGuardReported.add(id)
            if (sizeGuardReported.size > 2000) sizeGuardReported.delete(sizeGuardReported.values().next().value!)
            deps.recordError(
              "Batch exceeds the spawn argv limit. Reduce message size or switch this member to pull delivery. Message " +
                id,
            )
          }
          return "oversize"
        }
        frames.push(frame)
      }
      const framed = frames.join("\n\n---\n\n")
      if (pairs.length || queue.length !== draft.queues[member.session_id]?.length) {
        // Keep the loaded object's revision token for the store's stale-write guard.
        deps.save(Object.assign(state, draft))
      }
      return pairs.length ? { ids: pairs.map((p) => p.message_id), cmd, framed } : null
    })
  } catch {
    return { status: "failed", detail: "Could not stage delivery. Check the host command and project storage." }
  }
  if (!batch) return { status: "skipped", detail: "No eligible mail for this endpoint." }
  if (batch === "oversize")
    return { status: "skipped", detail: "Batch exceeds the spawn argv limit. Queue left untouched." }
  const { ids, cmd, framed } = batch
  let outcome: SpawnOutcome = {
    status: "uncertain",
    detail: "Host acceptance is uncertain. Inspect the native session before retrying.",
  }
  try {
    const current = deps.load()
    if (
      current.coordination_stopped ||
      !ids.every((id) => {
        const msg = current.messages[id]
        return (
          msg?.delivery_status === "in_flight" &&
          msg.delivery_owner_pid === process.pid &&
          Object.values(current.channels).some(
            (c) => c.id === msg.channel_id && !c.paused && c.members.some(sameEndpoint),
          )
        )
      })
    )
      outcome = { status: "failed", detail: "Coordination is stopped or the endpoint changed. No process launched." }
    else {
      const result = await deps.spawn(cmd, framed)
      if (result.ok) outcome = { status: "delivered", detail: "The host CLI returned success." }
      else if (result.notStarted)
        outcome = {
          status: "failed",
          detail:
            /\bEINVAL\b/.test(result.error) || isWindowsShimPath(cmd.command)
              ? "EINVAL. Set OPENCOMMS_CLAUDE_BIN or OPENCOMMS_CODEX_BIN to a native executable. Windows shims cannot run without a shell."
              : "The host process did not start. Check the executable path and permissions.",
        }
    }
  } catch {
    // A thrown result cannot prove non-delivery.
  }
  try {
    const decision = outcome
    await deps.withLock(() => {
      const state = deps.load()
      if (decision.status === "delivered") commitDelivery(state, member.session_id, ids, "spawn_push")
      else {
        if (decision.status === "failed") requeueFailedDelivery(state, member.session_id, ids)
        else markDeliveryUncertain(state, member.session_id, ids, decision.detail)
        state.errors.push({ at: Date.now(), message: "Spawn delivery " + ids[0] + ". " + decision.detail })
        state.errors = state.errors.slice(-200)
      }
      deps.save(state)
    })
    return outcome
  } catch {
    return {
      status: "uncertain",
      detail: "Could not persist the host result. Inspect the host and storage before retrying.",
    }
  }
}
