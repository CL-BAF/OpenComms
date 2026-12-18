/** Managed ACP v1 sessions over an explicitly configured argv-only stdio agent. */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { randomBytes } from "node:crypto"
import { resolve } from "node:path"
import { runtimeExecutable, managedEnvironment } from "./executable.js"
import { resolveBinaryOverride, isWindowsShimPath } from "../../hosts/spawn-delivery.js"
import { VERSION } from "../../version.js"
import type { AgentHandle, AgentRuntime, PendingPermission, PermissionResponse } from "../runtime.js"
import { RuntimeClaim } from "../runtime.js"
import type { AgentRecord, AgentRuntimeStatus } from "../state.js"

type Row = Record<string, unknown>
class RejectedBeforeExecution extends Error {}

function row(value: unknown): value is Row {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
export interface AcpRuntimeOptions {
  projectDir: string
  /** Explicit operator configuration, e.g. { command:"gemini", args:["--experimental-acp"] }. */
  command?: string
  args?: string[]
  env?: NodeJS.ProcessEnv
  requestTimeoutMs?: number
  turnTimeoutMs?: number
  /** Only the owning coordinator supplies live project state. No process launch on lookup. */
  currentAgent?: (agentId: string) => AgentRecord | undefined
  canSubmit?: () => boolean
  /** Read-only protocol observation, useful for an explicit live verification harness. */
  onSessionUpdate?(params: unknown): void
}

class AcpConnection {
  private next = 0
  private buffer = ""
  private requests = new Map<
    number,
    { resolve(value: Row): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }
  >()
  private permissions = new Map<string, { id: string | number; payload: Row }>()
  private child: ChildProcessWithoutNullStreams
  private native?: RuntimeClaim
  private releaseFailed = false
  private readonly owner: RuntimeClaim
  readonly closed: Promise<void>
  private closing?: Promise<void>
  private alive = true
  private failure?: string
  sessionId: string | null = null
  status: AgentRuntimeStatus = "starting"
  capabilities: Row = {}
  isAlive(): boolean {
    return this.alive
  }
  owns(): boolean {
    return this.alive && this.owner.ownership() === "local" && (!this.native || this.native.ownership() === "local")
  }
  bind(id: string) {
    if (!this.owns() || this.native) throw new Error("ACP connection lost its managed owner.")
    const claim = new RuntimeClaim(this.opts.projectDir, "acp", "session", id)
    claim.claim(this.child.pid)
    this.native = claim
    this.sessionId = id
  }
  private promptPending: Promise<Row> | null = null

  constructor(
    readonly opts: AcpRuntimeOptions,
    command: string,
    args: string[],
    owner: RuntimeClaim,
    worktree: string,
  ) {
    this.owner = owner
    this.child = spawn(command, args, {
      cwd: worktree,
      env: managedEnvironment(opts.env ?? process.env),
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    })
    this.closed = new Promise<void>((resolve) => this.child.once("close", () => resolve())).then(async () => {
      this.fail("ACP managed process closed")
      for (const claim of [this.native, this.owner]) {
        try {
          await claim?.release()
        } catch {
          this.releaseFailed = true
        }
      }
    })
    // Stream decoding preserves UTF-8 characters split across pipe chunks.
    this.child.stdout.setEncoding("utf8")
    this.child.stdout.on("data", (chunk: string) => {
      if (!this.alive) return
      try {
        this.receive(chunk)
      } catch {
        this.fail("ACP protocol processing failed. Inspect the configured runtime.")
        this.child.kill()
      }
    })
    this.child.stdout.on("error", () => this.fail("ACP output stream disconnected"))
    this.child.stderr.on("error", () => this.fail("ACP diagnostic stream disconnected"))
    // Drain diagnostic output without logging host content or credentials.
    this.child.stderr.on("data", () => {})
    this.child.on("error", () => this.fail("ACP agent could not start; check configured executable/argv"))
    this.child.on("exit", () => this.fail("ACP agent disconnected; session outcome is unknown"))
    this.child.stdin.on("error", () => this.fail("ACP input stream disconnected"))
  }
  bindProcess() {
    this.owner.claim(this.child.pid)
  }
  private fail(message: string): void {
    if (!this.alive) return
    this.failure = message
    this.alive = false
    this.status = "stale"
    for (const request of this.requests.values()) {
      clearTimeout(request.timer)
      request.reject(new Error(message))
    }
    this.requests.clear()
    this.permissions.clear()
  }
  private receive(chunk: string): void {
    this.buffer += chunk
    if (Buffer.byteLength(this.buffer, "utf8") > 1_000_000) {
      this.fail("ACP response exceeded bounded protocol buffer")
      this.child.kill()
      return
    }
    for (;;) {
      const end = this.buffer.indexOf("\n")
      if (end < 0) return
      const line = this.buffer.slice(0, end).trim()
      this.buffer = this.buffer.slice(end + 1)
      if (!line) continue
      let message: unknown
      try {
        message = JSON.parse(line)
      } catch {
        this.fail("ACP agent emitted invalid protocol JSON")
        this.child.kill()
        return
      }
      if (!row(message) || message.jsonrpc !== "2.0") {
        this.fail("ACP agent emitted an invalid JSON-RPC envelope")
        this.child.kill()
        return
      }
      if (typeof message.method === "string") {
        if (message.id !== undefined) {
          if (
            message.method === "session/request_permission" &&
            row(message.params) &&
            this.sessionId !== null &&
            this.promptPending &&
            message.params.sessionId === this.sessionId &&
            ((typeof message.id === "string" && /^[^\u0000-\u001f\u007f]{1,512}$/.test(message.id)) ||
              (typeof message.id === "number" && Number.isSafeInteger(message.id)))
          ) {
            // Numeric and string IDs can collide at the operator boundary.
            // Never allow a second request to replace a reviewed payload.
            if ([...this.permissions.values()].some((permission) => String(permission.id) === String(message.id))) {
              this.fail("Duplicate ACP permission identity. Inspect the host before answering.")
              this.child.kill()
              return
            }
            if (this.permissions.size >= 128)
              this.write({
                jsonrpc: "2.0",
                id: message.id,
                error: { code: -32000, message: "Pending operator permission limit reached" },
              })
            else
              this.permissions.set("acp_" + randomBytes(16).toString("hex"), {
                id: message.id,
                payload: message.params,
              })
          } else
            this.write({
              jsonrpc: "2.0",
              id: message.id,
              error: { code: -32601, message: "Client capability unavailable or session identity mismatched" },
            })
        }
        // Observation never interprets host output as workflow control or task completion.
        if (message.method === "session/update" && row(message.params) && message.params.sessionId === this.sessionId) {
          try {
            this.opts.onSessionUpdate?.(message.params)
          } catch {
            /* observers cannot break protocol state */
          }
        }
        continue
      }
      if (typeof message.id !== "number") continue
      const request = this.requests.get(message.id)
      if (!request) continue
      this.requests.delete(message.id)
      clearTimeout(request.timer)
      if (message.error !== undefined && message.result !== undefined)
        request.reject(new Error("Malformed ACP response. Inspect host activity before retrying."))
      else if (message.error !== undefined) {
        const code = row(message.error) && typeof message.error.code === "number" ? message.error.code : "unknown"
        const detail = `ACP request rejected (code ${code}). Inspect host authentication and configuration.`
        request.reject(
          code === -32600 || code === -32601 || code === -32602
            ? new RejectedBeforeExecution(detail)
            : new Error(detail),
        )
      } else if (row(message.result)) request.resolve(message.result)
      else request.reject(new Error("ACP response result must be an object"))
    }
  }
  private write(message: Row): void {
    if (!this.alive) throw new Error("ACP agent is disconnected")
    const wire = `${JSON.stringify(message)}\n`
    if (Buffer.byteLength(wire, "utf8") > 1_000_000)
      throw new RejectedBeforeExecution("ACP request exceeds protocol size limit")
    this.child.stdin.write(wire)
  }
  request(method: string, params: Row, timeoutMs = this.opts.requestTimeoutMs ?? 15_000): Promise<Row> {
    return new Promise((resolve, reject) => {
      const id = ++this.next
      const timer = setTimeout(() => {
        this.requests.delete(id)
        reject(new Error(`ACP ${method} timed out; outcome unknown`))
      }, timeoutMs)
      this.requests.set(id, { resolve, reject, timer })
      try {
        this.write({ jsonrpc: "2.0", id, method, params })
      } catch (error) {
        clearTimeout(timer)
        this.requests.delete(id)
        reject(error)
      }
    })
  }
  async initialize(): Promise<void> {
    const initialized = await this.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "opencomms", version: VERSION },
    })
    if (initialized.protocolVersion !== 1) throw new Error("ACP agent did not negotiate supported protocol version 1")
    this.capabilities = row(initialized.agentCapabilities) ? initialized.agentCapabilities : {}
  }
  handle(roleContext: string, authorized: () => boolean): AgentHandle {
    const connection = this
    const current = () => connection.owns() && authorized() && connection.opts.canSubmit?.() !== false
    return {
      async deliver(framed) {
        if (!current()) return "failed"
        if (connection.promptPending || connection.status !== "idle") return "failed"
        connection.status = "running"
        connection.failure = undefined
        connection.promptPending = connection.request(
          "session/prompt",
          { sessionId: connection.sessionId, prompt: [{ type: "text", text: `${roleContext}\n\n${framed}` }] },
          connection.opts.turnTimeoutMs ?? 180_000,
        )
        try {
          const result = await connection.promptPending
          if (typeof result.stopReason !== "string" || !result.stopReason.trim())
            throw new Error("ACP prompt response lacks stopReason; outcome unknown")
          connection.status = "idle"
          return "delivered"
        } catch (error) {
          const rejected = error instanceof RejectedBeforeExecution
          connection.status = rejected ? "idle" : "stale"
          connection.failure = error instanceof Error ? error.message : "ACP submission outcome is uncertain."
          return rejected ? "failed" : "uncertain"
        } finally {
          connection.promptPending = null
          connection.permissions.clear()
        }
      },
      async abort() {
        if (!connection.owns()) throw new Error("ACP process ownership is unavailable.")
        for (const permission of connection.permissions.values())
          connection.write({ jsonrpc: "2.0", id: permission.id, result: { outcome: { outcome: "cancelled" } } })
        connection.permissions.clear()
        connection.write({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: connection.sessionId } })
        if (connection.promptPending) {
          let timer: ReturnType<typeof setTimeout> | undefined
          try {
            await Promise.race([
              connection.promptPending,
              new Promise<never>((_, reject) => {
                timer = setTimeout(
                  () => reject(new Error("ACP cancellation was not confirmed. Inspect the session.")),
                  3000,
                )
              }),
            ])
          } finally {
            if (timer) clearTimeout(timer)
          }
        }
      },
      async status() {
        return {
          status: connection.owns() ? connection.status : "stale",
          detail: connection.permissions.size ? "awaiting operator permission" : connection.failure,
        }
      },
      async permissionsDrain() {
        if (!current()) return []
        return [...connection.permissions.entries()].map(([id, permission]): PendingPermission => ({
          permission_id: id,
          request: structuredClone(permission.payload),
        }))
      },
      async permissionsRespond(id: string, response: PermissionResponse, authorize) {
        const permission = connection.permissions.get(id)
        if (
          !permission ||
          !connection.promptPending ||
          connection.status !== "running" ||
          (response !== "allow" && response !== "deny") ||
          !current() ||
          authorize?.(permission.payload) === false
        )
          return { ok: false, message: "ACP permission request is absent or expired" }
        const options = Array.isArray(permission.payload.options) ? permission.payload.options.filter(row) : []
        // Never broaden a one-time operator answer into permanent authority.
        const candidate = options.find(
          (option) => option.kind === (response === "allow" ? "allow_once" : "reject_once"),
        )
        const selected =
          candidate &&
          typeof candidate.optionId === "string" &&
          candidate.optionId &&
          options.filter((o) => o.optionId === candidate.optionId).length === 1
            ? candidate
            : undefined
        if (response === "allow" && !selected)
          return { ok: false, message: "ACP host offers no allow_once option; permission was not expanded" }
        connection.permissions.delete(id)
        connection.write({
          jsonrpc: "2.0",
          id: permission.id,
          result: {
            outcome: selected ? { outcome: "selected", optionId: selected.optionId } : { outcome: "cancelled" },
          },
        })
        return { ok: true, message: `ACP permission ${response} answer sent` }
      },
      async stop() {
        try {
          await this.abort()
        } finally {
          await connection.close()
        }
        connection.status = "stopped"
      },
    }
  }
  close(): Promise<void> {
    return (this.closing ??= this.terminate())
  }
  private async terminate(): Promise<void> {
    this.child.kill()
    this.fail("ACP managed process stopped")
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        this.closed,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            this.child.kill("SIGKILL")
            reject(new Error("ACP managed process termination was not confirmed"))
          }, 2_000)
        }),
      ])
      if (this.releaseFailed) throw new Error("ACP stopped, but runtime ownership changed during release.")
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
}

