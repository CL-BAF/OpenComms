/**
 * The durable user-level workspace registry (OC21-A13: R01, R02, R03, R09 primitives).
 *
 * It decides which project roots the user's service knows, which client may use which one, and what each client has
 * selected. It stores registrations and generations apart from any writer lock, binds each to a canonical physical
 * root, and never adopts a project on its own: an alias, an overlap, a copy, a move, a replaced or an offline root is
 * refused or needs an explicit operator decision. Project folders are only read (resolved, stat-ed, access-checked);
 * nothing is ever written into one.
 *
 * There is no transport here. Operations take an `Actor` that only the service's authenticated layer can build from a
 * verified connection, so no argument can carry a role, an owner flag or an identity. TRUST BOUNDARY: this module
 * trusts that `Actor.fromVerified` is called only with facts the service established by authentication (A06 mutual
 * proof, A27 principal binding). It re-checks the actor against the registry's own state on every call (service id and
 * generation, current session, grant validity) but cannot itself authenticate anyone.
 *
 * Every mutation runs inside the injected write guard (the service's election lease): the stored registry is
 * re-read under it, the expected revision and generation are checked, the change is applied, the result is proven to
 * reopen, and only then is it written (atomic temp and rename). A mutation carries a scoped operation id: the same id
 * and intent returns its stored receipt, a different intent is a conflict.
 */
import { createHash, randomBytes } from "node:crypto"
import { accessSync, constants, lstatSync, realpathSync, rmSync, statSync } from "node:fs"
import { basename, join, sep } from "node:path"
import { writePrivateFile } from "../core/atomic-file.js"
import { projectBinding } from "../core/document.js"
import { matchesLiveWorktree } from "../core/project-path.js"
import { validateState } from "../core/store.js"
import { localNodeIdFor, validateOrchestratorState } from "../orchestrator/state.js"
import { OwnershipError, type WriteGuard } from "../runtime/ownership.js"
import { ServiceError } from "./protocol.js"
import {
  judgeStore,
  readCommitRecords,
  registryMark,
  registryPending,
  sha256,
  type Judgement,
  type RegistryFacts,
  type StoreReason,
} from "./registry-commit.js"
import { isLiveOperatorScope } from "./secure-transport.js"
import {
  readControl,
  readState,
  REGISTRY_JOURNAL_FILE,
  REGISTRY_MARK_FILE,
  REGISTRY_PENDING_FILE,
  REGISTRY_RECEIPT_FILE,
  verifyPrivate,
  WORKSPACES_FILE,
} from "./state.js"

export { WORKSPACES_FILE }
/** Hard bound on the stored document. A larger one is never read, copied or replaced. */
export const REGISTRY_LIMIT = 1024 * 1024
export const MAX_WORKSPACES = 64
export const MAX_RECEIPTS = 2000
export const MAX_AUDIT = 200
/** Distinct client identities the registry will hold, and how many of them are kept for operators only. */
export const MAX_CLIENTS = 64
export const RESERVED_OPERATOR_CLIENTS = 8
/**
 * Admission: growth (a new workspace, a new grant, a new client identity) is refused above this size, leaving the
 * rest of the hard limit as reserved headroom so that withdrawing rights, reconnecting and deselecting always fit.
 */
export const GROWTH_LIMIT = Math.floor(REGISTRY_LIMIT * 0.75)

export type RegistryCode =
  | "invalid_request"
  | "unauthorized"
  | "not_found"
  | "alias"
  | "overlap"
  | "offline"
  | "replaced"
  | "unverified"
  | "copied"
  | "stale_revision"
  | "stale_generation"
  | "stale_session"
  | "conflict"
  | "corrupt"
  | "displaced"
  | "limit"
  | "uncertain"
  | "unavailable"
  /** The stored registry cannot be shown to be what was last committed. See `reason`; nothing was changed. */
  | "store_untrusted"

export class RegistryError extends Error {
  constructor(
    readonly code: RegistryCode,
    message: string,
    /** Only with store_untrusted: a typed reason, so no caller ever has to read the message. */
    readonly reason?: StoreReason,
  ) {
    super(message)
    this.name = "RegistryError"
  }
}

/** A refusal. `reason` is present only for store_untrusted. */
export interface Failure {
  ok: false
  code: RegistryCode
  message: string
  reason?: StoreReason
}

/** What the service's authenticated layer knows about a connection. It is never taken from a request body. */
export interface VerifiedConnection {
  service_id: string
  /** The service's generation at authentication. A later generation (a restart) invalidates this connection. */
  service_generation: number
  /** Stable across reconnects. */
  client_id: string
  /** Changes with every connection. */
  session: string
  /**
   * The service's own connection order: a number it assigns, increasing, at authentication within one service
   * generation. It is never taken from a client. A connection with a lower order than the client's current one has
   * been replaced for good, however long ago, with no list of old sessions needed.
   */
  connection_order: number
  principal: "operator" | "client"
  /**
   * Integrated registry only (OC21-A13-T2): the service's own live judgement that this very principal is still good (the grant
   * unexpired and unrevoked, the scope still held, the connection still the current one). It is asked again at the final
   * authorization boundary of every effect, and before a stored receipt is ever honoured, so a slow step, a clock that moved or a
   * replay can never turn an earlier success into a current one. It never carries a credential.
   */
  authorize?: () => boolean
}

export class Actor {
  private constructor(
    readonly service_id: string,
    readonly service_generation: number,
    readonly client_id: string,
    readonly session: string,
    readonly connection_order: number,
    readonly principal: "operator" | "client",
    readonly authorize: (() => boolean) | undefined,
  ) {}

  static fromVerified(connection: VerifiedConnection): Actor {
    for (const value of [connection.service_id, connection.client_id, connection.session])
      if (typeof value !== "string" || !ID.test(value))
        throw new RegistryError("invalid_request", "A verified connection is malformed.")
    if (
      (connection.principal !== "operator" && connection.principal !== "client") ||
      !Number.isSafeInteger(connection.service_generation) ||
      connection.service_generation < 0 ||
      !Number.isSafeInteger(connection.connection_order) ||
      connection.connection_order < 1
    )
      throw new RegistryError("invalid_request", "A verified connection is malformed.")
    return new Actor(
      connection.service_id,
      connection.service_generation,
      connection.client_id,
      connection.session,
      connection.connection_order,
      connection.principal,
      typeof connection.authorize === "function" ? connection.authorize : undefined,
    )
  }
}

const ID = /^[A-Za-z0-9_-]{8,64}$/
const HEX32 = /^[0-9a-f]{32}$/

/** What the agent catalog may know about one registration (see WorkspaceRegistry.facts). */
export interface WorkspaceFact {
  generation: number
  inactive: boolean
  granted: boolean
  /** The current grant's generation (null without a current grant). Internal: never shown to a client. */
  grant_generation: number | null
  status: RootStatus | null
}

export type RootStatus = "ready" | "offline" | "replaced" | "unverified"

interface Workspace {
  id: string
  name: string
  root: string
  root_key: string
  identity: string
  enrolled_at: number
  /** The enrollment revision: any move or rebind bumps it and retires every grant and selection on it. */
  generation: number
  /**
   * Set when a new registry epoch kept this root only as history (OC21-A44-R): it grants nothing until the operator
   * revalidates it (a reconcile that resolves the root again) and then gives a fresh grant.
   */
  inactive?: true
}
interface Grant {
  client_id: string
  workspace_id: string
  /** The workspace generation this grant was made for. */
  generation: number
  /** Counts re-grants, so a reactivation is never mistaken for the access that was revoked. */
  /** The registry revision at which the grant was made: unique and increasing, so a re-grant is never the old one. */
  grant_generation: number
  at: number
}
interface SessionRecord {
  session: string
  order: number
  generation: number
  principal: "operator" | "client"
  at: number
}
interface Selection {
  workspace_id: string
  generation: number
  grant_generation: number
  at: number
}
interface Receipt {
  key: string
  digest: string
  revision: number
  kind: string
  at: number
  result: Record<string, string | number>
}
interface AuditEntry {
  at: number
  client_id: string
  operation_id: string
  kind: string
  workspace_id?: string
  revision: number
}
interface Doc {
  schema_version: 1
  service_id: string
  revision: number
  workspaces: Record<string, Workspace>
  grants: Record<string, Grant>
  selections: Record<string, Selection>
  sessions: Record<string, SessionRecord>
  receipts: Receipt[]
  audit: AuditEntry[]
}

export type Outcome<T> =
  | {
      ok: true
      receipt: { operation_id: string; revision: number; outcome: "applied" | "replayed"; kind: string }
      data: T
    }
  | Failure

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const only = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).every((k) => keys.includes(k))
const int = (value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER) =>
  Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max

