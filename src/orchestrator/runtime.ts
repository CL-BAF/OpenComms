/**
 * Lifecycle contract for explicitly managed agents.
 * Status comes from the host or an owned ACP request; delivery preserves untrusted framing.
 * Processes use argv and env-only secrets. OpenCode models are pinned; ACP keeps its host model.
 */

import { createHash, randomBytes } from "node:crypto"
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, unlinkSync } from "node:fs"
import { join, resolve } from "node:path"
import {
  checkPrivateDirectory,
  documentRevision,
  ensurePrivateDirectory,
  writePrivateFile,
} from "../core/atomic-file.js"
import { projectBinding } from "../core/document.js"
import { processIsGone, sameFile, withProjectLock, withProjectLockSync } from "../core/project-lock.js"
import type { AgentRecord, AgentRuntimeStatus, OrchestratorState } from "./state.js"

/** Errors crossing bridge boundaries use the existing capability/status codes. */
export class RuntimeUnavailable extends Error {
  constructor(
    message: string,
    readonly code: "unsupported" | "temporarily_unavailable" = "temporarily_unavailable",
  ) {
    super(message)
    this.name = "RuntimeUnavailable"
  }
}

export function agentWorktreeDir(projectDir: string, agentId: string): string {
  return join(projectDir, ".opencomms", "agents", agentId, "worktree")
}

function managedIdentity(agent: AgentRecord) {
  return [
    agent.id,
    agent.node_id,
    agent.host,
    agent.runtime,
    agent.host_session_id,
    agent.member_id,
    agent.worktree,
    agent.role,
    agent.role_prompt,
    agent.model,
    agent.restart_count,
    agent.created_at,
    agent.lifecycle_operation?.id,
  ]
}

/** Optimistic precondition for a local operator reviewing a specific agent. */
export function managedRevision(agent: AgentRecord): string {
  return createHash("sha256")
    .update(JSON.stringify(managedIdentity(agent)))
    .digest("hex")
}

/** Reject a stale runtime lookup even when the host reused its native session ID. */
export function sameManagedIdentity(a: AgentRecord, b: AgentRecord): boolean {
  const right = managedIdentity(b)
  return managedIdentity(a).every((value, index) => value === right[index])
}

/** Fail closed before a local factory, host, or managed queue sees an untrusted record. */
export function managedAgentIssue(state: OrchestratorState, agent: AgentRecord, projectDir: string): string | null {
  if (state.local_node_id !== agent.node_id || !state.nodes.some((n) => n.kind === "local" && n.id === agent.node_id))
    return "Remote runtime control is unsupported. Use the session's own coordinator."
  if (agent.host !== agent.runtime || !["opencode", "acp", "codex"].includes(agent.runtime))
    return "Unsupported or mismatched managed host and runtime. Check the agent configuration."
  if (!agent.worktree.trim()) return "The managed workspace is missing. Verify the project before resuming."
  const root = resolve(projectDir)
  const target = resolve(agent.worktree)
  if (target !== root) {
    const invalid = "Managed worktree is missing or outside this project. Inspect the agent's recorded workspace."
    if (!/^agt_[a-f0-9]{24}$/.test(agent.id) || target !== agentWorktreeDir(root, agent.id)) return invalid
    try {
      if (realpathSync(target) !== agentWorktreeDir(realpathSync(root), agent.id)) return invalid
    } catch {
      return invalid
    }
  }
  const member = agent.member_id ?? agent.host_session_id
  if (
    state.agents.some(
      (other) =>
        other.id !== agent.id &&
        other.node_id === agent.node_id &&
        ((member && member === (other.member_id ?? other.host_session_id)) ||
          (agent.host_session_id &&
            agent.runtime === other.runtime &&
            agent.host_session_id === other.host_session_id)),
    )
  )
    return "Managed identity collision. Resolve duplicate member or host session IDs before continuing."
  return null
}

/** Least-privilege spawn inputs (all validated by the API layer first). */
export interface SpawnRequest {
  agent_id: string
  name: string
  role: string
  role_prompt: string
  worktree: string
  /** "provider/model"; REQUIRED for runtimes whose server default is unverified. */
  model?: string
  provider_config?: Record<string, unknown>
  /** Persist the native session ID before the first prompt. Rejection must prevent submission. */
  onSessionCreated?: (result: SpawnResult) => Promise<void>
}

export interface SpawnResult {
  /** Runtime-native session/thread id (persisted as AgentRecord.host_session_id). */
  host_session_id: string
  /** Redacted argv for the record (secrets replaced). */
  spawn_cmd_redacted: string
}

/** One managed agent; delivery, interruption and stop must report host outcomes. */
export interface AgentHandle {
  /** Inspect and stop a previously created session even when new prompts are unavailable. */
  readonly delivery_blocker?: string
  /** Hand one FRAMED batch to the agent (OpenComms framing, envelope intact). */
  deliver(framed: string): Promise<"delivered" | "failed" | "uncertain">
  /** Best-effort interrupt of the current turn. */
  abort(): Promise<void>
  /** Best-effort status snapshot (event stream remains the authority). */
  status(): Promise<{ status: AgentRuntimeStatus; detail?: string }>
  /** null means unsupported host permissions, never an empty approval list. */
  permissionsDrain?(): Promise<PendingPermission[] | null>
  /** Answer ONE pending permission prompt (operator-only action upstream). */
  permissionsRespond?(
    permissionId: string,
    response: PermissionResponse,
    authorize?: (request: unknown) => boolean,
  ): Promise<{ ok: boolean; message: string }>
  /** Stop this agent; force behavior depends on the host. */
  stop(force?: boolean): Promise<void>
}

