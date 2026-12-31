/**
 * The secure (v2) channel of the per-user service, and its client (OC21-A27).
 *
 * Standard TLS 1.3 with an EXTERNAL PRE-SHARED KEY (RFC 8446, section 4.2.11) through Node's TLS and OpenSSL, on its own
 * exact-loopback port. There is no certificate, no private construction and no other cryptography in this file: whoever
 * completes the handshake holds the key for the identity it named, and that is all the handshake says. Everything the
 * service lets that peer do is decided afterwards, by the service, from its own records, and decided again before every
 * effect.
 *
 * Fresh authenticated binding on every connection. Session tickets are switched off (SSL_OP_NO_TICKET), no session is ever
 * offered or accepted, and the service refuses any connection for which its key callback did not run FOR THAT
 * CONNECTION: a connection that did not name an identity and prove its key during its own handshake never gets as far as
 * a hello, let alone a command. (A connection reused from a stateful ticket would skip that callback; the check is what
 * makes a ticket useless even if one existed.)
 *
 * This is isolation from other accounts and from processes that do not hold a key. It is NOT isolation from other
 * processes of the same operating-system account: anything that can read the operator's credential file is the operator.
 */
import { constants, randomBytes } from "node:crypto"
import { createServer as tlsServer, connect as tlsConnect, type TLSSocket } from "node:tls"
import type { Server, Socket } from "node:net"
import { FRAME_LIMIT, FrameReader, ServiceError, encodeFrame, type FailureCode } from "./protocol.js"
import type { RecoveryContext, RegistryPort } from "./registry-recovery.js"
import { SecureAuthority, type Principal } from "./secure-authority.js"
import { readDiscovery, readSecureOperator, SECURE_OPERATOR_FILE, serviceDir, verifyPrivate } from "./state.js"

/** The one suite used. An external PSK in TLS 1.3 is bound to SHA-256 by OpenSSL, so this is the suite that applies. */
export const SECURE_CIPHER = "TLS_AES_128_GCM_SHA256"
export const SECURE_PROTOCOL = 2
const REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/

/** What the secure listener needs to know about the service it belongs to. */
export interface SecureHost {
  identity(): { serviceId: string; generation: number }
  readonly incarnation: string
  readonly stopping: boolean
  leaseHeld(): boolean
  accessFresh(): boolean
  begin(): void
  end(): void
  /** Present only on an owner that has the registry opted in (OC21-A13-T1): content-free facts, asked live every time. */
  registryFacts?(): { supported: true; state: "held" | "released"; hold: string | null; authority: "none" }
  /** The agent catalog's live hold (OC21-A35 S5); present only on an owner that opted in with --agents. */
  agentFacts?(): { supported: true; state: "held" | "released"; hold: string | null }
  /** The passive project view of an owner that opted in (OC21-A36 S1); content free, asked live every time. */
  projectFacts?(): {
    supported: true
    mode: "passive"
    state: "held" | "released"
    hold: string | null
    actions: readonly string[]
  }
}

export interface SecureListenerOptions {
  handshakeMs?: number
  idleMs?: number
  maxConnections?: number
  /** How many connections may be in their handshake at once; more are dropped before any work is done for them. */
  maxPending?: number
  sweepMs?: number
  /**
   * INTERNAL, for isolated tests of the registry's recovery assessment only: when given, the operator role may use
   * registry.review and registry.recover on this listener. It is not part of ServiceOptions, the CLI or any normal owner.
   */
  registry?: RegistryPort
  /** The workspace operations of an owner that opted in to the registry (OC21-A13-T2). Absent: they are not offered. */
  workspace?: WorkspacePort
  /** The agent catalog's operations of an owner that opted in with --agents (OC21-A35 S5). Absent: they are not offered. */
  agents?: AgentPort
  /** The passive project view (OC21-A36 S1). Absent: no project operation is offered. */
  projects?: ProjectPort
}

interface Live {
  socket: TLSSocket
  principal: Principal
  session: string
  order: number
  busy: boolean
}