/** A strict, typed shape check. Nothing is coerced and no unknown field is accepted. */
function validDoc(value: unknown): value is Doc {
  if (
    !isRecord(value) ||
    !only(value, [
      "schema_version",
      "service_id",
      "revision",
      "workspaces",
      "grants",
      "selections",
      "sessions",
      "receipts",
      "audit",
    ])
  )
    return false
  if (
    value.schema_version !== 1 ||
    typeof value.service_id !== "string" ||
    !HEX32.test(value.service_id) ||
    !int(value.revision)
  )
    return false
  const { workspaces, grants, selections, sessions, receipts, audit } = value
  if (!isRecord(workspaces) || Object.keys(workspaces).length > MAX_WORKSPACES) return false
  for (const [id, ws] of Object.entries(workspaces)) {
    if (
      !isRecord(ws) ||
      !only(ws, ["id", "name", "root", "root_key", "identity", "enrolled_at", "generation", "inactive"]) ||
      (ws.inactive !== undefined && ws.inactive !== true)
    )
      return false
    if (ws.id !== id || !HEX32.test(id)) return false
    if (typeof ws.name !== "string" || ws.name.length > 80 || typeof ws.root !== "string" || ws.root.length > 1024)
      return false
    if (typeof ws.root_key !== "string" || typeof ws.identity !== "string" || ws.identity.length > 128) return false
    if (!int(ws.enrolled_at) || !int(ws.generation, 1)) return false
  }
  if (!isRecord(grants) || Object.keys(grants).length > MAX_WORKSPACES * 64) return false
  for (const [key, g] of Object.entries(grants)) {
    if (!isRecord(g) || !only(g, ["client_id", "workspace_id", "generation", "grant_generation", "at"])) return false
    if (
      typeof g.client_id !== "string" ||
      !ID.test(g.client_id) ||
      typeof g.workspace_id !== "string" ||
      !(g.workspace_id in workspaces)
    )
      return false
    if (
      key !== `${g.client_id}:${g.workspace_id}` ||
      !int(g.generation, 1) ||
      !int(g.grant_generation, 1) ||
      !int(g.at)
    )
      return false
  }
  if (!isRecord(selections) || Object.keys(selections).length > 64) return false
  for (const [client, s] of Object.entries(selections)) {
    if (!ID.test(client) || !isRecord(s) || !only(s, ["workspace_id", "generation", "grant_generation", "at"]))
      return false
    if (
      typeof s.workspace_id !== "string" ||
      !(s.workspace_id in workspaces) ||
      !int(s.generation, 1) ||
      !int(s.grant_generation, 0) ||
      !int(s.at)
    )
      return false
  }
  if (!isRecord(sessions) || Object.keys(sessions).length > MAX_CLIENTS) return false
  for (const [client, s] of Object.entries(sessions))
    if (
      !ID.test(client) ||
      !isRecord(s) ||
      !only(s, ["session", "order", "generation", "principal", "at"]) ||
      typeof s.session !== "string" ||
      !ID.test(s.session) ||
      !int(s.order, 1) ||
      !int(s.generation) ||
      (s.principal !== "operator" && s.principal !== "client") ||
      !int(s.at)
    )
      return false
  if (!Array.isArray(receipts) || receipts.length > MAX_RECEIPTS) return false
  for (const r of receipts)
    if (
      !isRecord(r) ||
      !only(r, ["key", "digest", "revision", "kind", "at", "result"]) ||
      typeof r.key !== "string" ||
      r.key.length > 140 ||
      typeof r.digest !== "string" ||
      !HEX32.test(r.digest) ||
      !int(r.revision) ||
      typeof r.kind !== "string" ||
      r.kind.length > 24 ||
      !int(r.at) ||
      !isRecord(r.result) ||
      Object.keys(r.result).length > 8 ||
      !Object.values(r.result).every((v) => typeof v === "string" || typeof v === "number")
    )
      return false
  if (!Array.isArray(audit) || audit.length > MAX_AUDIT) return false
  for (const a of audit)
    if (
      !isRecord(a) ||
      !only(a, ["at", "client_id", "operation_id", "kind", "workspace_id", "revision"]) ||
      !int(a.at) ||
      typeof a.client_id !== "string" ||
      !ID.test(a.client_id) ||
      typeof a.operation_id !== "string" ||
      !ID.test(a.operation_id) ||
      typeof a.kind !== "string" ||
      a.kind.length > 24 ||
      !int(a.revision) ||
      (a.workspace_id !== undefined && (typeof a.workspace_id !== "string" || !HEX32.test(a.workspace_id)))
    )
      return false
  return true
}

const rootKey = (path: string) => (process.platform === "win32" ? path.toLowerCase() : path)
const trimmed = (path: string) => (path.length > 3 ? path.replace(/[\\/]+$/, "") : path)

/** The directory's own identity (not its path), so a replaced folder at the same path is noticed. */
function identityOf(path: string): string {
  const stat = statSync(path, { bigint: true })
  return [process.platform === "win32" ? "" : stat.dev, stat.ino, stat.birthtimeNs].join(":")
}

/**
 * Read-only, bounded, link-refusing check of a project's own metadata against the root it sits in (two documents:
 * state.json and orchestrator.json). An uninitialized project (no .opencomms documents) needs nothing and is never
 * written. Existing data must be valid and bound to THIS root: a copy or an unreconciled move (binding or channel
 * worktrees naming another root), invalid or unbound data (pending an explicit binding), a linked, oversize,
 * unreadable or changing file, are all refused. The reads go through the A06 bounded reader, which checks the file is
 * the same one before, during and after the read.
 */
export function checkProjectMetadata(root: string): "ok" | "copied" | "unverified" {
  const dir = join(root, ".opencomms")
  try {
    const folder = lstatSync(dir, { throwIfNoEntry: false })
    if (!folder) return "ok"
    if (!folder.isDirectory() || folder.isSymbolicLink()) return "unverified"
    const stateBytes = readControl(join(dir, "state.json"), PROJECT_STATE_LIMIT)
    const orchestratorBytes = readControl(join(dir, "orchestrator.json"), PROJECT_STATE_LIMIT)
    if (!stateBytes && !orchestratorBytes) return "ok"
    // Orchestration without its channel state is unbound data; it is not adopted on its own.
    if (!stateBytes) return "unverified"
    const binding = projectBinding(root)
    const state = validateState(JSON.parse(stateBytes.toString("utf8")))
    if (!state.ok) return "unverified"
    if (state.state.project_binding === undefined) return "unverified" // existing but unbound: needs an explicit binding
    if (state.state.project_binding !== binding) return "copied"
    for (const channel of Object.values(state.state.channels))
      if (!matchesLiveWorktree(root, channel.worktree)) return "copied"
    if (orchestratorBytes) {
      const orchestrator = validateOrchestratorState(JSON.parse(orchestratorBytes.toString("utf8")))
      if (!orchestrator.ok) return "unverified"
      const bound = orchestrator.state.project_binding
      if (bound !== undefined ? bound !== binding : orchestrator.state.local_node_id !== localNodeIdFor(root))
        return "copied"
    }
    return "ok"
  } catch {
    return "unverified"
  }
}
const PROJECT_STATE_LIMIT = 8 * 1024 * 1024

/** Observation at call time, never trusted from disk. */
function observe(ws: Workspace): RootStatus {
  if (ws.inactive) return "unverified" // kept as history by a recovery: nothing is trusted until it is revalidated
  try {
    const real = realpathSync.native(ws.root)
    if (rootKey(trimmed(real)) !== ws.root_key) return "replaced" // the path now resolves somewhere else
    if (!statSync(real).isDirectory()) return "replaced"
    accessSync(real, constants.R_OK)
    if (identityOf(real) !== ws.identity) return "replaced"
    return checkProjectMetadata(real) === "ok" ? "ready" : "unverified"
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === "ENOENT" || code === "ENOTDIR" || code === "EACCES" || code === "EPERM" ? "offline" : "unverified"
  }
}

function canonicalRoot(input: unknown): { root: string; key: string; identity: string } {
  if (typeof input !== "string" || !input || input.length > 1024 || input.includes("\0"))
    throw new RegistryError("invalid_request", "A project root is required.")
  let real: string
  try {
    real = realpathSync.native(input)
  } catch {
    throw new RegistryError("offline", "The project root does not exist or cannot be read.")
  }
  if (trimmed(input) !== trimmed(real))
    throw new RegistryError(
      "alias",
      "The root is an alias (a link, junction, short name or different spelling). Give its canonical physical path.",
    )
  let stat
  try {
    stat = statSync(real)
    accessSync(real, constants.R_OK)
  } catch {
    throw new RegistryError("offline", "The project root does not exist or cannot be read.")
  }
  if (!stat.isDirectory()) throw new RegistryError("invalid_request", "A project root must be a directory.")
  // Even an explicit enrollment or rebind never adopts a copied, linked or unverifiable project.
  const metadata = checkProjectMetadata(real)
  if (metadata === "copied")
    throw new RegistryError(
      "copied",
      "The project's own metadata belongs to another root: this looks like a copy or an unreconciled move.",
    )
  if (metadata === "unverified")
    throw new RegistryError("unverified", "The project's metadata is linked, unreadable or cannot be verified.")
  return { root: trimmed(real), key: rootKey(trimmed(real)), identity: identityOf(real) }
}

const within = (outer: string, inner: string) =>
  inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : outer + sep)

