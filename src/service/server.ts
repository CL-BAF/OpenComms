/**
 * The per-user service: one elected owner per profile, reachable only on 127.0.0.1, speaking an
 * authenticated protocol.
 *
 * Mutual proof first: the service shows it holds this profile's secret before the client sends its own proof,
 * so a rogue listener on the discovered port is caught. After that every frame in both directions carries a
 * MAC bound to the protocol, this exact incarnation, the session, the operation, a sequence number and the
 * payload (HKDF-SHA-256 keys, HMAC-SHA-256 tags, constant-time comparison). Nothing is ever accepted
 * unauthenticated, and no authority is claimed by a client: every authenticated session of this user is the owner.
 */
import { randomBytes } from "node:crypto"
import { createServer, type Server, type Socket } from "node:net"
import { OwnershipError, RuntimeLease } from "../runtime/ownership.js"
import type { Inspection } from "../runtime/passive.js"
import { AccessEvidence, type AccessOptions } from "./access-evidence.js"
import { SecureAuthority } from "./secure-authority.js"
import { SecureListener, type SecureListenerOptions } from "./secure-transport.js"
import { WorkspaceService } from "./workspace-service.js"
import { AgentService } from "./agents-service.js"
import { ProjectService } from "./project-service.js"
import { ServiceClient } from "./client.js"
import {
  FRAME_LIMIT,
  FrameReader,
  OPERATIONS,
  PROTOCOL,
  ServiceError,
  deriveKeys,
  encodeFrame,
  equalMac,
  frameMac,
  hmac,
  negotiate,
  transcript,
  type Binding,
  type FailureCode,
} from "./protocol.js"
import {
  CREDENTIAL_FILE,
  DISCOVERY_FILE,
  LOCK_FILE,
  SECURE_OPERATOR_FILE,
  STATE_FILE,
  nextGeneration,
  removeCredential,
  removeSecureOperator,
  secureOperatorPreflight,
  writeSecureOperator,
  removeDiscovery,
  serviceDir,
  assertControlsBounded,
  assertNoRedirect,
  matchesPublishedCredential,
  readDiscovery,
  readState,
  retainedSubject,
  writeStopResult,
  type StopOutcome,
  verifyPrivate,
  writeCredential,
  writeDiscovery,
  type Discovery,
  type ServiceState,
} from "./state.js"

/** How long a start waits for a holder of the election to prove it is a ready service (probe time may add to it). */
export const READINESS_DEFAULT_MS = 8000
const READINESS_FLOOR_MS = 200
/** An option can shorten the configured interval, never lengthen it; a value that is not a finite number is ignored. */
export const readinessWindow = (requested: number | undefined): number =>
  typeof requested === "number" && Number.isFinite(requested)
    ? Math.min(READINESS_DEFAULT_MS, Math.max(READINESS_FLOOR_MS, requested))
    : READINESS_DEFAULT_MS

const RETAINED_FILES = [STATE_FILE, LOCK_FILE, DISCOVERY_FILE, CREDENTIAL_FILE]

/** How a stop ended, once it has. Anything but a clean, protected, fully accounted end is not clean. */
export interface StopSummary {
  unsettled: number
  helpers: number
  cleanup_failed: boolean
  /** Protection (election, published objects, identity, unexpired access proof) was not shown to hold at the last step. */
  protection_lost: boolean
  /** Ending the access checks itself failed, so the count of helpers is a floor, not a fact. */
  helper_accounting_failed: boolean
}

/** Why a stop began. The first one to begin is the cause; a later one never replaces it. */
export type StopCause =
  | "requested" // an authenticated service.stop request was accepted
  | "signal" // the foreground process was asked to end
  | "local" // a direct call to stop()
  | "lost_election"
  | "records_changed"
  | "access_lost"