const CODES = new Set<FailureCode>([
  "not_running",
  "already_running",
  "incompatible_protocol",
  "unauthorized",
  "stale_stop",
  "untrusted_path",
  "unsupported_platform",
  "malformed_state",
  "timeout",
  "unavailable",
  "unsupported",
  "bad_request",
  "stale_discovery",
  "incomplete_stop",
  "secure_unavailable",
  "principal_refused",
])
const asCode = (value: unknown): FailureCode =>
  CODES.has(value as FailureCode) ? (value as FailureCode) : "unavailable"

/**
 * The contexts of operator requests that are being handled RIGHT NOW by a listener, after its recheck. Module-private: the
 * only code that adds to it is the listener's dispatch below, and it removes the context on every exit. The checker is the
 * only thing exported, and it can only answer; there is no way to put a context in from outside this module.
 */
const liveOperatorScopes = new WeakSet<object>()

export function isLiveOperatorScope(context: unknown): boolean {
  return typeof context === "object" && context !== null && liveOperatorScopes.has(context)
}

/**
 * What a workspace request is told about the connection it arrived on (OC21-A13-T2): made here, after the recheck, from the
 * connection alone, and valid only for that synchronous call.
 *
 * Replacement semantics (A27, unchanged): the operator has none, every operator connection is current. A client's newest
 * connection per stable client id is the only current one; an older one is ended at its next request. The registry session is a
 * separate record made by an explicit attach.
 */
export interface WorkspaceContext {
  readonly service_id: string
  readonly generation: number
  readonly role: "operator" | "client"
  /** The public grant selector (a client), unique to that grant. Never a key. */
  readonly selector: string
  /** The scopes of the grant right now (a client). */
  readonly scopes: readonly string[]
  readonly session: string
  readonly order: number
  /** Asked again at the final boundary of an effect: is this very principal still good, right now? */
  readonly stillGood: () => boolean
}
export interface WorkspacePort {
  handle(context: WorkspaceContext, op: string, args: Record<string, unknown>): unknown
}
const liveWorkspaceScopes = new WeakSet<object>()

/**
 * What an agent request is told about the connection it arrived on (OC21-A35 S5): made here, after the recheck, from the connection
 * alone, and valid only for that synchronous call. Everything the agent catalog trusts comes from this and from nothing a peer sent.
 */
export interface AgentContext {
  readonly service_id: string
  readonly generation: number
  readonly incarnation: string
  readonly role: "operator" | "client"
  /** The public grant selector (never a key). */
  readonly selector: string
  readonly scopes: readonly string[]
  readonly session: string
  readonly order: number
  readonly stillGood: () => boolean
}
export interface AgentPort {
  handle(context: AgentContext, op: string, args: Record<string, unknown>): unknown
}
const liveAgentScopes = new WeakSet<object>()

/**
 * What a project request is told about the connection it arrived on (OC21-A36 S1): made here, after the recheck, from the connection
 * alone, and valid only for that synchronous call. It is a view of one live principal, never a record of authority to keep.
 */
export interface ProjectContext {
  readonly service_id: string
  readonly generation: number
  readonly incarnation: string
  readonly role: "operator" | "client"
  readonly selector: string
  readonly scopes: readonly string[]
  readonly session: string
  readonly order: number
  readonly stillGood: () => boolean
}
export interface ProjectPort {
  handle(context: ProjectContext, op: string, args: Record<string, unknown>): unknown
}
const liveProjectScopes = new WeakSet<object>()
export function isLiveProjectScope(context: unknown): boolean {
  return typeof context === "object" && context !== null && liveProjectScopes.has(context)
}
export function isLiveAgentScope(context: unknown): boolean {
  return typeof context === "object" && context !== null && liveAgentScopes.has(context)
}
export function isLiveWorkspaceScope(context: unknown): boolean {
  return typeof context === "object" && context !== null && liveWorkspaceScopes.has(context)
}

export class SecureListener {
  private server: Server | null = null
  private readonly live = new Set<Live>()
  private readonly registry: RegistryPort | null
  /**
   * Connections still in their handshake, by remote port (the accepted TLS socket and the raw one it wraps are different
   * objects, but they are one connection and share its port). An entry leaves when its handshake completes or fails, so
   * this counts handshakes in progress and never an established session.
   */
  private readonly pending = new Map<number, Socket>()
  /** Set only by the key callback of THIS connection's own handshake. */
  private readonly bound = new WeakMap<object, Principal>()
  private sweeper: NodeJS.Timeout | null = null
  private closed = false
  refusedHandshakes = 0