function digestOf(kind: string, input: Record<string, unknown>): string {
  const canonical = JSON.stringify([
    kind,
    Object.keys(input)
      .sort()
      .map((k) => [k, input[k]]),
  ])
  return createHash("sha256").update(canonical).digest("hex").slice(0, 32)
}

/** The recorded session is exactly this connection: same id, same service order, same service generation. */
function sessionCurrent(recorded: SessionRecord | undefined, actor: Actor): boolean {
  return (
    !!recorded &&
    recorded.session === actor.session &&
    recorded.order === actor.connection_order &&
    recorded.generation === actor.service_generation
  )
}

/** The upper bound of a registry revision: a recovery that would pass it is refused before anything is written. */
export const MAX_REVISION = 1_000_000_000

export interface EpochPlan {
  payload: string
  digest: string
  revision: number
  size: number
  baseDigest: string | null
  workspaces: number
}

/** What the explicit recovery may do to the stored registry, each step under the fence and after a fresh ownership proof. */
export interface EpochWriter {
  base(): Buffer | null
  plan(input: {
    purpose: string
    operation: string
    at: number
    slot: number | null
    keep: boolean
    revision?: number
    /** A revision already known from reliable local evidence (a completed receipt): the new one is above it too. */
    floor?: number
  }): EpochPlan
  removePending(): void
  writeRegistry(plan: EpochPlan): void
  writeMark(plan: EpochPlan): void
  release(plan: EpochPlan): void
}

export interface RegistryOptions {
  /**
   * An integrated owner (the service's own use): the registry is HELD from the start, on every new owner and whatever it
   * finds (nothing, a coherent pair, a healthy set), until an explicit first initialization or recovery is applied, and it
   * holds again on any change to the stored set that it did not make itself. The isolated registry (the default) keeps
   * its earlier behavior.
   */
  integrated?: boolean
  /** The A06 service folder (verified private). */
  dir: string
  /** The service's election lease. Writes happen only while it is held. */
  guard: WriteGuard
  now?: () => number
}

/** How many complete passes one read may take to find two consecutive identical ones. */
const OBSERVATION_PASSES = 6

export class WorkspaceRegistry {
  private readonly file: string
  private readonly now: () => number
  private held: "unconfirmed" | "changed" | null
  /** What this owner last read or wrote, so that a change it did not make is noticed. */
  private lastSeen: string | null | undefined = undefined
  /** The exact epoch this owner released (its revision and digest), captured at the release and nowhere else. */
  private releasedEpoch: { revision: number; digest: string } | null = null

  private constructor(
    private readonly dir: string,
    private readonly guard: WriteGuard,
    private readonly serviceId: string,
    now: () => number,
    private readonly integrated: boolean,
  ) {
    this.file = join(dir, WORKSPACES_FILE)
    this.now = now
    this.held = integrated ? "unconfirmed" : null
  }

  /** Why an integrated registry is held, or null (an isolated registry never is). */
  heldReason(): "unconfirmed" | "changed" | null {
    return this.held
  }

  /**
   * The epoch this owner released, as an opaque identifier (OC21-A35), or null while the registry is held, was never released by this
   * owner, or changed under it. It is made from the exact revision and digest proven at the release: never from the moving revision,
   * never from the audit, and it differs for every release (a reopen after a restart starts a new epoch).
   */
  acceptedEpoch(): string | null {
    if (this.held !== null || this.releasedEpoch === null) return null
    // A fresh, content-free validation each time (OC21-A35): the stored set must still be exactly what this owner last committed. A
    // change it did not make holds the registry (and so ends the epoch); an unreadable or untrusted store is no epoch at all.
    try {
      this.read()
    } catch {
      return null
    }
    if (this.held !== null) return null
    return sha256(`epoch|${this.serviceId}|${this.releasedEpoch.revision}|${this.releasedEpoch.digest}`).slice(0, 32)
  }

  /** The directory this registry belongs to, the service identity it is bound to, and whether it is an integrated owner. */
  binding(): { dir: string; serviceId: string; integrated: boolean } {
    return { dir: this.dir, serviceId: this.serviceId, integrated: this.integrated }
  }

  /**
   * A passive, content-free judgement of what is stored, for an assessment: it never writes and is not subject to the hold.
   * The exact bytes of every source are established by the caller (see registry-recovery.ts); this only classifies.
   */
  inspect(): {
    classification: "none" | "current" | "unused" | "legacy" | "untrusted" | "corrupt"
    reason?: string
    revision: number | null
    counts: { workspaces: number; grants: number; selections: number; sessions: number } | null
  } {
    let registry: ReturnType<WorkspaceRegistry["readRegistry"]>
    try {
      registry = this.readRegistry()
    } catch {
      return { classification: "corrupt", reason: "damaged", revision: null, counts: null }
    }
    const doc = registry.bytes ? registry.doc : null
    const counts = doc
      ? {
          workspaces: Object.keys(doc.workspaces).length,
          grants: Object.keys(doc.grants).length,
          selections: Object.keys(doc.selections).length,
          sessions: Object.keys(doc.sessions).length,
        }
      : null
    let judgement: Judgement
    try {
      judgement = judgeStore(this.serviceId, registry.facts, readCommitRecords(this.dir))
    } catch {
      return { classification: "corrupt", reason: "unreadable", revision: doc?.revision ?? null, counts }
    }
    const revision = doc ? doc.revision : null
    if (judgement.state === "untrusted")
      return {
        classification: judgement.reason === "legacy" ? "legacy" : "untrusted",
        reason: judgement.reason,
        revision,
        counts,
      }
    return {
      classification:
        judgement.state === "unused" && !doc ? "none" : judgement.state === "unused" ? "unused" : "current",
      revision,
      counts,
    }
  }

  /** Reuses the service's durable identity: a registry belongs to exactly one service id. */
  static open(options: RegistryOptions): WorkspaceRegistry {
    verifyPrivate(options.dir, [
      WORKSPACES_FILE,
      REGISTRY_MARK_FILE,
      REGISTRY_PENDING_FILE,
      REGISTRY_JOURNAL_FILE,
      REGISTRY_RECEIPT_FILE,
    ])
    const identity = readState(options.dir)
    if (identity === "missing" || identity === "malformed")
      throw new RegistryError(
        "unavailable",
        "The service identity is missing or damaged, so no registry can be bound to it.",
      )
    return new WorkspaceRegistry(
      options.dir,
      options.guard,
      identity.service_id,
      options.now ?? Date.now,
      options.integrated === true,
    )
  }

  // ------------------------------------------------------------------ storage

  private empty(): Doc {
    return {
      schema_version: 1,
      service_id: this.serviceId,
      revision: 0,
      workspaces: {},
      grants: {},
      selections: {},
      sessions: {},
      receipts: [],
      audit: [],
    }
  }

  /**
   * Read without writing anything. An unreadable, oversize, foreign or damaged file is `corrupt` and untouched. The
   * stored registry must also be what was last committed (the mark and any intent, judged together with the exact
   * bytes): otherwise it is `store_untrusted` with a typed reason and nothing is read from it, repaired or replaced.
   */
  private read(): { doc: Doc; bytes: Buffer | null; judgement: Judgement } {
    // The hold comes first: a held integrated owner reads nothing, whatever the stored set looks like.
    if (this.integrated && this.held !== null) this.refuseHeld()
    const out = this.readStore()
    if (this.integrated) this.keepOwnership(out.bytes)
    return out
  }

  private refuseHeld(): never {
    throw new RegistryError(
      "store_untrusted",
      this.held === "unconfirmed"
        ? "This owner has not been given an explicit first initialization or recovery for the registry. Nothing was read or changed."
        : "The stored registry changed in a way this owner did not make. Nothing was read or changed.",
      this.held ?? undefined,
    )
  }

  /** An integrated owner is held until it is explicitly released, and again by any change it did not make. */
  private keepOwnership(bytes: Buffer | null): void {
    const seen = bytes ? sha256(bytes) : null
    if (this.held === null && this.lastSeen !== undefined && this.lastSeen !== seen) this.held = "changed"
    if (this.held !== null) this.refuseHeld()
    this.lastSeen = seen
  }

  private readStore(): { doc: Doc; bytes: Buffer | null; judgement: Judgement } {
    // The registry, the mark and the intent are three files read one after another while a writer may be making progress, so one
    // pass can hold a pair that never existed at one instant (the mark of one commit, the intent state of the next). A pass is
    // therefore only an OBSERVATION: it counts when the very next complete pass (registry bytes, mark and intent together) is
    // identical to it. Stable damage, absence, a foreign identity, a rollback or a disputed set are identical in every pass and keep
    // their verdict and reason; a store that never holds still for two passes in a row is a transient answer, never a verdict. Nothing
    // here writes, settles, repairs or retries a write.
    let previous: { digest: string | null; key: string } | null = null
    for (let pass = 0; pass < OBSERVATION_PASSES; pass++) {
      let registry: ReturnType<WorkspaceRegistry["readRegistry"]>
      try {
        registry = this.readRegistry()
      } catch (error) {
        // The registry file was replaced under the reader (same name, new identity): movement, so look again. Anything else is a verdict.
        if (error instanceof RegistryError && error.code === "unavailable") {
          previous = null
          continue
        }
        throw error
      }
      let records: ReturnType<typeof readCommitRecords> | null = null
      try {
        records = readCommitRecords(this.dir)
      } catch {
        /* a record changed while it was being read: this pass is not an observation */
      }
      const seen = records === null ? null : { digest: registry.facts?.digest ?? null, key: JSON.stringify(records) }
      if (seen !== null && previous !== null && seen.digest === previous.digest && seen.key === previous.key) {
        const judgement = judgeStore(this.serviceId, registry.facts, records!)
        if (judgement.state === "untrusted")
          throw new RegistryError(
            "store_untrusted",
            "The stored registry cannot be shown to be what was last committed. It was preserved and not changed.",
            judgement.reason,
          )
        return { doc: registry.doc, bytes: registry.bytes, judgement }
      }
      previous = seen
    }
    throw new RegistryError("unavailable", "The registry kept changing while it was being read. Try again.")
  }