export interface ServiceOptions {
  /** The service folder. Defaults to the current profile's. */
  dir?: string
  /** The build's version string, reported to clients. */
  version: string
  /** Time allowed for a connection to complete its handshake. */
  handshakeMs?: number
  /** A connection with no traffic for this long is closed. */
  idleMs?: number
  /** Connections accepted at once. */
  maxConnections?: number
  /** How long a stop waits for operations already running. */
  drainMs?: number
  /** How often the owner re-checks that it still holds the election. */
  leaseCheckMs?: number
  /** How long a start waits out contention for the election's mutex before giving up. */
  contentionMs?: number
  /**
   * How long a start that finds the election held waits for the holder to prove it is a ready service. The configured
   * interval is at most READINESS_DEFAULT_MS (this can only shorten it); the OS and the probe itself may add latency.
   * already_running is never reported without that proof.
   */
  readinessMs?: number
  /**
   * How the folder's private access is kept proven while serving. The defaults are 60 s between inspections and 120 s of
   * trust at most, 15 s per inspection and 5 s between starts; a value can only shorten them. `platform`, `inspect`,
   * `facts`, `uid` and the clocks are controlled fixtures for tests; nothing outside this option can reach them.
   */
  access?: Partial<Omit<AccessOptions, "dir" | "names" | "tickMs">>
  /**
   * Opt in to the secure (v2) channel: a second exact-loopback listener speaking TLS 1.3 with an external pre-shared key.
   * Never silent: if it is asked for and cannot be provided the start fails with secure_unavailable, and the plain (v1)
   * channel is never used in its place. `monotonic` is only for tests that need to age a grant without waiting.
   */
  secure?: boolean | (Omit<SecureListenerOptions, "registry" | "agents" | "projects"> & { monotonic?: () => number })
  /**
   * Opt in to registry recovery on the protected channel (OC21-A13-T1). Only with `secure`: asked for without it the start
   * fails with secure_unavailable and nothing is started. The registry begins held on every start; see workspace-service.ts.
   */
  registry?: boolean
  /**
   * Opt in to the agent catalog on the protected channel (OC21-A35 S5). Only with `secure` AND `registry`: asked for without either, the
   * start fails with secure_unavailable and nothing is started. The catalog uses the SAME workspace registry and begins held.
   */
  agents?: boolean
  /**
   * Opt in to the passive project view on the protected channel (OC21-A36 S1). Only with `secure` AND `registry` AND `agents`: asked for
   * without any of them, the start fails with secure_unavailable and nothing is started. It reads saved state of one authorized
   * registration at a time and never opens, leases, wakes, queues or writes anything.
   */
  projects?: boolean
  /**
   * INTERNAL, a controlled fixture for isolated tests of the project view only: the read of one project's saved state. A normal owner
   * never passes it, and nothing outside this option can reach it.
   */
  projectInspect?: (root: string) => Inspection
}

interface Session {
  id: string
  label: string
  connectedAt: number
}

const HEX32 = /^[0-9a-f]{32}$/

export class ServiceServer {
  readonly dir: string
  /** A new random value at every start, so a stale client or stop request can be told apart. */
  readonly incarnation = randomBytes(16).toString("hex")
  private readonly lease: RuntimeLease
  private readonly sockets = new Set<Socket>()
  private readonly sessions = new Map<string, Session>()
  private server: Server | null = null
  private secret = ""
  private state: ServiceState | null = null
  /** The identity of the folder and every record as published at readiness, and how many checks in a row disagreed. */
  private published: string | null = null
  private retainedMisses = 0
  private access: AccessEvidence | null = null
  private retained: string[] = RETAINED_FILES
  private authority: SecureAuthority | null = null
  private secureListener: SecureListener | null = null
  private workspace: WorkspaceService | null = null
  private agentService: AgentService | null = null
  private projectService: ProjectService | null = null
  /** Why the service stopped itself because of its folder's access, if it did. */
  private accessStop: string | null = null
  /** The start has finished: the watchdog is installed and the service has been reported ready. */
  private ready = false
  private discovery: Discovery | null = null
  private startedAt = 0
  private inFlight = 0
  private stopping = false
  /** The one outcome of stopping: concurrent and later callers all see exactly this result or this failure. */
  private stopOutcome: Promise<{ unsettled: number; helpers?: number }> | null = null
  private cause: StopCause | null = null
  private summary: StopSummary | null = null
  /** Set by the last fenced step of a stop: whether protection held there. Unset (null) is "not shown to have held". */
  private protectedAtEnd: boolean | null = null
  /** Set the instant a stop is accepted: no new connection or request is admitted from then on. */
  private refusing = false
  private watchdog: NodeJS.Timeout | null = null
  private done!: () => void
  private readonly finished = new Promise<void>((resolve) => (this.done = resolve))

  constructor(private readonly options: ServiceOptions) {
    this.dir = options.dir ?? serviceDir()
    this.lease = new RuntimeLease(this.dir)
    // The operator credential is protected like the other records, but only a secure service has one.
    if (options.secure) this.retained = [...RETAINED_FILES, SECURE_OPERATOR_FILE]
  }