/** One runtime instance owns its managed child sessions; no interactive-session attachment. */
export function createAcpRuntime(opts: AcpRuntimeOptions): AgentRuntime {
  const commandValue = opts.command ?? opts.env?.OPENCOMMS_ACP_COMMAND ?? process.env.OPENCOMMS_ACP_COMMAND
  type Session = {
    connection: AcpConnection
    handle: AgentHandle
    agentId: string
    worktree: string
    matches: (agent: AgentRecord) => boolean
  }
  const sessions = new Map<string, Session>()
  const loading = new Map<string, { agentId: string; worktree: string; result: ReturnType<AgentRuntime["resume"]> }>()
  const connections = new Set<AcpConnection>()
  const retry = new Map<string, { at: number; delay: number }>()
  let stopped = false
  const command = (): { command: string; args: string[] } => {
    if (!commandValue?.trim())
      throw new Error("ACP is not configured. Set OPENCOMMS_ACP_COMMAND to an explicit agent command/argv template.")
    const parsed = resolveBinaryOverride(commandValue, "")
    if (!parsed.command || isWindowsShimPath(parsed.command))
      throw new Error(
        "ACP requires a native executable or node plus a JS entrypoint; Windows .cmd/.bat shell launchers are unsupported",
      )
    const file = runtimeExecutable(parsed.command, opts.env ?? process.env)
    if (!file)
      throw new Error(
        "ACP executable is missing or inaccessible. Use an absolute executable path or trusted PATH entry.",
      )
    return { command: file, args: [...parsed.prependArgs, ...(opts.args ?? [])] }
  }
  const ownership = (rec: AgentRecord) => {
    const resident = rec.host_session_id ? sessions.get(rec.host_session_id) : undefined
    if (resident?.connection.isAlive()) return resident.matches(rec) && resident.connection.owns() ? "local" : "unknown"
    const agent = new RuntimeClaim(opts.projectDir, "acp", "agent", rec.id).ownership()
    if (agent !== "vacant" || !rec.host_session_id) return agent
    return new RuntimeClaim(opts.projectDir, "acp", "session", rec.host_session_id).ownership()
  }
  const connect = async (agentId: string, worktree: string, native?: string): Promise<AcpConnection> => {
    if (stopped) throw new Error("ACP runtime has been shut down.")
    if (!agentId || opts.canSubmit?.() === false)
      throw new Error("Managed launch requires an active project and agent.")
    const launch = command()
    const owner = new RuntimeClaim(opts.projectDir, "acp", "agent", agentId)
    owner.claim()
    let connection: AcpConnection
    try {
      connection = new AcpConnection(opts, launch.command, launch.args, owner, worktree)
    } catch (error) {
      await owner.release()
      throw error
    }
    connections.add(connection)
    void connection.closed.then(() => {
      connections.delete(connection)
      const id = connection.sessionId
      if (id && sessions.get(id)?.connection === connection) sessions.delete(id)
    })
    try {
      connection.bindProcess()
      if (native) connection.bind(native)
      await connection.initialize()
      if (stopped || !connection.owns() || opts.canSubmit?.() === false)
        throw new Error("ACP coordinator is unavailable. Check the project before retrying.")
      return connection
    } catch (error) {
      await connection.close().catch(() => {})
      throw error
    }
  }
  function register(
    connection: AcpConnection,
    agentId: string,
    id: string,
    worktree: string,
    role: string,
    prompt: string,
    record?: AgentRecord,
  ) {
    const current = opts.currentAgent?.(agentId) ?? record
    const member = current?.member_id
    const matches = (rec: AgentRecord) =>
      rec.id === agentId &&
      rec.host === "acp" &&
      rec.runtime === "acp" &&
      resolve(rec.worktree) === worktree &&
      rec.role === role &&
      rec.role_prompt === prompt &&
      rec.host_session_id === id &&
      rec.member_id === member &&
      !rec.model
    if (opts.currentAgent && (!current || !matches(current) || (record && !matches(record))))
      throw new Error("ACP managed identity changed during session registration.")
    const handle = connection.handle("OpenComms role " + role + ": " + prompt, () => {
      if (!opts.currentAgent) return true
      const active = opts.currentAgent(agentId)
      return !!active && matches(active) && !active.lifecycle_operation && ["idle", "running"].includes(active.status)
    })
    sessions.set(id, { connection, handle, agentId, worktree, matches })
    return handle
  }
  const load = async (rec: AgentRecord, id: string, worktree: string): ReturnType<AgentRuntime["resume"]> => {
    let connection: AcpConnection | undefined
    try {
      connection = await connect(rec.id, worktree, id)
      if (connection.capabilities.loadSession !== true)
        throw new Error("ACP agent did not advertise loadSession. The recorded identity was preserved.")
      const response = await connection.request("session/load", { sessionId: id, cwd: worktree, mcpServers: [] })
      if (response.sessionId !== undefined && response.sessionId !== id)
        throw new Error("ACP returned a different identity during session/load.")
      if (stopped || !connection.isAlive()) throw new Error("ACP disconnected while loading the recorded session.")
      connection.status = "idle"
      const handle = register(connection, rec.id, id, worktree, rec.role, rec.role_prompt, rec)
      retry.delete(id)
      return { ok: true, handle }
    } catch (error) {
      await connection?.close().catch(() => {})
      const delay = Math.min((retry.get(id)?.delay ?? 500) * 2, 30_000)
      retry.set(id, { at: Date.now() + delay, delay })
      return { ok: false, message: (error as Error).message }
    }
  }
  return {
    runtime: "acp",
    host: "acp",
    ownership,
    async detect() {
      try {
        command()
        return {
          available: true,
          detail: "ACP command located. Handshake, authentication and model communication remain unverified.",
          providers: [],
        }
      } catch (error) {
        return { available: false, detail: (error as Error).message }
      }
    },
    async create(req) {
      let connection: AcpConnection | undefined
      try {
        if (req.model)
          return {
            ok: false,
            message: "This ACP adapter preserves the host's configured model; explicit model switching is unsupported",
          }
        const worktree = resolve(req.worktree)
        connection = await connect(req.agent_id, worktree)
        const created = await connection.request("session/new", { cwd: worktree, mcpServers: [] })
        if (
          typeof created.sessionId !== "string" ||
          !created.sessionId.trim() ||
          created.sessionId.length > 512 ||
          /[\u0000-\u001f\u007f]/.test(created.sessionId)
        )
          throw new Error("ACP session/new returned no session identity")
        if (sessions.has(created.sessionId) || loading.has(created.sessionId))
          throw new Error("ACP session identity collision. The original managed session was preserved.")
        if (stopped || !connection.isAlive()) throw new Error("ACP disconnected before session registration.")
        connection.bind(created.sessionId)
        connection.status = "idle"
        const result = {
          host_session_id: created.sessionId,
          spawn_cmd_redacted: "<configured ACP executable> (stdio, managed mode)",
        }
        await req.onSessionCreated?.(result)
        if (stopped || !connection.owns()) throw new Error("ACP disconnected during session registration.")
        const handle = register(connection, req.agent_id, created.sessionId, worktree, req.role, req.role_prompt)
        return { ok: true, result, handle }
      } catch (error) {
        if (connection?.sessionId && sessions.get(connection.sessionId)?.connection === connection)
          sessions.delete(connection.sessionId)
        await connection?.close().catch(() => {})
        return { ok: false, message: (error as Error).message }
      }
    },
    async resume(rec: AgentRecord, options) {
      const id = rec.host_session_id
      if (!id || !rec.id || rec.host !== "acp" || rec.runtime !== "acp" || rec.model)
        return { ok: false, message: "ACP managed record has no supported session identity" }
      const worktree = resolve(rec.worktree)
      const existing = sessions.get(id)
      const pending = loading.get(id)
      if (
        (existing && !existing.matches(rec)) ||
        (pending && (pending.agentId !== rec.id || pending.worktree !== worktree))
      )
        return { ok: false, message: "ACP session belongs to a different managed agent or worktree." }
      if (stopped) return { ok: false, message: "ACP runtime has been shut down." }
      if (existing?.connection.isAlive()) {
        if (!existing.connection.owns()) return { ok: false, message: "ACP session ownership cannot be verified." }
        if (existing.connection.status === "stale" && options?.allowReconnect !== false)
          return {
            ok: false,
            message: "ACP turn outcome is uncertain. Inspect the host and stop the managed connection before resuming.",
          }
        return { ok: true, handle: existing.handle }
      }
      if (options?.allowReconnect === false)
        return { ok: false, message: "ACP is disconnected. Explicitly resume the recorded session to reconnect." }
      if (pending) return pending.result
      if (ownership(rec) !== "vacant")
        return { ok: false, message: "Another coordinator owns this ACP session or the claim cannot be verified." }
      const after = retry.get(id)?.at
      if (after && after > Date.now())
        return { ok: false, message: "ACP reconnect is cooling down. Wait before retrying." }
      const result = load(rec, id, worktree)
      loading.set(id, { agentId: rec.id, worktree, result })
      try {
        return await result
      } finally {
        loading.delete(id)
      }
    },
    async shutdownNode() {
      stopped = true
      const results = await Promise.allSettled([...connections].map((connection) => connection.close()))
      sessions.clear()
      retry.clear()
      if (results.some((result) => result.status === "rejected"))
        throw new Error("ACP shutdown was not confirmed for every managed child. Inspect local processes.")
    },
  }
}