  /** The registry file alone: bounded, validated, bound to this service. Its facts are those of the exact bytes read. */
  private readRegistry(): { doc: Doc; bytes: Buffer | null; facts: RegistryFacts | null } {
    let bytes: Buffer | null
    try {
      // Bounded, link-refusing, and checked to be the same file before, during and after the read.
      bytes = readControl(this.file, REGISTRY_LIMIT)
    } catch (error) {
      if (error instanceof ServiceError && error.code === "unavailable")
        throw new RegistryError("unavailable", "The registry changed while it was being read. Try again.")
      throw new RegistryError(
        "corrupt",
        "The registry file is oversize, linked or not an ordinary file. It was not read or changed.",
      )
    }
    if (!bytes) return { doc: this.empty(), bytes: null, facts: null }
    let parsed: unknown
    try {
      parsed = JSON.parse(bytes.toString("utf8"))
    } catch {
      throw new RegistryError("corrupt", "The registry file is damaged. It was preserved and not changed.")
    }
    if (!validDoc(parsed))
      throw new RegistryError("corrupt", "The registry file has an unexpected shape. It was preserved and not changed.")
    if (parsed.service_id !== this.serviceId)
      throw new RegistryError(
        "corrupt",
        "The registry file belongs to another service identity. It was preserved and not changed.",
      )
    return { doc: parsed, bytes, facts: { revision: parsed.revision, digest: sha256(bytes) } }
  }

  /**
   * Positive proof, taken immediately before an effect, that this instance still holds the election AND that the service
   * identity and generation are exactly those the change was admitted under. The fence checks ownership only on entry;
   * a loss after it is caught here, before anything is written.
   */
  private confirmOwner(generation: number): void {
    let owned = false
    try {
      owned = this.guard.owns()
    } catch {
      owned = false
    }
    if (!owned) throw new RegistryError("displaced", "This service no longer holds the registry. Nothing was changed.")
    let identity: ReturnType<typeof readState> | "unreadable"
    try {
      identity = readState(this.dir)
    } catch {
      identity = "unreadable"
    }
    if (
      identity === "unreadable" ||
      identity === "missing" ||
      identity === "malformed" ||
      identity.service_id !== this.serviceId ||
      identity.generation !== generation
    )
      throw new RegistryError(
        "displaced",
        "The service identity is no longer the one this change was made under. Nothing was changed.",
      )
  }

  /**
   * Under the writer's fence only: finish what is unequivocally finished. The judgement is taken again immediately
   * before each effect, an intent never downgrades a newer mark, and anything doubtful has already been refused by read().
   */
  private settle(generation: number): void {
    const seen = this.read()
    const j = seen.judgement
    const removePending = () => rmSync(join(this.dir, REGISTRY_PENDING_FILE), { force: true })
    if (j.state === "landed") {
      const again = this.read() // recheck before the effect
      if (again.judgement.state !== "landed" || again.judgement.pending.new_digest !== j.pending.new_digest)
        throw new RegistryError("unavailable", "The registry changed while it was being settled. Try again.")
      this.confirmOwner(generation)
      writePrivateFile(
        join(this.dir, REGISTRY_MARK_FILE),
        registryMark(this.serviceId, again.bytes!, again.doc.revision),
      )
      this.confirmOwner(generation) // the last effect is protected too
      removePending()
    } else if (j.state === "unlanded" || ("discard_pending" in j && j.discard_pending)) {
      const again = this.read()
      if (again.judgement.state !== j.state)
        throw new RegistryError("unavailable", "The registry changed while it was being settled. Try again.")
      this.confirmOwner(generation)
      removePending()
    }
  }

  /**
   * Admission at the bound. Growth stops at GROWTH_LIMIT. Anything else may use the reserved headroom up to the hard
   * limit, and if the document is still over it the OLDEST receipts are shed (never the one just made): a replay older
   * than the shed ones is not recognised, but every mutation names its expected revision, so it cannot reapply.
   * Withdrawing rights, deselecting and reconnecting therefore work at capacity, including after a restart.
   */
  private fit(doc: Doc, grows: boolean): void {
    const size = () => Buffer.byteLength(JSON.stringify(doc)) + 1
    if (grows && size() > GROWTH_LIMIT)
      throw new RegistryError(
        "limit",
        "The registry is full. Nothing was added; withdrawing access, deselecting and reconnecting still work.",
      )
    while (size() > REGISTRY_LIMIT && doc.receipts.length > 1)
      doc.receipts.splice(0, Math.max(1, Math.floor(doc.receipts.length / 10)))
    if (size() > REGISTRY_LIMIT)
      throw new RegistryError("limit", "The registry would exceed its size limit. Nothing was changed.")
  }

  private write(doc: Doc, base: Buffer | null, generation: number): void {
    const payload = JSON.stringify(doc) + "\n"
    // The bound includes the newline: what is written must be readable back under the same limit.
    if (Buffer.byteLength(payload) > REGISTRY_LIMIT)
      throw new RegistryError("limit", "The registry would exceed its size limit. Nothing was changed.")
    // Prove the result reopens before it replaces anything.
    if (!validDoc(JSON.parse(payload)))
      throw new RegistryError("unavailable", "The new registry could not be validated. Nothing was changed.")
    // The very last look before any effect: the stored registry is still exactly the bytes this change was built on,
    // and still what was committed. A copy put back since then is not built upon or replaced.
    const now = this.read()
    if ((now.bytes === null) !== (base === null) || (base !== null && !now.bytes!.equals(base)))
      throw new RegistryError(
        "store_untrusted",
        "The stored registry changed while this change was being made. Nothing was changed.",
        "conflict",
      )
    const from = doc.revision - 1
    this.confirmOwner(generation)
    // The intent comes first and is durable before the registry is touched. If it cannot be written nothing has changed.
    try {
      writePrivateFile(
        join(this.dir, REGISTRY_PENDING_FILE),
        registryPending(this.serviceId, from, base, doc.revision, payload),
      )
    } catch {
      throw new RegistryError("unavailable", "The commit could not be recorded. Nothing was changed.")
    }
    // Ownership is confirmed again right before the registry changes. A loss before this point leaves the old registry, the
    // old mark and the intent exactly as they were, for whoever holds the election now.
    this.confirmOwner(generation)
    // From the first byte on, the outcome is not known to this caller if anything fails: it is reported as such, and the
    // next writer settles it from the records (the registry that landed is completed, one that did not is discarded).
    // What may have landed is never completed on another owner's behalf: after a loss the intent and the registry stay as
    // they are as evidence, and the answer is "uncertain".
    try {
      this.lastSeen = sha256(payload) // the change this owner is about to make is its own
      writePrivateFile(this.file, payload)
      if (this.read().doc.revision !== doc.revision) throw new Error("mismatch")
      this.confirmOwner(generation)
      writePrivateFile(join(this.dir, REGISTRY_MARK_FILE), registryMark(this.serviceId, payload, doc.revision))
    } catch {
      throw new RegistryError(
        "uncertain",
        "The write may or may not have taken effect. Read the registry to learn the outcome; repeating the same operation_id is safe.",
      )
    }
    try {
      this.confirmOwner(generation)
      rmSync(join(this.dir, REGISTRY_PENDING_FILE), { force: true })
    } catch {
      /* a finished intent that could not be removed is discarded by the next writer */
    }
  }

  // ------------------------------------------------------------- registry epochs (OC21-A44-R)