  /** Elect, prove the folder is private, bind, and announce only once the lease is confirmed. */
  async start(): Promise<Discovery> {
    if (this.options.registry === true && !this.options.secure)
      throw new ServiceError(
        "secure_unavailable",
        "Registry recovery needs the protected channel (--secure). Nothing was started.",
      )
    if (this.options.agents === true && !(this.options.secure && this.options.registry === true))
      throw new ServiceError(
        "secure_unavailable",
        "The agent catalog needs the protected channel and the registry (--secure --registry). Nothing was started.",
      )
    if (
      this.options.projects === true &&
      !(this.options.secure && this.options.registry === true && this.options.agents === true)
    )
      throw new ServiceError(
        "secure_unavailable",
        "The project view needs the protected channel, the registry and the agent catalog (--secure --registry --agents). Nothing was started.",
      )
    verifyPrivate(this.dir, [STATE_FILE, LOCK_FILE, DISCOVERY_FILE, CREDENTIAL_FILE], true)
    this.access = new AccessEvidence(
      {
        dir: this.dir,
        names: this.retained,
        tickMs: this.options.leaseCheckMs ?? 1000,
        ...this.options.access,
      },
      {
        held: () => this.heldSafely(),
        subject: () => retainedSubject(this.dir, this.retained),
        published: () => this.published,
        stopping: () => this.stopping || this.refusing,
        loss: (reason) => {
          this.accessStop ??= reason
          // While the service is still starting, its own start ends the attempt (once), not this notice.
          if (!this.ready) return
          this.refusing = true
          this.server?.close()
          void this.stop("access_lost").catch(() => undefined)
        },
      },
    )
    // Before the election is touched: a control record that is oversized, linked or not an ordinary file fails the
    // start closed, so the lease's own (unbounded) read of an election record never sees one, and nothing is replaced.
    assertControlsBounded(this.dir)
    // Only contention for the election's short mutex is waited out, and only for a bounded time: a winner that is
    // still publishing (a slow permission check on Windows) holds it. Nothing has been changed yet, so retrying
    // is safe; any other failure is final. The answer "already running" needs the live winner to be seen.
    const deadline = Date.now() + (this.options.contentionMs ?? 10_000)
    for (;;) {
      try {
        this.lease.acquire()
        break
      } catch (error) {
        if (error instanceof OwnershipError && error.kind === "contended" && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 25))
          continue
        }
        if (error instanceof OwnershipError) {
          // A live process holding the election says nothing about what it is. It is a running service only if it
          // proves so: an authenticated, bounded status exchange over the credential only a real service holds.
          // An election record that cannot be read says nothing about who holds it: that is reported as unknown,
          // and nothing is changed or taken over.
          if (error.kind === "busy" && typeof error.owner_pid === "number") {
            if (await this.incumbentReady(readinessWindow(this.options.readinessMs)))
              throw new ServiceError("already_running", "A service is already running for this profile.")
            throw new ServiceError(
              "unavailable",
              "A process holds the service election but did not prove it is a ready service. Nothing was changed or stopped.",
            )
          }
          if (error.kind === "busy")
            throw new ServiceError(
              "unavailable",
              "The election record could not be read, so it is not known whether a service is running. Nothing was changed.",
            )
          if (error.kind === "contended")
            throw new ServiceError("timeout", "Another process held the election too long to decide.")
          throw new ServiceError("unavailable", error.message)
        }
        throw error
      }
    }
    try {
      // Every durable change below runs inside the election's own guard: the lease is checked, with the mutex held,
      // immediately before the change, so a displaced owner can never write over a successor.
      const made = this.lease.fenced(() => {
        // A secure start that cannot own the operator credential slot is refused BEFORE the generation advances.
        if (this.options.secure) secureOperatorPreflight(this.dir)
        return { state: nextGeneration(this.dir), secret: writeCredential(this.dir, this.incarnation) }
      })
      this.state = made.state
      this.secret = made.secret
      const port = await this.listen()
      let securePort: number | null = null
      if (this.options.secure) securePort = await this.startSecure(made.state.service_id, made.state.generation)
      this.startedAt = Date.now()
      this.discovery = {
        schema_version: 1,
        service_id: made.state.service_id,
        generation: made.state.generation,
        incarnation: this.incarnation,
        protocol: { min: PROTOCOL.min, max: PROTOCOL.max },
        version: this.options.version,
        endpoint: { host: "127.0.0.1", port },
        ...(securePort !== null
          ? {
              secure_endpoint: {
                host: "127.0.0.1" as const,
                port: securePort,
                protocol: 2 as const,
                incarnation: this.incarnation,
              },
            }
          : {}),
        pid: process.pid,
        started_at: this.startedAt,
      }
      // Publishing is one guarded step, and readiness is confirmed again after it.
      this.lease.fenced(() => {
        writeDiscovery(this.dir, this.discovery!)
        // The access proof starts when this inspection starts, not when it ends.
        const began = this.access!.begin()
        verifyPrivate(this.dir, this.retained)
        // Throwing here ends the start through the one catch below: no teardown is run from inside the publication.
        if (!this.access!.confirm(began))
          throw new ServiceError("unavailable", "The service folder's privacy could not be shown in time.")
        // The evidence of what was published is taken here, under the same guard and the same verdict, so a failure
        // anywhere in the start leaves nothing behind that could be mistaken for it (the catch below clears it).
        this.published = retainedSubject(this.dir, this.retained)
      })
      if (!this.heldSafely())
        throw new ServiceError("unavailable", "The election was lost before the service was ready.")
      // Readiness is reported only on proof that is still good and was never lost, and only with the objects published.
      if (
        !this.access.valid() ||
        this.accessStop !== null ||
        retainedSubject(this.dir, this.retained) !== this.published
      )
        throw new ServiceError(
          "unavailable",
          "The service folder's privacy could not be shown, so the service did not start.",
        )
    } catch (error) {
      this.published = null
      try {
        await this.teardown()
      } catch (cleanup) {
        // The failure that ended the start stays the answer; a failed cleanup is kept beside it, not lost.
        if (error instanceof Error && error.cause === undefined) error.cause = cleanup
      }
      throw error
    }
    // A service that loses its lease, or cannot tell, must stop serving: nothing it says would still be true.
    this.watchdog = setInterval(() => {
      if (this.stopping) return
      try {
        if (!this.heldSafely()) return void this.stop("lost_election").catch(() => undefined)
        // Records are judged on two checks in a row, so one moment of contention never shuts a healthy service down.
        this.retainedMisses = this.retainedIntact() ? 0 : this.retainedMisses + 1
        if (this.retainedMisses >= 2) return void this.stop("records_changed").catch(() => undefined)
        this.access?.tick()
      } catch {
        // Nothing the loop does may escape it: a check that fails to run is a reason to stop, never an uncaught error.
        void this.stop("records_changed").catch(() => undefined)
      }
    }, this.options.leaseCheckMs ?? 1000)
    this.watchdog.unref()
    this.ready = true
    return this.discovery
  }

  /**
   * Whether the holder of the election is a ready service, shown by mutual proof and a status reply. A winner that is
   * still publishing is waited for, for a bounded time. A failure that cannot clear on its own ends the wait at once.
   */
  private async incumbentReady(windowMs: number): Promise<boolean> {
    const until = Date.now() + windowMs
    const final = new Set(["unauthorized", "untrusted_path", "malformed_state", "incompatible_protocol"])
    while (Date.now() < until) {
      try {
        const client = await ServiceClient.connect({
          dir: this.dir,
          name: "election-check",
          timeoutMs: Math.min(1500, Math.max(200, until - Date.now())),
        })
        try {
          await client.call("service.status")
          return true
        } finally {
          client.close()
        }
      } catch (error) {
        if (error instanceof ServiceError && final.has(error.code)) return false
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    return false
  }

  /** Whether the election is still ours. A check that itself fails is treated as lost, never as held. */
  private heldSafely(): boolean {
    try {
      return this.lease.verify()
    } catch {
      return false
    }
  }

  /**
   * Everything this service published is still there and still its own: the folder and access are private, the
   * durable identity is the one it started with, and the discovery record and credential still name this
   * incarnation. Each is checked on its own, so one file disappearing never hides another problem. Any doubt is
   * "no", and the service stops serving rather than answer on records it can no longer vouch for.
   */
  private retainedIntact(): boolean {
    try {
      // The elected service checks its own records under the current access proof.
      // Client admission uses readCredential and must obtain an independent verdict.
      if (!this.access?.valid() || this.published === null) return false
      assertNoRedirect(this.dir)
      if (retainedSubject(this.dir, this.retained) !== this.published) return false
      const identity = readState(this.dir)
      const mine = this.state
      if (
        !mine ||
        identity === "missing" ||
        identity === "malformed" ||
        identity.service_id !== mine.service_id ||
        identity.generation !== mine.generation
      )
        return false
      if (readDiscovery(this.dir)?.incarnation !== this.incarnation) return false
      return matchesPublishedCredential(this.dir, this.incarnation, this.secret)
    } catch {
      return false
    }
  }

  /** Resolves when the service has fully stopped. */
  whenStopped(): Promise<void> {
    return this.finished
  }

  /**
   * Stop accepting, let running operations finish for a bounded time, report any that did not, then remove
   * only this incarnation's records and give the election back.
   */
  stop(cause: StopCause = "local"): Promise<{ unsettled: number; helpers?: number }> {
    this.cause ??= cause
    return (this.stopOutcome ??= this.runStop())
  }

  /** Why the service stopped (or is stopping); null while it is running. */
  get stopCause(): StopCause | null {
    return this.cause
  }

  /** How the stop ended, once it has: what was still running, what helper did not end, and whether cleanup failed. */
  get stopSummary(): StopSummary | null {
    return this.summary
  }

  private async runStop(): Promise<{ unsettled: number; helpers?: number }> {
    this.stopping = true
    if (this.watchdog) clearInterval(this.watchdog)
    const until = Date.now() + (this.options.drainMs ?? 2000)
    while (this.inFlight > 0 && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 10))
    const unsettled = this.inFlight
    // An access inspection still running is told to stop and waited for, within a bound; one that does not end is counted.
    // A stop of the checks that itself fails is indeterminate, and indeterminate is never zero.
    let helpers = 0
    let accountingFailed = false
    try {
      helpers = (await this.access?.stop()) ?? 0
    } catch {
      helpers = 1
      accountingFailed = true
    }
    const asked = this.cause === "requested"
    let cleanupFailed = false
    try {
      await this.teardown(() => {
        // Judged NOW, in the last fenced step and before anything is undone, after every wait: the election, the
        // published objects, the identity and the unexpired access proof all hold at this instant. Earlier protection
        // proves nothing about this one. After a loss nothing is written, and the reader is left with "unknown".
        this.protectedAtEnd = this.protectionHolds()
        if (!asked || !this.protectedAtEnd) return null
        return (failed: boolean) => {
          const outcome: StopOutcome = failed
            ? "cleanup_failed"
            : unsettled > 0 || helpers > 0
              ? "unsettled"
              : "complete"
          try {
            writeStopResult(this.dir, {
              schema_version: 1,
              service_id: this.state!.service_id,
              generation: this.state!.generation,
              incarnation: this.incarnation,
              outcome,
              unsettled: Math.min(unsettled, 1024),
              helpers: Math.min(helpers, 8),
            })
          } catch {
            /* an unwritten record is read as "unknown", never as clean */
          }
        }
      })
    } catch (error) {
      cleanupFailed = true
      throw error
    } finally {
      this.summary = {
        unsettled,
        helpers,
        cleanup_failed: cleanupFailed,
        protection_lost: this.protectedAtEnd !== true,
        helper_accounting_failed: accountingFailed,
      }
      this.done() // whoever waits for the stop is released even if a cleanup step failed
    }
    return helpers > 0 ? { unsettled, helpers } : { unsettled }
  }

  /** Every step runs even if an earlier one fails, so the election is always given back. */
  /** Ownership, the published objects, the access proof and the service identity all hold right now. */
  private protectionHolds(): boolean {
    try {
      if (!this.heldSafely() || !this.access?.holdsAtStop()) return false
      if (this.published === null || retainedSubject(this.dir, this.retained) !== this.published) return false
      const identity = readState(this.dir)
      return (
        identity !== "missing" &&
        identity !== "malformed" &&
        this.state !== null &&
        identity.service_id === this.state.service_id &&
        identity.generation === this.state.generation
      )
    } catch {
      return false
    }
  }

  private async teardown(record?: () => ((failed: boolean) => void) | null): Promise<void> {
    let first: unknown
    const steps: Array<() => void | Promise<void>> = [
      // The secure channel ends first: its listener and connections close and every grant is gone with it.
      async () => {
        this.authority?.close()
        this.projectService?.close()
        await this.secureListener?.close()
      },
      () => this.sockets.forEach((socket) => socket.destroy()),
      () => new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve())),
      // Only while the election is still ours, and with the mutex held: a successor's records are never touched. The
      // record of a requested stop is the last thing written in the same hold, before the election is given back.
      () =>
        this.lease.fenced(() => {
          let failed = first !== undefined
          // Protection is judged here, with the election held and BEFORE anything is removed (removal itself changes the
          // objects that are being protected); the record is only written, afterwards, if it held.
          const write = record?.() ?? null
          try {
            removeCredential(this.dir, this.incarnation)
            removeDiscovery(this.dir, this.incarnation)
            removeSecureOperator(this.dir, this.incarnation)
          } catch (error) {
            failed = true
            throw error
          } finally {
            write?.(failed)
          }
        }),
      () => this.lease.release(),
    ]
    for (const step of steps) {
      try {
        await step()
      } catch (error) {
        first ??= error
      }
    }
    this.server = null
    if (first) throw first
  }

  /**
   * The secure channel of this incarnation: its operator credential (created exclusively, fenced, private from its first
   * byte) and its listener. Any failure is secure_unavailable, and the start that asked for it ends there.
   */
  private async startSecure(serviceId: string, generation: number): Promise<number> {
    try {
      const selector = randomBytes(16).toString("hex")
      const key = randomBytes(32)
      this.lease.fenced(() =>
        writeSecureOperator(this.dir, {
          schema_version: 1,
          service_id: serviceId,
          generation,
          incarnation: this.incarnation,
          selector,
          key: key.toString("base64url"),
        }),
      )
      const settings = typeof this.options.secure === "object" ? this.options.secure : {}
      // The workspace scope exists only on an owner that opted in to the registry (its workspace port is then enabled).
      this.authority = new SecureAuthority(
        { selector, psk: key },
        settings.monotonic,
        this.options.projects === true
          ? ["status", "workspace", "agent_report", "agent_discover", "project_observe"]
          : this.options.agents === true
            ? ["status", "workspace", "agent_report", "agent_discover"]
            : this.options.registry === true
              ? ["status", "workspace"]
              : ["status"],
      )
      if (this.options.registry === true)
        this.workspace = new WorkspaceService(this.dir, serviceId, this.incarnation, this.lease, this.authority)
      const workspace = this.workspace
      // The agent catalog shares the workspace service's own registry (no second registry) and starts held.
      if (this.options.agents === true && workspace)
        this.agentService = new AgentService({
          dir: this.dir,
          guard: this.lease,
          registry: workspace.registry,
          authority: this.authority,
          listener: () => this.secureListener,
          ...(settings.monotonic ? { mono: settings.monotonic } : {}),
        })
      const agentService = this.agentService
      // The passive project view shares the registry and the authority, holds no host and starts nothing.
      if (this.options.projects === true && workspace && agentService)
        this.projectService = new ProjectService({
          ...(this.options.projectInspect ? { inspect: this.options.projectInspect } : {}),
          registry: workspace.registry,
          authority: this.authority,
          catalogHold: () => agentService.facts().hold,
          boundary: () =>
            this.stopping || this.refusing
              ? "stopping"
              : !this.heldSafely()
                ? "lease"
                : !this.accessFresh()
                  ? "access"
                  : null,
        })
      const projectService = this.projectService
      const host = {
        ...(workspace ? { registryFacts: () => workspace.facts() } : {}),
        ...(agentService ? { agentFacts: () => agentService.facts() } : {}),
        ...(projectService ? { projectFacts: () => projectService.facts() } : {}),
        identity: () => ({ serviceId, generation }),
        incarnation: this.incarnation,
        get stopping() {
          return self.stopping || self.refusing
        },
        leaseHeld: () => this.heldSafely(),
        accessFresh: () => this.accessFresh(),
        begin: () => this.begin(),
        end: () => this.end(),
      }
      const self = this
      // The internal registry port is never reachable through the service's own options.
      const { registry: _registry, agents: _agents, projects: _projects, ...plain } = settings as SecureListenerOptions
      void _registry
      void _agents
      void _projects
      this.secureListener = new SecureListener(host, this.authority, {
        ...plain,
        ...(workspace ? { registry: workspace.recovery, workspace: workspace.port() } : {}),
        ...(agentService ? { agents: agentService.port() } : {}),
        ...(projectService ? { projects: projectService.port() } : {}),
      })
      return await this.secureListener.listen()
    } catch (error) {
      if (error instanceof ServiceError && error.code === "secure_unavailable") throw error
      throw new ServiceError("secure_unavailable", "The secure channel could not be provided here.")
    }
  }

  /** The registry's live capability and hold, for the one who started this owner; null when it was not opted in. */
  registryFacts() {
    return this.workspace?.facts() ?? null
  }

  /** The passive project view's live capability and hold, for the one who started this owner; null when it was not opted in. */
  projectFacts() {
    return this.projectService?.facts() ?? null
  }

  /** Secure-channel facts for tests and measurements. Nothing secret. */
  secureStats(): { listening: boolean; connections: number; pending: number; refused: number; grants: number } | null {
    if (!this.secureListener || !this.authority) return null
    return { ...this.secureListener.stats(), grants: this.authority.activeGrants }
  }

  private listen(): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = createServer((socket) => this.accept(socket))
      server.maxConnections = this.options.maxConnections ?? 32
      server.once("error", reject)
      server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => {
        const address = server.address()
        if (!address || typeof address === "string")
          return reject(new ServiceError("unavailable", "No port was bound."))
        this.server = server
        resolve(address.port)
      })
    })
  }

  private accept(socket: Socket): void {
    if (this.refusing || this.stopping) return void socket.destroy()
    this.sockets.add(socket)
    socket.setNoDelay(true)
    socket.setTimeout(this.options.idleMs ?? 60_000, () => socket.destroy())
    socket.on("close", () => this.sockets.delete(socket))
    socket.on("error", () => socket.destroy())
    new Connection(this, socket, this.options.handshakeMs ?? 5000)
  }

  // ---- used by Connection --------------------------------------------------------------------------------------

  get secretKey(): string {
    return this.secret
  }
  get identity(): { serviceId: string; generation: number } {
    return { serviceId: this.state!.service_id, generation: this.state!.generation }
  }
  get isStopping(): boolean {
    return this.stopping || this.refusing
  }
  leaseHeld(): boolean {
    return this.heldSafely()
  }
  /**
   * Whether the folder's private access is proven right now, and the published objects are still the ones in place.
   * Asked at admission and before every effect. Never blocks and never launches anything; expired proof is refused.
   */
  accessFresh(): boolean {
    try {
      return (
        this.access !== null &&
        this.access.fresh() &&
        this.published !== null &&
        retainedSubject(this.dir, this.retained) === this.published
      )
    } catch {
      return false
    }
  }
  /** Why the service ended itself over its folder's access (for the operator and tests); null otherwise. */
  get accessStopReason(): string | null {
    return this.accessStop
  }
  /** Access-proof counters, for tests and measurements. */
  accessStats(): { starts: number; completions: number; inFlight: boolean; ageMs: number | null } {
    return {
      starts: this.access?.starts ?? 0,
      completions: this.access?.completions ?? 0,
      inFlight: this.access?.inFlight ?? false,
      ageMs: this.access?.age() ?? null,
    }
  }
  begin(): void {
    this.inFlight++
  }
  end(): void {
    this.inFlight--
  }
  openSession(label: string): Session {
    const session = { id: randomBytes(16).toString("hex"), label, connectedAt: Date.now() }
    this.sessions.set(session.id, session)
    return session
  }
  closeSession(id: string): void {
    this.sessions.delete(id)
  }
  /** What the service says about itself. Read only. */
  status(): Record<string, unknown> {
    return {
      service_id: this.state!.service_id,
      generation: this.state!.generation,
      incarnation: this.incarnation,
      version: this.options.version,
      protocol: { min: PROTOCOL.min, max: PROTOCOL.max },
      pid: process.pid,
      started_at: this.startedAt,
      uptime_ms: Date.now() - this.startedAt,
      sessions: this.sessions.size,
      operations: OPERATIONS.map((operation) => operation.name),
    }
  }
  /**
   * An authenticated stop of exactly this instance was accepted. From this instant admissions are closed and the stop is
   * committed to: it does not depend on the reply reaching the caller, and nothing is retried or re-decided afterwards.
   * The reply to this very request still leaves, then the stop drains.
   */
  acceptStop(): void {
    this.cause ??= "requested"
    this.refusing = true
    this.server?.close()
    setImmediate(() => void this.stop("requested").catch(() => undefined))
  }
  requestStop(): void {
    this.acceptStop()
  }
  get inflightCount(): number {
    return this.inFlight
  }
}