  constructor(
    private readonly host: SecureHost,
    private readonly authority: SecureAuthority,
    private readonly options: SecureListenerOptions = {},
  ) {
    this.registry = this.options.registry ?? null
  }

  listen(): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = tlsServer(
        {
          minVersion: "TLSv1.3",
          maxVersion: "TLSv1.3",
          ciphers: SECURE_CIPHER,
          // No session tickets and no resumption: every connection proves its key again.
          secureOptions: constants.SSL_OP_NO_TICKET,
          handshakeTimeout: this.options.handshakeMs ?? 5000,
          pskCallback: (socket: TLSSocket, identity: string) => {
            const key = typeof identity === "string" && identity.length <= 64 ? this.authority.keyFor(identity) : null
            const principal = key ? this.authority.principalOf(identity) : null
            if (!key || !principal) {
              this.refusedHandshakes++
              return null
            }
            this.bound.set(socket, principal)
            return Buffer.from(key)
          },
        },
        (socket: TLSSocket) => this.accept(socket),
      )
      server.maxConnections = this.options.maxConnections ?? 16
      server.on("tlsClientError", (_error, socket) => {
        // A failed or timed-out handshake ends its connection; Node leaves that to us.
        const port = (socket as TLSSocket).remotePort
        if (port !== undefined) this.pending.delete(port)
        socket.destroy()
      })
      server.on("connection", (raw: Socket) => {
        // Cheap and before any cryptographic work: a flood of half-open handshakes is dropped, never queued.
        const port = raw.remotePort
        if (this.closed || port === undefined || this.pending.size >= (this.options.maxPending ?? 8))
          return void raw.destroy()
        this.pending.set(port, raw)
        raw.once("close", () => {
          if (this.pending.get(port) === raw) this.pending.delete(port)
        })
      })
      server.once("error", reject)
      server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => {
        const address = server.address()
        if (!address || typeof address === "string")
          return reject(new ServiceError("secure_unavailable", "No secure port was bound."))
        this.server = server
        this.sweeper = setInterval(() => this.sweep(), this.options.sweepMs ?? 250)
        this.sweeper.unref()
        resolve(address.port)
      })
    })
  }

  /** Close every connection whose principal is no longer good. Also done before every effect; this is the quick path. */
  sweep(): void {
    for (const item of [...this.live]) if (!this.authority.valid(item.principal)) item.socket.destroy()
  }

  /** The service is stopping: nothing new, everything open is ended. The caller waits for in-flight work first. */
  async close(): Promise<void> {
    this.closed = true
    if (this.sweeper) clearInterval(this.sweeper)
    this.sweeper = null
    for (const item of [...this.live]) item.socket.destroy()
    for (const raw of [...this.pending.values()]) raw.destroy()
    const server = this.server
    this.server = null
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  /**
   * The order of the newest live, CURRENT connection of this public grant selector, or null: a read-only fact about a REAL open
   * connection (not about a grant that was merely issued). A reconnect of the same grant is a new, higher order.
   */
  connectionOrder(selector: string): number | null {
    let best: number | null = null
    for (const item of this.live)
      if (
        item.principal.role === "client" &&
        item.principal.selector === selector &&
        this.authority.valid(item.principal) &&
        this.authority.current(item.principal, item.order) &&
        !item.socket.destroyed
      )
        best = best === null ? item.order : Math.max(best, item.order)
    return best
  }

  stats(): { listening: boolean; connections: number; pending: number; refused: number } {
    return {
      listening: this.server !== null,
      connections: this.live.size,
      pending: this.pending.size,
      refused: this.refusedHandshakes,
    }
  }

  private accept(socket: TLSSocket): void {
    if (socket.remotePort !== undefined) this.pending.delete(socket.remotePort) // its handshake is over
    const principal = this.bound.get(socket)
    // No binding made by THIS connection's own handshake: nothing is said to it and nothing is done for it.
    if (this.closed || this.host.stopping || !principal || socket.getProtocol() !== "TLSv1.3")
      return void socket.destroy()
    const { serviceId, generation } = this.host.identity()
    const item: Live = {
      socket,
      principal,
      session: randomBytes(16).toString("hex"),
      order: this.authority.connect(principal),
      busy: false,
    }
    this.live.add(item)
    socket.setNoDelay(true)
    socket.setTimeout(this.options.idleMs ?? 60_000, () => socket.destroy())
    socket.on("close", () => this.live.delete(item))
    socket.on("error", () => socket.destroy())
    const reader = new FrameReader()
    this.send(item, {
      t: "hello",
      protocol: SECURE_PROTOCOL,
      service_id: serviceId,
      generation,
      incarnation: this.host.incarnation,
      role: principal.role,
      session: item.session,
      order: item.order,
    })
    socket.on("data", (chunk: Buffer) => {
      let frames: unknown[]
      try {
        frames = reader.push(chunk)
      } catch {
        return void socket.destroy()
      }
      for (const frame of frames) {
        if (item.busy) return void socket.destroy() // one request at a time
        item.busy = true
        void this.request(item, frame).finally(() => (item.busy = false))
      }
    })
  }

  private send(item: Live, value: unknown): void {
    try {
      if (!item.socket.destroyed) item.socket.write(encodeFrame(value))
    } catch {
      item.socket.destroy()
    }
  }

  /** Every factor, in one place, before any effect. A failure here ends the connection, not just the request. */
  private recheck(item: Live): void {
    const refuse = (reason: string): never => {
      throw new ServiceError("principal_refused", "This principal is not allowed to do that now.", { reason })
    }
    if (this.host.stopping) throw new ServiceError("unavailable", "The service is stopping.")
    const { serviceId, generation } = this.host.identity()
    if (!serviceId || !Number.isSafeInteger(generation)) refuse("service")
    if (!this.authority.valid(item.principal)) refuse("principal")
    if (!this.authority.current(item.principal, item.order)) refuse("stale_session")
    if (!this.host.leaseHeld()) throw new ServiceError("unavailable", "The service no longer holds its election.")
    if (!this.host.accessFresh())
      throw new ServiceError("unavailable", "The service cannot show that its folder is private right now.")
  }

  private async request(item: Live, frame: unknown): Promise<void> {
    const message = frame as { t?: unknown; id?: unknown; op?: unknown; args?: unknown }
    if (
      !frame ||
      typeof frame !== "object" ||
      message.t !== "req" ||
      typeof message.id !== "string" ||
      !REQUEST_ID.test(message.id) ||
      typeof message.op !== "string" ||
      message.op.length > 64 ||
      (message.args !== undefined &&
        (typeof message.args !== "object" || message.args === null || Array.isArray(message.args)))
    )
      return void item.socket.destroy()
    const id = message.id
    let close = false
    let reply: unknown
    this.host.begin()
    try {
      try {
        this.recheck(item)
      } catch (error) {
        close = true // a session that fails a recheck is finished, whatever the request was
        throw error
      }
      reply = {
        t: "res",
        id,
        ok: true,
        result: this.dispatch(item, message.op, (message.args ?? {}) as Record<string, unknown>),
      }
    } catch (error) {
      reply =
        error instanceof ServiceError
          ? {
              t: "res",
              id,
              ok: false,
              error: {
                code: error.code,
                message: error.message,
                ...(Object.keys(error.detail).length ? { detail: error.detail } : {}),
              },
            }
          : { t: "res", id, ok: false, error: { code: "unavailable", message: "The operation failed." } }
    } finally {
      this.host.end()
    }
    this.send(item, reply)
    if (close) item.socket.end()
  }

  private dispatch(item: Live, op: string, args: Record<string, unknown>): unknown {
    const { serviceId, generation } = this.host.identity()
    const operator = item.principal.role === "operator"
    const need = () => {
      if (!operator) throw new ServiceError("principal_refused", "Only the operator can do that.", { reason: "role" })
    }
    // An operation id is only good for the principal, service instance and generation it was made for.
    const context = [this.host.incarnation, generation, item.principal.selector].join("|")
    switch (op) {
      case "service.status":
        return {
          service_id: serviceId,
          generation,
          incarnation: this.host.incarnation,
          protocol: SECURE_PROTOCOL,
          role: item.principal.role,
          ...(item.principal.client_id ? { client_id: item.principal.client_id } : {}),
          session: item.session,
          order: item.order,
          ...(operator ? { grants: this.authority.activeGrants } : {}),
          ...(this.host.registryFacts ? { registry: this.host.registryFacts() } : {}),
          ...(this.host.agentFacts ? { agents: this.host.agentFacts() } : {}),
          ...(this.host.projectFacts ? { projects: this.host.projectFacts() } : {}),
        }
      case "principal.issue": {
        need()
        return this.authority.issue(context, {
          operation_id: args["operation_id"],
          client_id: args["client_id"],
          lifetime_ms: args["lifetime_ms"],
          scope: args["scope"],
        })
      }
      case "principal.revoke": {
        need()
        const done = this.authority.revoke(context, { operation_id: args["operation_id"], grant_id: args["grant_id"] })
        // Its live connections end now, before they can do another thing.
        this.sweep()
        return done
      }
      case "principal.list":
        need()
        return { grants: this.authority.list() }
      case "registry.review":
      case "registry.recover": {
        const port = this.registry
        if (!port) throw new ServiceError("unsupported", "That operation is not available on the secure channel.")
        need()
        // The operator context is made here, from this live connection after its recheck, and from nothing the peer sent.
        // It exists only for this synchronous call: the dispatch clears it on every exit.
        const context: RecoveryContext = Object.freeze({
          role: "operator" as const,
          service_id: this.host.identity().serviceId,
          generation,
          incarnation: this.host.incarnation,
          session: item.session,
          order: item.order,
        })
        liveOperatorScopes.add(context)
        try {
          return op === "registry.review" ? port.review(context) : port.recover(context, args)
        } finally {
          liveOperatorScopes.delete(context)
        }
      }
      default: {
        const port = this.options.workspace
        if (port && op.startsWith("workspace.")) {
          const context: WorkspaceContext = Object.freeze({
            service_id: serviceId,
            generation,
            role: item.principal.role,
            selector: item.principal.selector,
            scopes: Object.freeze(operator ? [] : (this.authority.scopesOf(item.principal.selector) ?? [])),
            session: item.session,
            order: item.order,
            stillGood: () => this.authority.valid(item.principal) && this.authority.current(item.principal, item.order),
          })
          liveWorkspaceScopes.add(context)
          try {
            return port.handle(context, op, args)
          } finally {
            liveWorkspaceScopes.delete(context)
          }
        }
        const agents = this.options.agents
        if (agents && op.startsWith("agent.")) {
          const context: AgentContext = Object.freeze({
            service_id: serviceId,
            generation,
            incarnation: this.host.incarnation,
            role: item.principal.role,
            selector: item.principal.selector,
            scopes: Object.freeze(operator ? [] : (this.authority.scopesOf(item.principal.selector) ?? [])),
            session: item.session,
            order: item.order,
            stillGood: () => this.authority.valid(item.principal) && this.authority.current(item.principal, item.order),
          })
          liveAgentScopes.add(context)
          try {
            return agents.handle(context, op, args)
          } finally {
            liveAgentScopes.delete(context)
          }
        }
        const projects = this.options.projects
        if (projects && op.startsWith("project.")) {
          const context: ProjectContext = Object.freeze({
            service_id: serviceId,
            generation,
            incarnation: this.host.incarnation,
            role: item.principal.role,
            selector: item.principal.selector,
            scopes: Object.freeze(operator ? [] : (this.authority.scopesOf(item.principal.selector) ?? [])),
            session: item.session,
            order: item.order,
            stillGood: () => this.authority.valid(item.principal) && this.authority.current(item.principal, item.order),
          })
          liveProjectScopes.add(context)
          try {
            return projects.handle(context, op, args)
          } finally {
            liveProjectScopes.delete(context)
          }
        }
        // Nothing else is reachable here: no stop, no user content.
        throw new ServiceError("unsupported", "That operation is not available on the secure channel.")
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The client

export interface SecureBinding {
  service_id: string
  generation: number
  incarnation: string
}

export interface SecureConnectOptions {
  port: number
  binding: SecureBinding
  selector: string
  /** The key, base64url. Held in memory by the caller; never written, printed or logged here. */
  key: string
  timeoutMs?: number
}

function refusal(error: unknown): ServiceError {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (typeof code === "string" && code.startsWith("ERR_SSL"))
    return new ServiceError("principal_refused", "The secure service refused this principal.")
  if (code === "ECONNREFUSED" || code === "ECONNRESET" || code === "ETIMEDOUT")
    return new ServiceError("secure_unavailable", "The secure service could not be reached.")
  return new ServiceError("secure_unavailable", "The secure connection could not be made.")
}

export class SecureClient {
  private readonly reader = new FrameReader()
  private readonly frames: unknown[] = []
  private waiter: (() => void) | null = null
  private busy = false
  private closed = false
  private readonly lostListeners = new Set<() => void>()

  /** Told once when this connection ends, by either side. If it already ended, told now. Returns how to stop listening. */
  onClose(listener: () => void): () => void {
    if (this.closed) {
      listener()
      return () => undefined
    }
    this.lostListeners.add(listener)
    return () => this.lostListeners.delete(listener)
  }

  private constructor(
    private readonly socket: TLSSocket,
    readonly info: { role: "operator" | "client"; session: string; order: number } & SecureBinding,
  ) {
    socket.on("data", (chunk: Buffer) => {
      try {
        this.frames.push(...this.reader.push(chunk))
      } catch {
        socket.destroy()
      }
      this.waiter?.()
    })
    socket.on("close", () => {
      this.closed = true
      this.waiter?.()
      for (const listener of this.lostListeners) listener()
      this.lostListeners.clear()
    })
    socket.on("error", () => socket.destroy())
  }

  static connect(options: SecureConnectOptions): Promise<SecureClient> {
    const timeoutMs = options.timeoutMs ?? 10_000
    return new Promise((resolve, reject) => {
      let settled = false
      let keyUsed = false
      const key = Buffer.from(options.key, "base64url")
      if (key.length !== 32) return reject(new ServiceError("bad_request", "The key is not one this channel can use."))
      const fail = (error: unknown) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        socket.destroy()
        key.fill(0)
        reject(error instanceof ServiceError ? error : refusal(error))
      }
      const socket = tlsConnect({
        host: "127.0.0.1",
        port: options.port,
        minVersion: "TLSv1.3",
        maxVersion: "TLSv1.3",
        ciphers: SECURE_CIPHER,
        secureOptions: constants.SSL_OP_NO_TICKET,
        // No certificate exists to check: the server proves itself by completing the PSK handshake. A session is never offered.
        checkServerIdentity: () => undefined,
        pskCallback: () => {
          keyUsed = true
          return { identity: options.selector, psk: Buffer.from(key) }
        },
      })
      const timer = setTimeout(
        () => fail(new ServiceError("timeout", "The secure service did not answer in time.")),
        timeoutMs,
      )
      socket.once("error", fail)
      // A connection that closes before the greeting is a failure NOW, not after the whole timeout.
      socket.once("close", () =>
        fail(new ServiceError("secure_unavailable", "The secure service closed the connection before it greeted.")),
      )
      const reader = new FrameReader()
      socket.on("data", function first(chunk: Buffer) {
        if (settled) return
        let frames: unknown[]
        try {
          frames = reader.push(chunk)
        } catch {
          return fail(new ServiceError("secure_unavailable", "The secure service sent something unreadable."))
        }
        const hello = frames[0] as Record<string, unknown> | undefined
        if (!hello) return
        socket.off("data", first)
        if (
          !keyUsed ||
          // A key was offered, but that alone says nothing about what was negotiated: the peer must also have presented NO
          // certificate (a certificate-based handshake would have one), on TLS 1.3 and the one suite.
          Object.keys(socket.getPeerCertificate()).length !== 0 ||
          socket.getProtocol() !== "TLSv1.3" ||
          socket.getCipher().name !== SECURE_CIPHER ||
          hello["t"] !== "hello" ||
          hello["protocol"] !== SECURE_PROTOCOL ||
          hello["service_id"] !== options.binding.service_id ||
          hello["generation"] !== options.binding.generation ||
          hello["incarnation"] !== options.binding.incarnation ||
          (hello["role"] !== "operator" && hello["role"] !== "client") ||
          typeof hello["session"] !== "string" ||
          !Number.isSafeInteger(hello["order"])
        )
          return fail(new ServiceError("secure_unavailable", "The secure service is not the one that was asked for."))
        settled = true
        clearTimeout(timer)
        socket.removeListener("error", fail)
        socket.removeAllListeners("close")
        key.fill(0)
        const client = new SecureClient(socket, {
          role: hello["role"],
          session: hello["session"] as string,
          order: hello["order"] as number,
          ...options.binding,
        })
        for (const extra of frames.slice(1)) client.frames.push(extra)
        resolve(client)
      })
    })
  }

  /**
   * The operator's own route: found only from the service folder (the discovery record and the credential file that this
   * incarnation's owner wrote there), and only if the two agree. Nothing is asked of the v1 channel and nothing secret
   * is returned or printed.
   */
  static async operator(options: { dir?: string; timeoutMs?: number } = {}): Promise<SecureClient> {
    const dir = options.dir ?? serviceDir()
    const discovery = readDiscovery(dir)
    if (!discovery?.secure_endpoint)
      throw new ServiceError("secure_unavailable", "No secure channel is announced for this profile.")
    // The file is only used where the privacy check positively covered it.
    const covered = verifyPrivate(dir, [SECURE_OPERATOR_FILE]).some((path) =>
      path.toLowerCase().endsWith(SECURE_OPERATOR_FILE),
    )
    const record = covered ? readSecureOperator(dir) : "damaged"
    if (record === null || record === "damaged")
      throw new ServiceError("secure_unavailable", "The operator credential for this service could not be used.")
    if (
      record.service_id !== discovery.service_id ||
      record.generation !== discovery.generation ||
      record.incarnation !== discovery.incarnation
    )
      throw new ServiceError("secure_unavailable", "The operator credential is not for the service that is running.")
    return SecureClient.connect({
      port: discovery.secure_endpoint.port,
      binding: {
        service_id: discovery.service_id,
        generation: discovery.generation,
        incarnation: discovery.incarnation,
      },
      selector: record.selector,
      key: record.key,
      ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    })
  }

  private async receive(timeoutMs: number): Promise<Record<string, unknown>> {
    const until = Date.now() + timeoutMs
    for (;;) {
      const next = this.frames.shift()
      if (next) return next as Record<string, unknown>
      if (this.closed) throw new ServiceError("unavailable", "The secure connection was closed.")
      const left = until - Date.now()
      if (left <= 0) throw new ServiceError("timeout", "The secure service did not answer in time.")
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left)
        this.waiter = () => {
          clearTimeout(timer)
          resolve()
        }
      })
    }
  }

  /** One request at a time. A connection that fails in the middle is finished: nothing is retried. */
  async call(op: string, args: Record<string, unknown> = {}, timeoutMs = 10_000): Promise<unknown> {
    if (this.busy) throw new ServiceError("bad_request", "One request at a time on a connection.")
    this.busy = true
    try {
      const id = randomBytes(12).toString("hex")
      this.socket.write(encodeFrame({ t: "req", id, op, args }))
      const reply = await this.receive(timeoutMs)
      if (reply["t"] !== "res" || reply["id"] !== id) {
        this.close()
        throw new ServiceError("unavailable", "The secure service sent a reply that does not belong to this request.")
      }
      if (reply["ok"] !== true) {
        const error = (reply["error"] ?? {}) as { code?: unknown; message?: unknown; detail?: Record<string, unknown> }
        throw new ServiceError(asCode(error.code), String(error.message ?? "The operation failed."), error.detail ?? {})
      }
      return reply["result"]
    } catch (error) {
      if (error instanceof ServiceError && (error.code === "timeout" || error.code === "unavailable")) this.close()
      throw error
    } finally {
      this.busy = false
    }
  }

  get isClosed(): boolean {
    return this.closed || this.socket.destroyed
  }

  close(): void {
    this.closed = true
    this.socket.destroy()
    this.waiter?.()
  }
}

export { FRAME_LIMIT }