  /**
   * The pieces of one new registry epoch, for the explicit recovery only. Each piece needs the live operator context of the
   * request in progress, runs under the election's fence, and confirms ownership and identity right before its effect.
   * Nothing is decided here: the caller (registry-recovery.ts) has already proven the review, the decision and the journal.
   */
  withEpoch<T>(context: unknown, generation: number, run: (writer: EpochWriter) => T): T {
    if (!this.integrated || !isLiveOperatorScope(context))
      throw new RegistryError("unauthorized", "A registry epoch needs a live operator request.")
    return this.guard.fenced(() => {
      const confirm = () => this.confirmOwner(generation)
      const raw = (): Buffer | null => readControl(this.file, REGISTRY_LIMIT)
      const writer: EpochWriter = {
        base: raw,
        plan: (input) => this.planEpoch(input),
        removePending: () => {
          confirm()
          rmSync(join(this.dir, REGISTRY_PENDING_FILE), { force: true })
        },
        writeRegistry: (plan) => {
          confirm()
          writePrivateFile(this.file, plan.payload)
          const stored = raw()
          if (!stored || sha256(stored) !== plan.digest)
            throw new RegistryError("uncertain", "The new registry could not be read back as written.")
        },
        writeMark: (plan) => {
          confirm()
          writePrivateFile(
            join(this.dir, REGISTRY_MARK_FILE),
            registryMark(this.serviceId, plan.payload, plan.revision),
          )
        },
        release: (plan) => {
          confirm()
          const stored = raw()
          if (!stored || sha256(stored) !== plan.digest)
            throw new RegistryError("store_untrusted", "The stored registry is not the new epoch.", "conflict")
          const records = readCommitRecords(this.dir)
          if (
            records.pending !== null ||
            records.mark === null ||
            records.mark === "damaged" ||
            records.mark.revision !== plan.revision ||
            records.mark.digest !== plan.digest
          )
            throw new RegistryError("store_untrusted", "The new epoch is not what was last committed.", "conflict")
          this.lastSeen = plan.digest
          this.releasedEpoch = { revision: plan.revision, digest: plan.digest }
          this.held = null
        },
      }
      return run(writer)
    })
  }

  /**
   * The next epoch of the stored registry, as exact bytes. Pure: nothing is written. Authority never survives it: every
   * grant, selection, session, receipt and attachment is dropped; each root stays only as inactive history (its generation
   * moves on, so nothing older can ever match it); the audit trail and service identity are kept; the revision is above
   * everything seen (registry, mark and any intent), so no earlier approval can be mistaken for a current one.
   */
  private planEpoch(input: {
    purpose: string
    operation: string
    at: number
    slot: number | null
    keep: boolean
    /** A rebuild of a recorded transition: the revision it was planned with (it must still be above everything seen). */
    revision?: number
    floor?: number
  }): EpochPlan {
    let base: Buffer | null
    try {
      base = readControl(this.file, REGISTRY_LIMIT)
    } catch {
      throw new RegistryError("corrupt", "The stored registry cannot be read exactly. Nothing was changed.")
    }
    let prior: Doc | null = null
    if (base) {
      try {
        const parsed: unknown = JSON.parse(base.toString("utf8"))
        // A registry that belongs to another identity or has a foreign shape is never imported: it is evidence only.
        if (validDoc(parsed) && parsed.service_id === this.serviceId) prior = parsed
      } catch {
        prior = null
      }
    }
    let seen = prior?.revision ?? 0
    try {
      const records = readCommitRecords(this.dir)
      if (records.mark && records.mark !== "damaged") seen = Math.max(seen, records.mark.revision)
      if (records.pending && records.pending !== "damaged") seen = Math.max(seen, records.pending.to_revision)
    } catch {
      /* unreadable records add nothing to the floor; the caller has already established them exactly */
    }
    seen = Math.max(seen, input.floor ?? 0)
    const revision = input.revision ?? seen + 1
    if (revision <= seen)
      throw new RegistryError("conflict", "The recorded revision is no longer above everything seen.")
    if (revision > MAX_REVISION)
      throw new RegistryError("limit", "The registry revision is at its bound. Nothing was changed.")
    const doc = this.empty()
    doc.revision = revision
    if (prior && input.keep) {
      for (const [id, ws] of Object.entries(prior.workspaces))
        doc.workspaces[id] = { ...ws, generation: ws.generation + 1, inactive: true }
      doc.audit = prior.audit.slice(-(MAX_AUDIT - 1))
    }
    doc.audit.push({
      at: input.at,
      client_id: "recovery-operator",
      operation_id: input.operation,
      kind: `epoch.${input.purpose}`.slice(0, 24),
      revision,
    })
    const payload = JSON.stringify(doc) + "\n"
    if (Buffer.byteLength(payload) > REGISTRY_LIMIT || !validDoc(JSON.parse(payload)))
      throw new RegistryError("limit", "The new registry would exceed its size limit. Nothing was changed.")
    return {
      payload,
      digest: sha256(payload),
      revision,
      size: Buffer.byteLength(payload),
      baseDigest: base ? sha256(base) : null,
      workspaces: Object.keys(doc.workspaces).length,
    }
  }

  // ------------------------------------------------------------- mutations

  private mutate<T extends Record<string, string | number>>(
    actor: unknown,
    kind: string,
    input: Record<string, unknown>,
    options: {
      operator?: boolean
      session?: boolean
      admit?: (doc: Doc, who: Actor) => void
      audit?: string
      /** Whether this operation adds to the registry (refused above GROWTH_LIMIT) or only withdraws and reconnects. */
      growth?: boolean | ((doc: Doc, who: Actor) => boolean)
      /** The only argument names this operation accepts. Anything else, such as a role or an owner flag, is refused. */
      keys: readonly string[]
      /** Judged at the final authorization boundary: after every other check and any slow validation, right before the write. */
      final?: () => void
      /** Judged against the stored receipt of a replay: a former positive result must still describe what is true now. */
      replay?: (doc: Doc, who: Actor, result: Record<string, string | number>) => void
    },
    apply: (doc: Doc, who: Actor) => T,
  ): Outcome<T> {
    try {
      if (!(actor instanceof Actor)) throw new RegistryError("unauthorized", "An authenticated connection is required.")
      if (actor.service_id !== this.serviceId)
        throw new RegistryError("unauthorized", "The connection belongs to another service.")
      if (options.operator && actor.principal !== "operator")
        throw new RegistryError("unauthorized", "Only the operator can do this.")
      if (!Object.keys(input).every((name) => ["operation_id", "expected_revision", ...options.keys].includes(name)))
        throw new RegistryError("invalid_request", "An argument is not accepted by this operation.")
      const { operation_id: operationId, expected_revision: expectedRevision, ...intent } = input
      if (typeof operationId !== "string" || !ID.test(operationId))
        throw new RegistryError("invalid_request", "A valid operation_id is required.")
      // Every mutation names the revision it was decided against, so an operation whose receipt has been evicted can
      // never re-apply stale intent.
      if (!int(expectedRevision))
        throw new RegistryError("invalid_request", "expected_revision is required and must be a whole number.")
      const digest = digestOf(kind, intent)
      const key = `${actor.client_id}:${operationId}`
      return this.guard.fenced(() => {
        // The service's own generation, read now: a connection from before a restart is no longer current.
        const identity = readState(this.dir)
        if (
          identity === "missing" ||
          identity === "malformed" ||
          identity.service_id !== this.serviceId ||
          identity.generation !== actor.service_generation
        )
          throw new RegistryError(
            "unauthorized",
            "This connection is from an earlier service generation. Connect again.",
          )
        // An unreadable, damaged, oversize, foreign or linked file is refused and left exactly where it is. What is
        // unequivocally finished is completed first, and only here, under the fence.
        this.settle(actor.service_generation)
        const current = this.read()
        const doc = current.doc
        // Current authority is judged BEFORE any stored receipt is honoured: a receipt records what happened, it never
        // grants anything. A revoked client, a stale session or a retired grant cannot get its old result back.
        // An integrated (service) registry takes an operator's authority from the live protected operator connection, which the
        // transport rechecks for every request and which is judged again here (service generation, election, revisions) in the
        // same synchronous step; it keeps no registry session for the operator, so an edit never needs an attach (and an
        // attach never moves the revision an edit was reviewed at). The isolated registry is unchanged.
        if (options.session !== false && !(this.integrated && options.operator === true)) {
          if (!sessionCurrent(doc.sessions[actor.client_id], actor))
            throw new RegistryError(
              "stale_session",
              "This connection is not the client's current session. Attach again.",
            )
        }
        options.admit?.(doc, actor)
        this.live(actor, options.final)
        const seen = doc.receipts.find((r) => r.key === key)
        if (seen && kind === "attach" && !sessionCurrent(doc.sessions[actor.client_id], actor))
          throw new RegistryError("stale_session", "This connection is not the client's current session.") // never revived by a replay
        if (seen) {
          if (seen.digest !== digest)
            throw new RegistryError("conflict", "This operation id was already used for a different request.")
          // A former positive result confers no permission. While the receipt of an enrollment, grant, selection or
          // reconcile is retained, a retry of it (at its own revision or at a refreshed one) is refused if the registration it
          // named has been removed: it neither answers as if it still held nor creates or restores anything. Re-enrolling
          // needs a new operation.
          const named = seen.result["workspace_id"]
          if (
            ["enroll", "grant", "select", "reconcile"].includes(seen.kind) &&
            typeof named === "string" &&
            !doc.workspaces[named]
          )
            throw new RegistryError(
              "not_found",
              "That registration was removed. A new enrollment needs a new operation; nothing was created or restored.",
            )
          options.replay?.(doc, actor, seen.result)
          return {
            ok: true as const,
            receipt: {
              operation_id: operationId,
              revision: seen.revision,
              outcome: "replayed" as const,
              kind: seen.kind,
            },
            data: seen.result as T,
          }
        }
        if (expectedRevision !== doc.revision)
          throw new RegistryError(
            "stale_revision",
            `The registry is at revision ${doc.revision}, not ${expectedRevision}.`,
          )
        const now = this.now()
        const grows = typeof options.growth === "function" ? options.growth(doc, actor) : options.growth === true
        if (grows) this.fit(doc, true) // refused before any work when the registry is already past its growth limit
        const data = apply(doc, actor)
        doc.revision += 1
        doc.receipts.push({ key, digest, revision: doc.revision, kind, at: now, result: data })
        if (doc.receipts.length > MAX_RECEIPTS) doc.receipts.splice(0, doc.receipts.length - MAX_RECEIPTS)
        doc.audit.push({
          at: now,
          client_id: actor.client_id,
          operation_id: operationId,
          kind: options.audit ?? kind,
          ...(typeof data["workspace_id"] === "string" ? { workspace_id: data["workspace_id"] } : {}),
          revision: doc.revision,
        })
        if (doc.audit.length > MAX_AUDIT) doc.audit.splice(0, doc.audit.length - MAX_AUDIT)
        this.fit(doc, grows)
        this.live(actor, options.final)
        this.write(doc, current.bytes, actor.service_generation)
        return {
          ok: true as const,
          receipt: { operation_id: operationId, revision: doc.revision, outcome: "applied" as const, kind },
          data,
        }
      })
    } catch (error) {
      return this.failure(error)
    }
  }