/** One client connection: a handshake, then strictly ordered, authenticated request and reply frames. */
class Connection {
  private readonly reader = new FrameReader()
  private phase: "hello" | "auth" | "open" = "hello"
  private binding: Binding | null = null
  private keys: { c2s: Buffer; s2c: Buffer } | null = null
  private session: Session | null = null
  private seqIn = 0
  private seqOut = 0
  /** One request in flight: a frame that arrives while another is being answered is an overflow, not a queue entry. */
  private busy = false
  private timer: NodeJS.Timeout

  constructor(
    private readonly service: ServiceServer,
    private readonly socket: Socket,
    handshakeMs: number,
  ) {
    this.timer = setTimeout(() => this.close(), handshakeMs)
    this.timer.unref()
    socket.on("data", (chunk) => {
      let frames: unknown[]
      try {
        frames = this.reader.push(chunk)
      } catch {
        return this.close()
      }
      if (frames.length === 0) return
      if (this.busy || frames.length > 1) return this.close()
      this.busy = true
      this.handle(frames[0])
        .catch(() => this.close())
        .finally(() => {
          this.busy = false
        })
    })
    socket.on("close", () => {
      clearTimeout(this.timer)
      if (this.session) this.service.closeSession(this.session.id)
    })
  }

  private close(): void {
    clearTimeout(this.timer)
    this.socket.destroy()
  }