/**
 * A pending host permission prompt. OpenCode uses /permission and
 * /permission/:requestID/reply; ACP maps session/request_permission here.
 */
export interface PendingPermission {
  permission_id: string
  /** Runtime-native request payload (tool name, args summary, etc.). */
  request: unknown
}

export type PermissionResponse = "allow" | "deny"

export interface RuntimeDetectResult {
  available: boolean
  version?: string
  detail?: string
  /** Provider/model catalog for the runtimes listing endpoint (cached by caller). */
  providers?: Array<{ provider: string; models: string[] }>
}

export type RuntimeOwnership = "local" | "other" | "vacant" | "unknown"

/** Only accept a small, stable, single-link ownership document. Never log its contents. */
export function readRuntimeReceipt(path: string, maxBytes = 4096): unknown {
  const revision = documentRevision(path, maxBytes)
  if (revision === null) return null
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const current = fstatSync(fd, { bigint: true })
    if (current.nlink !== 1n || current.size > maxBytes || !sameFile(current, lstatSync(path, { bigint: true })))
      throw new RuntimeUnavailable("Inspect the managed runtime receipt. Linked or changing files are unsafe.")
    const raw = readFileSync(fd, "utf8")
    if (revision !== documentRevision(path, maxBytes))
      throw new RuntimeUnavailable("Runtime ownership changed during inspection.")
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw new RuntimeUnavailable("Malformed runtime receipt.")
    return parsed
  } finally {
    closeSync(fd)
  }
}

/**
 * Cross-coordinator ownership of a managed child or native session. Timeouts and
 * heartbeats are never grounds for taking control. Only confirmed death of both
 * known processes or release after child close permits a new claim.
 */
export class RuntimeClaim {
  private readonly root: string
  private readonly dir: string
  private readonly key: string
  private readonly file: string
  private readonly nonce = randomBytes(16).toString("hex")
  private held = false
  constructor(projectDir: string, provider: "opencode" | "acp", kind: "serve" | "agent" | "session", identity = "") {
    this.root = join(resolve(projectDir), ".opencomms")
    this.dir = join(this.root, "runtime-owners")
    this.key = createHash("sha256")
      .update(JSON.stringify([projectBinding(projectDir), provider, kind, identity]))
      .digest("hex")
    this.file = join(this.dir, this.key + ".json")
  }
  ownership(): RuntimeOwnership {
    try {
      checkPrivateDirectory(this.root)
      checkPrivateDirectory(this.dir)
      const record = readRuntimeReceipt(this.file, 512) as {
        version?: unknown
        key?: unknown
        pid?: unknown
        child?: unknown
        nonce?: unknown
      } | null
      if (!record) return this.held ? "unknown" : "vacant"
      const validPid = (value: unknown): value is number =>
        Number.isSafeInteger(value) && Number(value) > 0 && Number(value) <= 0x7fffffff
      if (
        record.version !== 1 ||
        record.key !== this.key ||
        !validPid(record.pid) ||
        !(record.child === null || validPid(record.child)) ||
        typeof record.nonce !== "string" ||
        !/^[a-f0-9]{32}$/.test(record.nonce)
      )
        return "unknown"
      if (record.pid === process.pid && record.nonce === this.nonce) return "local"
      if (this.held) return "unknown"
      if (!processIsGone(record.pid) || (record.child !== null && !processIsGone(record.child))) return "other"
      return "vacant"
    } catch {
      return "unknown"
    }
  }
  /** Reserve before launch, then attach the child PID before the first protocol operation. */
  claim(child?: number): void {
    ensurePrivateDirectory(this.root)
    ensurePrivateDirectory(this.dir)
    withProjectLockSync(this.dir, () => {
      const current = this.ownership()
      if (current !== (this.held ? "local" : "vacant"))
        throw new RuntimeUnavailable(
          "Runtime ownership collision. Inspect the original coordinator and owned process before retrying.",
        )
      writePrivateFile(
        this.file,
        JSON.stringify({ version: 1, key: this.key, pid: process.pid, child: child ?? null, nonce: this.nonce }),
      )
      this.held = true
    })
  }
  async release(): Promise<void> {
    if (!this.held) return
    checkPrivateDirectory(this.root)
    await withProjectLock(this.dir, () => {
      if (this.ownership() !== "local")
        throw new RuntimeUnavailable("Runtime ownership changed. The other claim was preserved.")
      unlinkSync(this.file)
      this.held = false
    })
  }
}

export interface AgentRuntime {
  readonly runtime: string
  readonly host: string
  /** Inspect existing process ownership without launching a host or taking a claim. */
  ownership?(record: AgentRecord): RuntimeOwnership
  detect(): Promise<RuntimeDetectResult> | RuntimeDetectResult
  create(
    req: SpawnRequest,
  ): Promise<
    | { ok: true; result: SpawnResult; handle: AgentHandle }
    | { ok: false; message: string; result?: SpawnResult; uncertain?: boolean }
  >
  /** Passive health checks and stop/permission actions may not start a new host process. */
  resume(
    rec: AgentRecord,
    options?: { allowReconnect?: boolean },
  ): Promise<{ ok: true; handle: AgentHandle } | { ok: false; message: string }>
  /** Stop everything this runtime owns on the node (serve shutdown, etc.). */
  shutdownNode(): Promise<void>
}

type Factory = () => AgentRuntime
const registry = new Map<string, Factory>()

/** Register a runtime factory, replacing any existing registration. */
export function registerRuntime(runtime: string, factory: Factory): void {
  registry.set(runtime, factory)
}

export function getRuntime(runtime: string): AgentRuntime | null {
  const factory = registry.get(runtime)
  return factory ? factory() : null
}

export function registeredRuntimes(): string[] {
  return [...registry.keys()]
}