  /** The final authorization boundary of an effect, and the gate in front of a stored receipt (see Actor.authorize). */
  private live(actor: Actor, final?: () => void): void {
    if (actor.authorize && !actor.authorize())
      throw new RegistryError(
        "unauthorized",
        "This principal is no longer current (expired, revoked, replaced or without the scope). Nothing was changed.",
      )
    final?.()
  }

  private failure(error: unknown): Failure {
    if (error instanceof RegistryError)
      return {
        ok: false,
        code: error.code,
        message: error.message,
        ...(error.reason ? { reason: error.reason } : {}),
      }
    if (error instanceof OwnershipError)
      return {
        ok: false,
        code: error.kind === "displaced" || error.kind === "removed" ? "displaced" : "unavailable",
        message: "This service no longer holds the registry. Nothing was changed.",
      }
    return {
      ok: false,
      code: "unavailable",
      message: "The registry operation could not be completed. Nothing was changed.",
    }
  }

  /** A client's connection becomes its current session. An older session of the same client is stale from then on. */
  attach(actor: Actor, input: { operation_id: string; expected_revision: number }): Outcome<{ client_id: string }> {
    return this.mutate(
      actor,
      "attach",
      { ...input },
      { session: false, keys: [], growth: (doc, who) => !doc.sessions[who.client_id] },
      (doc, who) => {
        const before = doc.sessions[who.client_id]
        if (before) {
          // Ordering comes only from the service: (generation, connection order) must strictly increase. Anything at or
          // below the current one is a displaced connection, whatever has happened since, and a malformed record
          // that cannot be ordered is refused too.
          const newer =
            who.service_generation > before.generation ||
            (who.service_generation === before.generation && who.connection_order > before.order)
          const same =
            who.session === before.session &&
            who.connection_order === before.order &&
            who.service_generation === before.generation
          if (!newer && !same)
            throw new RegistryError(
              "stale_session",
              "This connection was replaced by a newer one and cannot become current again.",
            )
        } else {
          // A new client identity needs a slot. A few are kept for operators so that ordinary clients can never lock them out.
          const all = Object.values(doc.sessions)
          const ordinary = all.filter((s) => s.principal === "client").length
          if (
            all.length >= MAX_CLIENTS ||
            (who.principal === "client" && ordinary >= MAX_CLIENTS - RESERVED_OPERATOR_CLIENTS)
          )
            throw new RegistryError("limit", "No client slot is available for this identity.")
        }
        doc.sessions[who.client_id] = {
          session: who.session,
          order: who.connection_order,
          generation: who.service_generation,
          principal: who.principal,
          at: this.now(),
        }
        return { client_id: who.client_id }
      },
    )
  }

  enroll(
    actor: Actor,
    input: { operation_id: string; root: string; name?: string; expected_identity?: string; expected_revision: number },
  ) {
    return this.mutate(
      actor,
      "enroll",
      { ...input },
      { operator: true, growth: true, keys: ["root", "name", "expected_identity"] },
      (doc) => {
        if (typeof input.root !== "string") throw new RegistryError("invalid_request", "A project root is required.")
        const name = input.name === undefined ? undefined : String(input.name)
        if (name !== undefined && (name.length === 0 || name.length > 80 || /[\u0000-\u001f]/.test(name)))
          throw new RegistryError("invalid_request", "The name is empty, too long or has control characters.")
        const found = canonicalRoot(input.root)
        // What the operator reviewed is a physical directory, not a string: if it is another one now, nothing is enrolled.
        if (input.expected_identity !== undefined && input.expected_identity !== found.identity)
          throw new RegistryError("replaced", "The directory is not the one that was reviewed. Nothing was enrolled.")
        if (Object.keys(doc.workspaces).length >= MAX_WORKSPACES)
          throw new RegistryError("limit", "Too many registered workspaces.")
        for (const ws of Object.values(doc.workspaces))
          if (within(ws.root_key, found.key) || within(found.key, ws.root_key))
            throw new RegistryError("overlap", "This root is the same as, inside or around a registered workspace.")
        const id = randomBytes(16).toString("hex")
        doc.workspaces[id] = {
          id,
          name: name ?? (basename(found.root) || "project"),
          root: found.root,
          root_key: found.key,
          identity: found.identity,
          enrolled_at: this.now(),
          generation: 1,
        }
        return { workspace_id: id, generation: 1 }
      },
    )
  }

  /** Explicit reconciliation of a moved or replaced root. A copy is never adopted by `moved`; `rebind` is a decision. */
  reconcile(
    actor: Actor,
    input: {
      operation_id: string
      workspace_id: string
      mode: "moved" | "rebind"
      root?: string
      expected_identity?: string
      expected_generation: number
      expected_revision: number
    },
  ) {
    return this.mutate(
      actor,
      "reconcile",
      { ...input },
      {
        operator: true,
        audit: `reconcile.${String(input.mode)}`,
        keys: ["workspace_id", "mode", "root", "expected_generation", "expected_identity"],
      },
      (doc) => {
        const ws = doc.workspaces[String(input.workspace_id)]
        if (!ws) throw new RegistryError("not_found", "No such workspace.")
        if (input.mode !== "moved" && input.mode !== "rebind")
          throw new RegistryError("invalid_request", "mode must be moved or rebind.")
        if (input.expected_generation !== ws.generation)
          throw new RegistryError("stale_generation", "The workspace changed since it was read.")
        const found = canonicalRoot(input.root ?? ws.root)
        if (input.expected_identity !== undefined && input.expected_identity !== found.identity)
          throw new RegistryError("replaced", "The directory is not the one that was reviewed. Nothing was changed.")
        for (const other of Object.values(doc.workspaces))
          if (other.id !== ws.id && (within(other.root_key, found.key) || within(found.key, other.root_key)))
            throw new RegistryError(
              "overlap",
              "This root is the same as, inside or around another registered workspace.",
            )
        if (input.mode === "moved") {
          if (found.identity !== ws.identity)
            throw new RegistryError(
              "replaced",
              "This is a different directory, not the registered one moved. A copy is not a move; rebind is an explicit decision.",
            )
          if (found.key === ws.root_key) throw new RegistryError("invalid_request", "The root has not moved.")
        }
        ws.root = found.root
        ws.root_key = found.key
        ws.identity = found.identity
        ws.generation += 1
        delete ws.inactive // the root was resolved again just now: this is the revalidation
        // Every grant and selection on the old binding is retired with its generation.
        for (const [key, grant] of Object.entries(doc.grants)) if (grant.workspace_id === ws.id) delete doc.grants[key]
        for (const [client, selected] of Object.entries(doc.selections))
          if (selected.workspace_id === ws.id) delete doc.selections[client]
        return { workspace_id: ws.id, generation: ws.generation }
      },
    )
  }