  private send(frame: unknown): Promise<void> {
    return new Promise((resolve) => this.socket.write(encodeFrame(frame), () => resolve()))
  }

  private async handle(frame: unknown): Promise<void> {
    if (this.socket.destroyed) return
    if (!frame || typeof frame !== "object" || Array.isArray(frame)) return this.close()
    const message = frame as Record<string, unknown>
    if (this.service.isStopping) return this.close()
    if (this.phase === "hello") return this.hello(message)
    if (this.phase === "auth") return this.auth(message)
    return this.request(message)
  }

  private async hello(message: Record<string, unknown>): Promise<void> {
    const range = message.protocol as { min?: unknown; max?: unknown } | undefined
    const nonce = message.nonce
    if (
      message.t !== "hello" ||
      !range ||
      !Number.isInteger(range.min) ||
      !Number.isInteger(range.max) ||
      typeof nonce !== "string" ||
      !HEX32.test(nonce)
    )
      return this.close()
    const protocol = negotiate({ min: range.min as number, max: range.max as number })
    if (protocol === null) {
      await this.send({
        t: "hello",
        ok: false,
        error: {
          code: "incompatible_protocol" satisfies FailureCode,
          message: "No protocol version is supported by both sides.",
          detail: { min: PROTOCOL.min, max: PROTOCOL.max },
        },
      })
      return this.close()
    }
    const identity = this.service.identity
    this.binding = {
      protocol,
      serviceId: identity.serviceId,
      generation: identity.generation,
      incarnation: this.service.incarnation,
      clientNonce: nonce,
      serverNonce: randomBytes(16).toString("hex"),
    }
    this.phase = "auth"
    await this.send({
      t: "hello",
      ok: true,
      protocol,
      service_id: identity.serviceId,
      generation: identity.generation,
      incarnation: this.service.incarnation,
      nonce: this.binding.serverNonce,
      // The service goes first: only a holder of the profile's secret can produce this.
      proof: hmac(this.service.secretKey, "server|" + transcript(this.binding)),
    })
  }