  grant(
    actor: Actor,
    input: {
      operation_id: string
      client_id: string
      workspace_id: string
      expected_generation: number
      expected_revision: number
    },
    /** The service's own check that the target is still a current, scoped principal, asked at the final boundary. */
    authorize?: () => boolean,
  ) {
    return this.mutate(
      actor,
      "grant",
      { ...input },
      {
        operator: true,
        growth: true,
        keys: ["client_id", "workspace_id", "expected_generation"],
        // A stored positive result is current only while that very grant still stands: after a revoke, or a revoke and a re-grant,
        // an old receipt neither answers as success nor stands in for the new grant.
        replay: (doc, _who, result) => {
          const now = doc.grants[`${String(input.client_id)}:${String(input.workspace_id)}`]
          if (!now || now.grant_generation !== result["grant_generation"])
            throw new RegistryError(
              "stale_generation",
              "That grant no longer stands. Review the current assignments; nothing was granted or restored.",
            )
        },
        ...(authorize
          ? {
              final: () => {
                if (!authorize())
                  throw new RegistryError(
                    "unauthorized",
                    "The grant target is no longer a current principal. Nothing was granted.",
                  )
              },
            }
          : {}),
      },
      (doc) => {
        const ws = doc.workspaces[String(input.workspace_id)]
        if (!ws) throw new RegistryError("not_found", "No such workspace.")
        if (typeof input.client_id !== "string" || !ID.test(input.client_id))
          throw new RegistryError("invalid_request", "A valid client_id is required.")
        if (input.expected_generation !== ws.generation)
          throw new RegistryError("stale_generation", "The workspace changed since it was read.")
        if (ws.inactive)
          throw new RegistryError(
            "unverified",
            "This root was kept only as history by a registry recovery. Revalidate it before it is granted again.",
          )
        const status = observe(ws)
        if (status !== "ready") throw new RegistryError(status, `The workspace root is ${status}.`)
        const key = `${input.client_id}:${ws.id}`
        const before = doc.grants[key]
        if (before) throw new RegistryError("conflict", "This client already has access.")
        if (Object.keys(doc.grants).length >= MAX_WORKSPACES * 64) throw new RegistryError("limit", "Too many grants.")
        doc.grants[key] = {
          client_id: input.client_id,
          workspace_id: ws.id,
          generation: ws.generation,
          grant_generation: doc.revision + 1,
          at: this.now(),
        }
        return { workspace_id: ws.id, grant_generation: doc.grants[key]!.grant_generation }
      },
    )
  }

  /**
   * Removes one registration (OC21-A43). Operator only, and complete: the registration, every grant on it (any client) and
   * every selection of it are gone in the one commit. Durable audit, every unrelated registration, grant, selection and
   * session, and every stored receipt are kept: a retained receipt of an enrollment, grant, selection or reconcile that
   * named it is the memory that stops a retry (whatever revision it now names) from creating or restoring anything, and a
   * retry of such an operation is refused for as long as it is retained. A former positive result confers no permission.
   * Receipts keep their usual bounded eviction. The removal's own receipt is the replay protection for the removal itself.
   *
   * It never looks at the filesystem: an offline, replaced, moved-away or inactive root is removed exactly like an active
   * one, and nothing in a project folder is read, written or deleted. It names the registration by id and the generation the
   * operator reviewed (a rebound or moved one is refused as stale), and the registry revision, like every change. Removal
   * only withdraws, so it works at the registry's limits (it never grows the registry).
   *
   * A later enrollment of the same path (or an alias of it) is a NEW registration: a new identifier, generation 1, no
   * grants, no selection. Nothing is inferred or restored from the old one, and an old identifier or generation is refused,
   * never mapped to the new one.
   *
   * THE OWNER DRAIN CONTRACT (a dependency of the service that routes work to project owners, OC21-A36; nothing here
   * routes, admits or drains anything). The removal commits at ONE registry revision R, `removed_revision`, returned in the
   * receipt with the workspace identifier and the generation it had, and recorded in the audit.
   * 1. Serialize admission with retirement at R. A registry read that shows the registration, followed LATER by an
   *    unconditional dispatch, is not enough: the removal can commit between the two. Admission of new work for a workspace
   *    and the commit of its removal must be ordered by one fence, so that every piece of work is either admitted before R
   *    (and is old work, see 2) or is refused because the registration is absent at R or later. The registry only supplies
   *    the single point R and the fact that, from R, list, selection, grant and select refuse the identifier.
   * 2. Drain before a successor. Work admitted below R may finish or be cancelled by its owner. No owner may be activated
   *    for the same root (the same path under this or another registration, an alias, or a re-enrollment) until the old
   *    ownership of that root has drained or been resolved. The old owner never deletes project data, and nothing admitted
   *    below R is re-admitted.
   * 3. Unresolved work is recorded by the router, in its own persistent record. The registry's audit is bounded
   *    (MAX_AUDIT entries) and is evidence that R happened, not the place where outstanding work lives.
   * 4. Re-use. The same path or name later is a different registration with a different identifier; a request carrying the
   *    old identifier or generation is refused, never mapped to the new one, and an old operation is never answered as if it
   *    still held.
   */
  remove(
    actor: Actor,
    input: { operation_id: string; workspace_id: string; expected_generation: number; expected_revision: number },
  ) {
    return this.mutate(
      actor,
      "remove",
      { ...input },
      { operator: true, audit: "remove", keys: ["workspace_id", "expected_generation"] },
      (doc) => {
        const id = String(input.workspace_id)
        const ws = doc.workspaces[id]
        if (!ws) throw new RegistryError("not_found", "No such workspace.")
        if (input.expected_generation !== ws.generation)
          throw new RegistryError("stale_generation", "The workspace changed since it was read. Nothing was removed.")
        for (const [key, grant] of Object.entries(doc.grants)) if (grant.workspace_id === id) delete doc.grants[key]
        for (const [client, chosen] of Object.entries(doc.selections))
          if (chosen.workspace_id === id) delete doc.selections[client]
        delete doc.workspaces[id]
        // The revision this change will have: from here on the workspace is absent, and new work for it is refused.
        return { workspace_id: id, generation: ws.generation, removed_revision: doc.revision + 1 }
      },
    )
  }

  revoke(
    actor: Actor,
    input: {
      operation_id: string
      client_id: string
      workspace_id: string
      /** The registration generation and the grant generation that were reviewed. Required by the integrated registry. */
      expected_generation?: number
      expected_grant_generation?: number
      expected_revision: number
    },
  ) {
    return this.mutate(
      actor,
      "revoke",
      { ...input },
      { operator: true, keys: ["client_id", "workspace_id", "expected_generation", "expected_grant_generation"] },
      (doc) => {
        const key = `${String(input.client_id)}:${String(input.workspace_id)}`
        const grant = doc.grants[key]
        if (this.integrated && (!int(input.expected_generation, 1) || !int(input.expected_grant_generation, 1)))
          throw new RegistryError(
            "invalid_request",
            "Name the registration generation and the grant generation that were reviewed.",
          )
        if (!grant) throw new RegistryError("not_found", "This client has no active access to revoke.")
        if (input.expected_generation !== undefined && input.expected_generation !== grant.generation)
          throw new RegistryError("stale_generation", "The registration generation changed since it was reviewed.")
        if (input.expected_grant_generation !== undefined && input.expected_grant_generation !== grant.grant_generation)
          throw new RegistryError("stale_generation", "That is not the grant that was reviewed (it was replaced).")
        delete doc.grants[key] // withdrawal shrinks the registry; nothing needs to be kept to prove it
        if (doc.selections[grant.client_id]?.workspace_id === grant.workspace_id) delete doc.selections[grant.client_id]
        return { workspace_id: grant.workspace_id, grant_generation: grant.grant_generation }
      },
    )
  }

  select(
    actor: Actor,
    input: { operation_id: string; workspace_id: string; expected_generation: number; expected_revision: number },
  ) {
    const admit = (doc: Doc, who: Actor) => {
      const ws = doc.workspaces[String(input.workspace_id)]
      if (!ws) throw new RegistryError("not_found", "No such workspace.")
      const grant = doc.grants[`${who.client_id}:${ws.id}`]
      if (who.principal !== "operator" && (!grant || grant.generation !== ws.generation))
        throw new RegistryError("unauthorized", "This client has no current access to that workspace.")
    }
    return this.mutate(
      actor,
      "select",
      { ...input },
      {
        admit,
        keys: ["workspace_id", "expected_generation"],
        replay: (doc, who, result) => {
          if (who.principal === "operator") return
          const now = doc.grants[`${who.client_id}:${String(input.workspace_id)}`]
          if (!now || now.grant_generation !== result["grant_generation"])
            throw new RegistryError(
              "unauthorized",
              "That access no longer stands. Nothing was selected; review the current assignments.",
            )
        },
      },
      (doc, who) => {
        const ws = doc.workspaces[String(input.workspace_id)]
        if (!ws) throw new RegistryError("not_found", "No such workspace.")
        if (input.expected_generation !== ws.generation)
          throw new RegistryError("stale_generation", "The workspace changed since it was read.")
        const grant = doc.grants[`${who.client_id}:${ws.id}`]
        if (who.principal !== "operator" && (!grant || grant.generation !== ws.generation))
          throw new RegistryError("unauthorized", "This client has no current access to that workspace.")
        const status = observe(ws)
        if (status !== "ready") throw new RegistryError(status, `The workspace root is ${status}.`)
        doc.selections[who.client_id] = {
          workspace_id: ws.id,
          generation: ws.generation,
          grant_generation: grant?.grant_generation ?? 0,
          at: this.now(),
        }
        return { workspace_id: ws.id, generation: ws.generation, grant_generation: grant?.grant_generation ?? 0 }
      },
    )
  }

  deselect(actor: Actor, input: { operation_id: string; expected_revision: number }) {
    return this.mutate(actor, "deselect", { ...input }, { keys: [] }, (doc, who) => {
      delete doc.selections[who.client_id]
      return { client_id: who.client_id }
    })
  }

  // ------------------------------------------------------------------- reads

  /** Reads follow the same rules as writes: the connection must be current (service generation and session). */
  private actorFor(actor: unknown, doc?: Doc): Actor {
    if (!(actor instanceof Actor) || actor.service_id !== this.serviceId)
      throw new RegistryError("unauthorized", "An authenticated connection is required.")
    const identity = readState(this.dir)
    if (
      identity === "missing" ||
      identity === "malformed" ||
      identity.service_id !== this.serviceId ||
      identity.generation !== actor.service_generation
    )
      throw new RegistryError("unauthorized", "This connection is from an earlier service generation. Connect again.")
    if (doc && !(this.integrated && actor.principal === "operator")) {
      if (!sessionCurrent(doc.sessions[actor.client_id], actor))
        throw new RegistryError("stale_session", "This connection is not the client's current session. Attach again.")
    }
    return actor
  }

  /**
   * Withdraws client identities by their exact registry id (OC21-A13-T2): each one's session record, grants and selection go in one
   * commit that never grows the registry. An identity whose secure grant has long expired is withdrawn exactly like a live one, and
   * nothing about any other identity (above all a successor, which has a different id) is touched.
   */
  retire(actor: Actor, input: { operation_id: string; client_ids: string[]; expected_revision: number }) {
    return this.mutate(
      actor,
      "retire",
      { ...input },
      { operator: true, audit: "retire", keys: ["client_ids"] },
      (doc) => {
        const ids = input.client_ids
        if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_CLIENTS || new Set(ids).size !== ids.length)
          throw new RegistryError("invalid_request", "Name each client identity to withdraw once (at most 64).")
        let retired = 0
        for (const id of ids) {
          if (typeof id !== "string" || !ID.test(id))
            throw new RegistryError("invalid_request", "A client identity is not valid.")
          const held =
            id in doc.sessions || id in doc.selections || Object.values(doc.grants).some((g) => g.client_id === id)
          delete doc.sessions[id]
          delete doc.selections[id]
          for (const [key, grant] of Object.entries(doc.grants)) if (grant.client_id === id) delete doc.grants[key]
          if (held) retired++
        }
        return { retired }
      },
    )
  }

  /** Passive, operator only: every client identity the registry still holds anything for (session, grants, selection). */
  clients(
    actor: Actor,
  ):
    { ok: true; clients: Array<{ client_id: string; session: boolean; grants: number; selected: boolean }> } | Failure {
    try {
      const { doc } = this.read()
      const who = this.actorFor(actor, doc)
      if (who.principal !== "operator") throw new RegistryError("unauthorized", "Only the operator can do this.")
      const ids = new Set<string>([
        ...Object.keys(doc.sessions),
        ...Object.keys(doc.selections),
        ...Object.values(doc.grants).map((g) => g.client_id),
      ])
      return {
        ok: true,
        clients: [...ids].sort().map((id) => ({
          client_id: id,
          session: id in doc.sessions,
          grants: Object.values(doc.grants).filter((g) => g.client_id === id).length,
          selected: id in doc.selections,
        })),
      }
    } catch (error) {
      return this.failure(error)
    }
  }

  /** Passive, operator only: every stored assignment, by full identity, registration, and both generations. Nothing is written. */
  assignments(actor: Actor):
    | {
        ok: true
        assignments: Array<{
          client_id: string
          workspace_id: string
          generation: number
          grant_generation: number
          current: boolean
        }>
      }
    | Failure {
    try {
      const { doc } = this.read()
      const who = this.actorFor(actor, doc)
      if (who.principal !== "operator") throw new RegistryError("unauthorized", "Only the operator can do this.")
      return {
        ok: true,
        assignments: Object.values(doc.grants)
          .map((g) => ({
            client_id: g.client_id,
            workspace_id: g.workspace_id,
            generation: g.generation,
            grant_generation: g.grant_generation,
            // Whether the registration is still at the generation the grant was made for.
            current: doc.workspaces[g.workspace_id]?.generation === g.generation,
          }))
          .sort((a, b) =>
            a.client_id === b.client_id
              ? a.workspace_id < b.workspace_id
                ? -1
                : 1
              : a.client_id < b.client_id
                ? -1
                : 1,
          ),
      }
    } catch (error) {
      return this.failure(error)
    }
  }

  /**
   * Passive, content-free facts about registrations for the agent catalog (OC21-A35): the generation, whether a recovery kept the
   * registration only as history, and (when a client identity is named) whether that identity holds a CURRENT grant for it. No path,
   * no name, nothing written. A held registry reads nothing and refuses. The root is observed (read-only metadata) only for the
   * operator or for a client that holds a current grant: a client's question never probes a root it has no grant for (status null).
   */
  facts(workspaceId: string, clientId?: string): { ok: true; fact: WorkspaceFact | null } | Failure {
    const out = this.factsMany([workspaceId], clientId)
    return out.ok ? { ok: true, fact: out.facts[workspaceId] ?? null } : out
  }

  /** The same facts for up to 64 registrations from ONE validated read of the registry. */
  factsMany(ids: string[], clientId?: string): { ok: true; facts: Record<string, WorkspaceFact | null> } | Failure {
    try {
      if (!Array.isArray(ids) || ids.length > MAX_WORKSPACES)
        throw new RegistryError("invalid_request", "At most 64 registrations at a time.")
      const { doc } = this.read()
      const facts: Record<string, WorkspaceFact | null> = {}
      for (const id of ids) {
        if (typeof id !== "string" || !ID.test(id) || id in facts) continue
        const ws = doc.workspaces[id]
        if (!ws) {
          facts[id] = null
          continue
        }
        const grant = clientId === undefined ? undefined : doc.grants[`${clientId}:${ws.id}`]
        const granted = grant !== undefined && grant.generation === ws.generation
        facts[id] = {
          generation: ws.generation,
          inactive: ws.inactive === true,
          granted,
          grant_generation: granted && grant ? grant.grant_generation : null,
          status: clientId === undefined || granted ? observe(ws) : null,
        }
      }
      return { ok: true, facts }
    } catch (error) {
      return this.failure(error)
    }
  }

  /** Passive, operator only: the canonical form of a root (what an enrollment accepts), with nothing registered or written. */
  resolve(actor: Actor, root: string): { ok: true; root: string; identity: string } | Failure {
    try {
      this.actorFor(actor)
      if (actor.principal !== "operator") throw new RegistryError("unauthorized", "Only the operator can do this.")
      if (typeof root !== "string") throw new RegistryError("invalid_request", "A project root is required.")
      const found = canonicalRoot(root)
      return { ok: true, root: found.root, identity: found.identity }
    } catch (error) {
      return this.failure(error)
    }
  }

  /** Passive: nothing is written, started or consumed. The operator sees every workspace, a client only its grants. */
  list(actor: Actor):
    | {
        ok: true
        workspaces: Array<{ id: string; name: string; root: string; generation: number; status: RootStatus }>
      }
    | Failure {
    try {
      const { doc } = this.read()
      const who = this.actorFor(actor, doc)
      const visible = Object.values(doc.workspaces).filter(
        (ws) => who.principal === "operator" || doc.grants[`${who.client_id}:${ws.id}`]?.generation === ws.generation,
      )
      return {
        ok: true,
        workspaces: visible.map((ws) => ({
          id: ws.id,
          name: ws.name,
          root: ws.root,
          generation: ws.generation,
          status: observe(ws),
        })),
      }
    } catch (error) {
      return this.failure(error)
    }
  }

  /** The client's current selection, only while every part of it is still true. */
  selection(
    actor: Actor,
  ):
    | { ok: true; selected: { workspace_id: string; generation: number; root: string } | null; reason?: string }
    | Failure {
    try {
      const { doc } = this.read()
      const who = this.actorFor(actor, doc)
      const chosen = doc.selections[who.client_id]
      if (!chosen) return { ok: true, selected: null, reason: "none" }
      const ws = doc.workspaces[chosen.workspace_id]
      if (!ws || ws.generation !== chosen.generation) return { ok: true, selected: null, reason: "stale_generation" }
      const grant = doc.grants[`${who.client_id}:${ws.id}`]
      if (
        who.principal !== "operator" &&
        (!grant || grant.grant_generation !== chosen.grant_generation || grant.generation !== ws.generation)
      )
        return { ok: true, selected: null, reason: "revoked" }
      const status = observe(ws)
      if (status !== "ready") return { ok: true, selected: null, reason: status }
      return { ok: true, selected: { workspace_id: ws.id, generation: ws.generation, root: ws.root } }
    } catch (error) {
      return this.failure(error)
    }
  }

  revision(): number {
    return this.read().doc.revision
  }

  audit(actor: Actor, limit = 50): { ok: true; entries: AuditEntry[] } | Failure {
    try {
      const { doc } = this.read()
      const who = this.actorFor(actor, doc)
      if (who.principal !== "operator") throw new RegistryError("unauthorized", "Only the operator can read the audit.")
      return { ok: true, entries: doc.audit.slice(-Math.min(Math.max(1, Math.floor(limit)), MAX_AUDIT)) }
    } catch (error) {
      return this.failure(error)
    }
  }
}