  private async auth(message: Record<string, unknown>): Promise<void> {
    const binding = this.binding!
    if (message.t !== "auth" || !equalMac(message.proof, hmac(this.service.secretKey, "client|" + transcript(binding))))
      return this.close() // no explanation to a client that could not prove itself
    if (!this.service.leaseHeld() || !this.service.accessFresh()) return this.close()
    const label = typeof message.label === "string" ? message.label.slice(0, 64) : ""
    this.session = this.service.openSession(label)
    this.keys = deriveKeys(this.service.secretKey, binding)
    this.phase = "open"
    clearTimeout(this.timer)
    await this.send({
      t: "auth",
      ok: true,
      session: this.session.id,
      mac: frameMac(this.keys.s2c, "s2c", binding, this.session.id, 0, "auth", "auth", { ok: true }),
    })
  }

  private async request(message: Record<string, unknown>): Promise<void> {
    const binding = this.binding!
    const session = this.session!
    const keys = this.keys!
    const { id, seq, op, args, mac } = message
    if (
      message.t !== "req" ||
      typeof id !== "string" ||
      id.length > 64 ||
      typeof op !== "string" ||
      op.length > 64 ||
      !Number.isSafeInteger(seq)
    )
      return this.close()
    // Order and replay: exactly the next number, and a tag that proves the whole frame.
    if (seq !== this.seqIn + 1) return this.close()
    if (!equalMac(mac, frameMac(keys.c2s, "c2s", binding, session.id, seq as number, id, op, args ?? null)))
      return this.close()
    this.seqIn = seq as number
    let ok = true
    let result: unknown
    let error: { code: FailureCode; message: string; detail?: Record<string, unknown> } | undefined
    this.service.begin()
    try {
      if (!this.service.leaseHeld()) throw new ServiceError("unavailable", "The service no longer holds its election.")
      if (!this.service.accessFresh())
        throw new ServiceError("unavailable", "The service cannot show that its folder is private right now.")
      result = await this.dispatch(op, args, session)
    } catch (caught) {
      ok = false
      error =
        caught instanceof ServiceError
          ? {
              code: caught.code,
              message: caught.message,
              ...(Object.keys(caught.detail).length ? { detail: caught.detail } : {}),
            }
          : { code: "unavailable", message: "The operation failed." }
    } finally {
      this.service.end()
    }
    const payload = ok ? { ok, result: result ?? null } : { ok, error }
    this.seqOut++
    await this.send({
      t: "res",
      id,
      seq: this.seqOut,
      ...payload,
      mac: frameMac(keys.s2c, "s2c", binding, session.id, this.seqOut, id, op, payload),
    })
    if (op === "session.detach" && ok) this.close()
  }

  private async dispatch(op: string, args: unknown, session: Session): Promise<unknown> {
    if (args !== undefined && args !== null && (typeof args !== "object" || Array.isArray(args)))
      throw new ServiceError("bad_request", "Arguments must be an object.")
    const input = (args ?? {}) as Record<string, unknown>
    switch (op) {
      case "service.status":
        return this.service.status()
      case "session.attach": {
        if (input.label !== undefined && typeof input.label !== "string")
          throw new ServiceError("bad_request", "The label must be text.")
        session.label = String(input.label ?? "").slice(0, 64)
        return { session: session.id, label: session.label }
      }
      case "session.detach":
        return { detached: true }
      case "service.stop": {
        const expected = input.expected as
          { service_id?: unknown; generation?: unknown; incarnation?: unknown } | undefined
        const identity = this.service.identity
        if (
          !expected ||
          expected.service_id !== identity.serviceId ||
          expected.generation !== identity.generation ||
          expected.incarnation !== this.service.incarnation
        )
          throw new ServiceError("stale_stop", "That stop was meant for a different service instance.")
        // Accepted: admissions close now and the stop is committed to, whatever happens to the reply.
        this.service.acceptStop()
        // Everything but this request itself is still running.
        return { stopping: true, unsettled: Math.max(0, this.service.inflightCount - 1) }
      }
      default:
        throw new ServiceError("unsupported", "That operation is not available.")
    }
  }
}

export { FRAME_LIMIT }
