/**
 * Stable service-wide agent identities (OC21-A35), independent of any provider or project.
 *
 * WHAT IS STORED. One private catalog (agents.json) bound to the service and to the accepted workspace-registry epoch: agent
 * identities (a random 128-bit id, a display name that need not be unique, a mode, declared capability NAMES), tombstones of retired
 * ids, at most one current endpoint binding per agent (the PUBLIC grant selector of an authenticated principal and a binding
 * generation), and per-registration memberships (a registration id and the registration generation it was made for). It stores no
 * content, no secret, no key and no path. Presence, capability evidence and report sequences are NEVER stored: they live in memory
 * and a restart cannot refresh them.
 *
 * COMMIT BOUNDARY. The A44 order, with the registry-commit helpers reused as exported: write an intent, replace the catalog, write the
 * mark, remove the intent. Every mutation names its expected revision and an operation id whose receipt is kept, so a retry of the
 * same intent answers with its prior receipt and a different intent with the same id is a conflict.
 *
 * HOLD AND RECOVERY. A catalog is HELD on every new owner, whatever it finds. Opening and reading never settle, complete a mark,
 * remove an intent or adopt anything: a coherent but OLDER catalog and mark pair (put back as a whole) cannot be told from the real
 * one by any record kept in this folder, so only an operator who is shown the exact bytes can release it. A review is passive and
 * issues a single-use decision bound to the service, the accepted registry epoch, the owner generation and incarnation, the live
 * operator connection and the sha256 of the exact catalog + mark + intent set. Applying it re-verifies that digest under the writer's
 * fence immediately before the first effect, keeps the proven identities, and starts a NEW revision on the CURRENT epoch with no
 * endpoint, no readiness and no membership grant carried over (memberships stay as inactive history until granted again).
 *
 * Not claimed: a restored whole set (catalog + mark + intent) is judged by the operator from what the review shows, not proven.
 */
import { randomBytes } from "node:crypto"
import { readdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { createPrivateFile, writePrivateFile } from "../core/atomic-file.js"
import type { WriteGuard } from "../runtime/ownership.js"
import { ServiceError } from "./protocol.js"
import {
  judgeStore,
  markText,
  registryPending,
  sha256,
  type CommitRecords,
  type Judgement,
  type Mark,
  type Pending,
  type RegistryFacts,
} from "./registry-commit.js"
import {
  AGENTS_EVIDENCE_PREFIX,
  AGENTS_EVIDENCE_SLOTS,
  AGENTS_FILE,
  AGENTS_LIMIT,
  AGENTS_MARK_FILE,
  AGENTS_PENDING_FILE,
  CONTROL_LIMITS,
  foldName,
  readControl,
  readState,
  verifyPrivate,
} from "./state.js"

// ------------------------------------------------------------------ limits and shapes

export const MAX_AGENTS = 64
export const MAX_MEMBERSHIPS = 256
export const MAX_TOMBSTONES = 64
export const MAX_RECEIPTS = 64
export const MAX_AUDIT = 128
export const MAX_DECLARED = 16
export const PRESENCE_TTL_MS = 30_000
export const EVIDENCE_TTL_MIN_MS = 1_000
export const EVIDENCE_TTL_MAX_MS = 600_000
export const DECISION_TTL_MS = 60_000
export const MAX_EVIDENCE = 1024
export const MAX_OBSERVED = 512
const GROWTH_LIMIT = Math.floor(AGENTS_LIMIT * 0.8)
const PAGE_BYTES = 40 * 1024
const ROW_PAGE = { default: 32, max: 64 }

export const MODES = ["linked", "managed", "native", "external"] as const
export type Mode = (typeof MODES)[number]
export type Availability = "unknown" | "unsupported" | "denied" | "offline" | "busy" | "ready"

const OPERATION = /^[A-Za-z0-9_-]{8,64}$/
const AGENT_ID = /^ag-[0-9a-f]{32}$/
const GRANT_ID = /^[0-9a-f]{32}$/
const WORKSPACE_ID = /^[A-Za-z0-9_-]{8,64}$/
const CAPABILITY = /^[a-z][a-z0-9._-]{0,31}$/
const HEX32 = /^[0-9a-f]{32}$/
const HEX64 = /^[0-9a-f]{64}$/
const NAME = /^[^\u0000-\u001f\u007f-\u009f]{1,80}$/
export const OPERATOR_ID = "operator-console"

interface AgentRec {
  id: string
  name: string
  mode: Mode
  declared: string[]
  /** Counts every change of the agent's endpoint binding (and starts every epoch anew), so an old report is never current. */
  generation: number
  created: number
}
interface Binding {
  grant_id: string
  generation: number
  at: number
}
interface Membership {
  agent_id: string
  workspace_id: string
  workspace_generation: number
  generation: number
  inactive?: true
  at: number
}
interface Tombstone {
  id: string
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
  actor: string
  operation_id: string
  kind: string
  agent_id?: string
  revision: number
}
interface Doc {
  schema_version: 1
  service_id: string
  epoch: string
  revision: number
  agents: Record<string, AgentRec>
  bindings: Record<string, Binding>
  memberships: Record<string, Membership>
  tombstones: Tombstone[]
  receipts: Receipt[]
  audit: AuditEntry[]
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const int = (v: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): v is number =>
  Number.isSafeInteger(v) && (v as number) >= min && (v as number) <= max
const only = (v: Record<string, unknown>, keys: readonly string[], optional: readonly string[] = []) =>
  Object.keys(v).every((k) => keys.includes(k) || optional.includes(k)) && keys.every((k) => k in v)

function validDoc(v: unknown): v is Doc {
  if (
    !isRecord(v) ||
    !only(v, [
      "schema_version",
      "service_id",
      "epoch",
      "revision",
      "agents",
      "bindings",
      "memberships",
      "tombstones",
      "receipts",
      "audit",
    ])
  )
    return false
  if (v["schema_version"] !== 1 || typeof v["service_id"] !== "string" || !HEX32.test(v["service_id"])) return false
  if (typeof v["epoch"] !== "string" || !HEX32.test(v["epoch"]) || !int(v["revision"], 1)) return false
  const { agents, bindings, memberships, tombstones, receipts, audit } = v as Record<string, unknown>
  if (!isRecord(agents) || Object.keys(agents).length > MAX_AGENTS) return false
  for (const [id, a] of Object.entries(agents)) {
    if (!isRecord(a) || !only(a, ["id", "name", "mode", "declared", "generation", "created"]) || a["id"] !== id)
      return false
    if (!AGENT_ID.test(id) || typeof a["name"] !== "string" || !NAME.test(a["name"])) return false
    if (!(MODES as readonly unknown[]).includes(a["mode"]) || !int(a["generation"], 1) || !int(a["created"], 1))
      return false
    const d = a["declared"]
    if (
      !Array.isArray(d) ||
      d.length > MAX_DECLARED ||
      new Set(d).size !== d.length ||
      !d.every((c) => typeof c === "string" && CAPABILITY.test(c))
    )
      return false
  }
  if (!isRecord(bindings)) return false
  const grants = new Set<string>()
  for (const [id, b] of Object.entries(bindings)) {
    const agent = (agents as Record<string, AgentRec>)[id]
    if (!agent || !isRecord(b) || !only(b, ["grant_id", "generation", "at"])) return false
    if (typeof b["grant_id"] !== "string" || !GRANT_ID.test(b["grant_id"]) || grants.has(b["grant_id"])) return false
    grants.add(b["grant_id"])
    if (!int(b["generation"], 1) || (b["generation"] as number) !== agent.generation || !int(b["at"], 0)) return false
  }
  if (!isRecord(memberships) || Object.keys(memberships).length > MAX_MEMBERSHIPS) return false
  for (const [key, m] of Object.entries(memberships)) {
    if (
      !isRecord(m) ||
      !only(m, ["agent_id", "workspace_id", "workspace_generation", "generation", "at"], ["inactive"])
    )
      return false
    if (
      key !== `${String(m["agent_id"])}:${String(m["workspace_id"])}` ||
      !((m["agent_id"] as string) in (agents as object))
    )
      return false
    if (typeof m["workspace_id"] !== "string" || !WORKSPACE_ID.test(m["workspace_id"])) return false
    if (!int(m["workspace_generation"], 1) || !int(m["generation"], 1) || !int(m["at"], 0)) return false
    if ("inactive" in m && m["inactive"] !== true) return false
  }
  if (!Array.isArray(tombstones) || tombstones.length > MAX_TOMBSTONES) return false
  const seen = new Set<string>()
  for (const t of tombstones) {
    if (
      !isRecord(t) ||
      !only(t, ["id", "at"]) ||
      typeof t["id"] !== "string" ||
      !AGENT_ID.test(t["id"]) ||
      !int(t["at"], 0)
    )
      return false
    if (seen.has(t["id"]) || t["id"] in (agents as object)) return false
    seen.add(t["id"])
  }
  if (!Array.isArray(receipts) || receipts.length > MAX_RECEIPTS) return false
  for (const r of receipts) {
    if (!isRecord(r) || !only(r, ["key", "digest", "revision", "kind", "at", "result"])) return false
    if (typeof r["key"] !== "string" || typeof r["digest"] !== "string" || !HEX64.test(r["digest"])) return false
    if (!int(r["revision"], 1) || typeof r["kind"] !== "string" || !int(r["at"], 0) || !isRecord(r["result"]))
      return false
    if (!Object.values(r["result"]).every((x) => typeof x === "string" || typeof x === "number")) return false
  }
  if (!Array.isArray(audit) || audit.length > MAX_AUDIT) return false
  for (const e of audit) {
    if (!isRecord(e) || !only(e, ["at", "actor", "operation_id", "kind", "revision"], ["agent_id"])) return false
    if (
      !int(e["at"], 0) ||
      typeof e["actor"] !== "string" ||
      typeof e["operation_id"] !== "string" ||
      typeof e["kind"] !== "string" ||
      !int(e["revision"], 0)
    )
      return false
  }
  return true
}

// ------------------------------------------------------------------ errors and principals

export type AgentCode =
  | "invalid_request"
  | "unauthorized"
  | "not_found"
  | "conflict"
  | "stale_revision"
  | "stale_generation"
  | "stale_report"
  | "limit"
  | "held"
  | "unavailable"
  | "uncertain"
  | "displaced"
  | "store_untrusted"
  | "evidence_full"

export class AgentError extends Error {
  constructor(
    readonly code: AgentCode,
    message: string,
    /** A typed reason, so no caller ever reads a message. */
    readonly reason?: string,
  ) {
    super(message)
    this.name = "AgentError"
  }
}
export interface Failure {
  ok: false
  code: AgentCode
  message: string
  reason?: string
}
export type Outcome<T> =
  | {
      ok: true
      receipt: { operation_id: string; revision: number; outcome: "applied" | "replayed"; kind: string }
      data: T
    }
  | Failure

/** What the service's authenticated layer knows about a connection. Never taken from a request body. */
export interface VerifiedPrincipal {
  service_id: string
  service_generation: number
  role: "operator" | "client"
  /** The PUBLIC grant selector of a client (never a key); anything for the operator. */
  selector: string
  /** The A13 registry identity of a client (for workspace visibility); OPERATOR_ID for the operator. */
  client_id: string
  /** Changes with every connection. */
  session: string
  /** The service's own connection order. */
  order: number
  /** The owner incarnation (a release is bound to it). */
  incarnation: string
  /** The service's live judgement that this very principal is still good (unexpired, unrevoked, current connection). */
  live: () => boolean
}

/** Constructed only from a verified connection: a caller cannot make one out of request fields. */
export class AgentPrincipal {
  private constructor(
    readonly service_id: string,
    readonly service_generation: number,
    readonly role: "operator" | "client",
    readonly selector: string,
    readonly client_id: string,
    readonly session: string,
    readonly order: number,
    readonly incarnation: string,
    private readonly liveFn: () => boolean,
  ) {}
  static fromVerified(v: VerifiedPrincipal): AgentPrincipal {
    if (
      typeof v.service_id !== "string" ||
      !HEX32.test(v.service_id) ||
      (v.role !== "operator" && v.role !== "client") ||
      !int(v.service_generation, 0) ||
      !int(v.order, 1) ||
      typeof v.session !== "string" ||
      typeof v.selector !== "string" ||
      typeof v.client_id !== "string" ||
      typeof v.incarnation !== "string" ||
      typeof v.live !== "function"
    )
      throw new AgentError("invalid_request", "A verified principal is malformed.")
    return new AgentPrincipal(
      v.service_id,
      v.service_generation,
      v.role,
      v.selector,
      v.client_id,
      v.session,
      v.order,
      v.incarnation,
      v.live,
    )
  }
  /** Asked again at every final boundary and before any stored receipt is honoured. */
  get live(): boolean {
    try {
      return this.liveFn() === true
    } catch {
      return false
    }
  }
}

/** The registry facts the catalog needs: passive, content-free, and honest about a hold. */
export interface RegistryPort {
  acceptedEpoch(): string | null
  facts(workspaceId: string, clientId?: string): { ok: true; fact: RegistryFact | null } | { ok: false; code: string }
  /** The same facts for many registrations from ONE validated read. */
  factsMany(
    ids: string[],
    clientId?: string,
  ): { ok: true; facts: Record<string, RegistryFact | null> } | { ok: false; code: string }
}
export interface RegistryFact {
  generation: number
  inactive: boolean
  granted: boolean
  /** The current grant's generation for the asking client (null without one). Used inside page identities, never shown. */
  grant_generation?: number | null
  /** The root's observed state; null when the caller has no grant there and so the root was never probed. */
  status: string | null
}
/** Whether a public grant selector is, right now, a current principal that may carry an agent endpoint (the service decides). */
export interface EndpointProbe {
  /** Issued: the grant is a current principal that may carry an agent (unexpired, unrevoked, with the scope). */
  current(grantId: string): boolean
  /**
   * Connected: the order of the newest live, current connection of that grant, or null when it has none. When this is provided,
   * presence and evidence are bound to the connection they were made on, so a reconnect (even of the same grant) brings no prior
   * readiness. When it is absent, connection state is not tracked and every endpoint counts as one constant connection.
   */
  connection?(grantId: string): number | null
}

export interface CatalogOptions {
  dir: string
  guard: WriteGuard
  registry: RegistryPort
  probe: EndpointProbe
  now?: () => number
  mono?: () => number
}

// ------------------------------------------------------------------ the strict commit-record reader (copied logic)

const exactly = (v: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(v).length === keys.length && keys.every((k) => k in v)

function parseMark(bytes: Buffer): Mark | "damaged" {
  try {
    const v: unknown = JSON.parse(bytes.toString("utf8"))
    if (
      isRecord(v) &&
      exactly(v, ["schema_version", "service_id", "revision", "digest"]) &&
      v["schema_version"] === 1 &&
      typeof v["service_id"] === "string" &&
      HEX32.test(v["service_id"]) &&
      int(v["revision"], 1) &&
      typeof v["digest"] === "string" &&
      HEX64.test(v["digest"])
    )
      return v as unknown as Mark
  } catch {
    /* damaged */
  }
  return "damaged"
}
function parsePending(bytes: Buffer): Pending | "damaged" {
  try {
    const v: unknown = JSON.parse(bytes.toString("utf8"))
    if (
      isRecord(v) &&
      exactly(v, ["schema_version", "service_id", "from_revision", "to_revision", "base_digest", "new_digest"]) &&
      v["schema_version"] === 1 &&
      typeof v["service_id"] === "string" &&
      HEX32.test(v["service_id"]) &&
      int(v["from_revision"], 0) &&
      int(v["to_revision"], 0) &&
      v["to_revision"] === (v["from_revision"] as number) + 1 &&
      (v["base_digest"] === null || (typeof v["base_digest"] === "string" && HEX64.test(v["base_digest"]))) &&
      (v["base_digest"] === null) === (v["from_revision"] === 0) &&
      typeof v["new_digest"] === "string" &&
      HEX64.test(v["new_digest"])
    )
      return v as unknown as Pending
  } catch {
    /* damaged */
  }
  return "damaged"
}

type Src = { state: "absent" } | { state: "present"; bytes: Buffer } | { state: "oversized" } | { state: "unreadable" }
function readSrc(dir: string, name: string): Src {
  try {
    const bytes = readControl(join(dir, name), CONTROL_LIMITS[name]!)
    return bytes === null ? { state: "absent" } : { state: "present", bytes }
  } catch (error) {
    if (error instanceof ServiceError && error.code === "malformed_state") return { state: "oversized" }
    return { state: "unreadable" }
  }
}
/**
 * The LIVE record read (the catalog, its mark and its intent, under readStore) only: a file that moved under the reader (replaced after
 * it was looked at, or gone between the look and the open) is "changed" (movement), never damage. Review, release and archive keep using
 * readSrc exactly as before.
 */
type Live = Src | { state: "changed" }
function readLive(dir: string, name: string): Live {
  try {
    const bytes = readControl(join(dir, name), CONTROL_LIMITS[name]!)
    return bytes === null ? { state: "absent" } : { state: "present", bytes }
  } catch (error) {
    if (error instanceof ServiceError && error.code === "unavailable") return { state: "changed" }
    const errno = (error as NodeJS.ErrnoException | undefined)?.code
    if (errno === "ENOENT" || errno === "ENOTDIR") return { state: "changed" }
    if (error instanceof ServiceError && error.code === "malformed_state") return { state: "oversized" }
    return { state: "unreadable" }
  }
}
const NL = String.fromCharCode(10)
const ARCHIVE_LIMIT = Math.ceil((AGENTS_LIMIT * 4) / 3) + 8192
function readSrcLimit(dir: string, name: string, limit = AGENTS_LIMIT): Src {
  try {
    const bytes = readControl(join(dir, name), limit)
    return bytes === null ? { state: "absent" } : { state: "present", bytes }
  } catch (error) {
    if (error instanceof ServiceError && error.code === "malformed_state") return { state: "oversized" }
    return { state: "unreadable" }
  }
}
const srcDigest = (s: Src): string => (s.state === "present" ? sha256(s.bytes) : s.state)

// ------------------------------------------------------------------ the catalog

interface Decision {
  id: string
  set: string
  purposes: Array<"initialize" | "reopen" | "recover">
  principal: { service_id: string; generation: number; incarnation: string; session: string; order: number }
  epoch: string
  expires: number
  used: boolean
}
interface Presence {
  binding_generation: number
  /** The connection the report arrived on: a reconnect makes this report no longer count. */
  order: number
  seq: number
  at: number
  /**
   * The registrations the endpoint says it is busy for, each bound to the membership generation current when it was said. Never one
   * registration's busy state shown in another, and never carried over a membership change.
   */
  busy: Array<{ workspace_id: string; membership_generation: number }>
  claims: string[]
  content: string
}
interface Evidence {
  binding_generation: number
  /** The connection order the endpoint had when this was observed (0 when connections are not tracked). */
  order: number
  /** The membership generation a registration-scoped observation was made under (null for a global one). */
  membership_generation: number | null
  source: "operator" | "service"
  scope: string
  at: number
  expires: number
}
interface Observed {
  binding_generation: number
  membership_generation: number
  at: number
  expires: number
}

export interface CatalogReview {
  state: "unused" | "coherent" | "untrusted" | "registry_held" | "blocked"
  reason: string | null
  purposes: string[]
  decision: string | null
  /** When nothing can be released: what the operator can do by hand, and what the service has not touched. */
  guidance: string[]
  catalog: {
    revision: number | null
    agents: number | null
    memberships: number | null
    digest: string
    epoch: string | null
  }
  epoch: string | null
  stored_epoch_matches: boolean | null
  set: string
  /** The archive space this review sees, and whether the exact old bytes are already kept (so a retry never archives twice). */
  archive: {
    used: number
    total: number
    full: boolean
    unaccounted: number
    already_kept: boolean | null
    /** "exact": an archive holds exactly this set; "continuation": it is the same interrupted recovery, no new original data. */
    kept_as: "exact" | "continuation" | null
    needs_slot: boolean | null
  }
  /** Each record a recovery would replace or retire, which is first kept byte for byte (bytes and digest only, never content). */
  preserves: Array<{ record: string; bytes: number; sha256: string }>
  /** What each offered purpose does to identities, endpoints, memberships and evidence, in plain words. */
  consequences: Record<string, string[]>
  /** The tail of the stored audit (what, and at which revision): reviewable history that a lost reply cannot erase. */
  history: Array<{ kind: string; revision: number }>
  /** The ids that would survive a reopen or recover (only when the old document is proven this service's own), bounded by 64. */
  agent_ids: string[]
  /** What would survive: ids only when the old document is proven to be this service's own. */
  ids: "retained" | "none" | "foreign_evidence_only" | "not_applicable"
}

const CONSEQUENCES: Record<string, string[]> = {
  initialize: ["Starts an empty catalog on the current registry epoch. Nothing existed, so nothing is kept."],
  reopen: [
    "Keeps every proven agent identity and tombstone of this service.",
    "Clears every endpoint binding, presence report, capability evidence and report sequence: nothing is ready until observed again.",
    "Keeps memberships only as inactive history: each needs a new grant after the registry and the endpoint are revalidated.",
    "Starts a new revision on the current registry epoch; operations reviewed earlier are refused.",
  ],
  recover: [
    "Keeps the exact old bytes as evidence first (an exclusive archive slot; the same bytes are never archived twice).",
    "Keeps identities only if the old document is proven to be this service's own; foreign or damaged data stays evidence only.",
    "Clears every endpoint, readiness and membership grant: nothing is restored automatically.",
    "Writes the mark before the catalog, so an interrupted recovery is simply reviewed again.",
  ],
}

/** What a recovery is going to write, recorded in the archive BEFORE any record is replaced (so a retry can prove it continues it). */
interface Plan {
  revision: number
  at: number
  /**
   * The digest of the sentinel mark that a recovery writes first. It is derived from the ORIGINAL records and this plan alone (never
   * from an epoch), so a retry after any restart still recognizes it as this recovery's own.
   */
  sentinel: string
}
interface Kept {
  slot: number
  catalog: Buffer | null
  mark: Buffer | null
  intent: Buffer | null
  plan: Plan | null
}

/** How many complete passes one read may take to find two consecutive identical ones. */
const OBSERVATION_PASSES = 6

export class AgentCatalog {
  private readonly file: string
  private readonly now: () => number
  private readonly mono: () => number
  private held: "unconfirmed" | "epoch" | "changed" | null = "unconfirmed"
  private epoch: string | null = null
  private lastSeen: string | null | undefined = undefined
  private readonly decisions = new Map<string, Decision>()
  private lastApplied: { operation_id: string; purpose: string; revision: number } | null = null
  // Memory only: a restart cannot refresh any of it.
  private readonly presence = new Map<string, Presence>()
  private readonly evidence = new Map<string, Evidence>()
  private readonly observed = new Map<string, Observed>()

  private constructor(
    private readonly options: CatalogOptions,
    private readonly serviceId: string,
  ) {
    this.file = join(options.dir, AGENTS_FILE)
    this.now = options.now ?? Date.now
    this.mono = options.mono ?? (() => Number(process.hrtime.bigint() / 1_000_000n))
  }

  /** Opening reads nothing from the catalog: no settle, no adoption. */
  static open(options: CatalogOptions): AgentCatalog {
    verifyPrivate(options.dir, [AGENTS_FILE, AGENTS_MARK_FILE, AGENTS_PENDING_FILE])
    const identity = readState(options.dir)
    if (identity === "missing" || identity === "malformed")
      throw new AgentError(
        "unavailable",
        "The service identity is missing or damaged, so no catalog can be bound to it.",
      )
    return new AgentCatalog(options, identity.service_id)
  }

  heldReason(): "unconfirmed" | "epoch" | "changed" | null {
    return this.held
  }

  /**
   * The catalog's live standing, judged now: released only if it is not held, the workspace registry is released and still the epoch
   * this catalog was released on, and the stored set is still what this owner last committed. Never from a remembered flag alone.
   */
  standing(): { state: "released" | "held"; hold: string | null } {
    try {
      this.read()
      return { state: "released", hold: null }
    } catch (error) {
      return { state: "held", hold: error instanceof AgentError ? (error.reason ?? error.code) : "unavailable" }
    }
  }

  // ------------------------------------------------------------------ storage

  private records(): CommitRecords {
    const read = <T>(name: string, parse: (b: Buffer) => T | "damaged"): T | null | "damaged" => {
      const s = readLive(this.options.dir, name)
      if (s.state === "absent") return null
      if (s.state === "changed")
        throw new AgentError("unavailable", "A catalog record changed while it was being read.", "changed")
      return s.state === "present" ? parse(s.bytes) : "damaged"
    }
    return { mark: read(AGENTS_MARK_FILE, parseMark), pending: read(AGENTS_PENDING_FILE, parsePending) }
  }

  private readCatalog(): { doc: Doc | null; bytes: Buffer | null; facts: RegistryFacts | null } {
    const s = readLive(this.options.dir, AGENTS_FILE)
    if (s.state === "absent") return { doc: null, bytes: null, facts: null }
    if (s.state === "changed")
      throw new AgentError("unavailable", "The catalog changed while it was being read.", "changed")
    if (s.state !== "present")
      throw new AgentError(
        "store_untrusted",
        "The catalog file is oversize, linked or unreadable. It was not read or changed.",
        "damaged",
      )
    let parsed: unknown
    try {
      parsed = JSON.parse(s.bytes.toString("utf8"))
    } catch {
      throw new AgentError(
        "store_untrusted",
        "The catalog file is damaged. It was preserved and not changed.",
        "damaged",
      )
    }
    if (!validDoc(parsed) || parsed.service_id !== this.serviceId)
      throw new AgentError(
        "store_untrusted",
        "The catalog file is not a catalog of this service. It was preserved and not changed.",
        "identity",
      )
    return { doc: parsed, bytes: s.bytes, facts: { revision: parsed.revision, digest: sha256(s.bytes) } }
  }

  /** The held, epoch and registry gates, in front of every read and write. A held catalog is unavailable, never empty. */
  private gate(): string {
    if (this.held !== null)
      throw new AgentError("held", "The agent catalog is held until an operator reviews and releases it.", this.held)
    const epoch = this.options.registry.acceptedEpoch()
    if (epoch === null)
      throw new AgentError(
        "unavailable",
        "The workspace registry is held, so the agent catalog is unavailable.",
        "registry_held",
      )
    if (epoch !== this.epoch) {
      this.held = "epoch"
      throw new AgentError(
        "held",
        "The workspace registry started a new epoch. The agent catalog is held until it is reviewed again.",
        "epoch",
      )
    }
    return epoch
  }

  private readStore(): { doc: Doc; bytes: Buffer; judgement: Judgement } {
    // Same rule as the workspace registry's reader: a pass over catalog, mark and intent is an OBSERVATION only when the next complete
    // pass is identical to it. Stable damage keeps its verdict and reason; a store that never holds still is a transient answer.
    let previous: { digest: string | null; key: string } | null = null
    for (let pass = 0; pass < OBSERVATION_PASSES; pass++) {
      let catalog: ReturnType<AgentCatalog["readCatalog"]>
      let records: CommitRecords
      try {
        catalog = this.readCatalog()
        records = this.records()
      } catch (error) {
        // Movement under the reader is not an observation and is never damage; anything else (stable damage, identity) is a verdict.
        if (error instanceof AgentError && error.reason === "changed") {
          previous = null
          continue
        }
        throw error
      }
      const seen = { digest: catalog.facts?.digest ?? null, key: JSON.stringify(records) }
      if (previous !== null && seen.digest === previous.digest && seen.key === previous.key) {
        const judgement = judgeStore(this.serviceId, catalog.facts, records)
        if (judgement.state === "untrusted")
          throw new AgentError(
            "store_untrusted",
            "The stored catalog cannot be shown to be what was last committed. It was preserved and not changed.",
            judgement.reason,
          )
        if (!catalog.doc || !catalog.bytes) throw new AgentError("store_untrusted", "The catalog is missing.", "absent")
        return { doc: catalog.doc, bytes: catalog.bytes, judgement }
      }
      previous = seen
    }
    throw new AgentError("unavailable", "The catalog kept changing while it was being read. Try again.")
  }

  private read(): { doc: Doc; bytes: Buffer; judgement: Judgement } {
    const epoch = this.gate()
    const out = this.readStore()
    const seen = sha256(out.bytes)
    if (this.lastSeen !== undefined && this.lastSeen !== seen) {
      this.held = "changed"
      throw new AgentError(
        "held",
        "The stored catalog changed in a way this owner did not make. Nothing was read or changed.",
        "changed",
      )
    }
    this.lastSeen = seen
    if (out.doc.epoch !== epoch) {
      this.held = "epoch"
      throw new AgentError(
        "held",
        "The stored catalog belongs to another epoch. It is held until it is reviewed.",
        "epoch",
      )
    }
    return out
  }

  private confirmOwner(generation: number): void {
    let owned = false
    try {
      owned = this.options.guard.owns()
    } catch {
      owned = false
    }
    if (!owned) throw new AgentError("displaced", "This service no longer holds the catalog. Nothing was changed.")
    let identity: ReturnType<typeof readState> | "unreadable"
    try {
      identity = readState(this.options.dir)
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
      throw new AgentError(
        "displaced",
        "The service identity is no longer the one this change was made under. Nothing was changed.",
      )
  }

  /** Under the writer's fence only, and only inside a released owner's own write: finish what is unequivocally finished. */
  private settle(generation: number): void {
    const j = this.read().judgement
    const removePending = () => rmSync(join(this.options.dir, AGENTS_PENDING_FILE), { force: true })
    if (j.state === "landed") {
      const again = this.read()
      if (again.judgement.state !== "landed" || again.judgement.pending.new_digest !== j.pending.new_digest)
        throw new AgentError("unavailable", "The catalog changed while it was being settled. Try again.")
      this.confirmOwner(generation)
      writePrivateFile(
        join(this.options.dir, AGENTS_MARK_FILE),
        markText(this.serviceId, sha256(again.bytes), again.doc.revision),
      )
      this.confirmOwner(generation)
      removePending()
    } else if (j.state === "unlanded" || ("discard_pending" in j && j.discard_pending)) {
      const again = this.read()
      if (again.judgement.state !== j.state)
        throw new AgentError("unavailable", "The catalog changed while it was being settled. Try again.")
      this.confirmOwner(generation)
      removePending()
    }
  }

  private fit(doc: Doc, grows: boolean): void {
    const size = () => Buffer.byteLength(JSON.stringify(doc)) + 1
    if (grows && size() > GROWTH_LIMIT)
      throw new AgentError(
        "limit",
        "The catalog is full. Nothing was added; withdrawing, revoking and retiring still work.",
      )
    while (size() > AGENTS_LIMIT && doc.receipts.length > 1)
      doc.receipts.splice(0, Math.max(1, Math.floor(doc.receipts.length / 10)))
    if (size() > AGENTS_LIMIT)
      throw new AgentError("limit", "The catalog would exceed its size limit. Nothing was changed.")
  }

  /** The normal commit: intent, catalog, mark, intent removed. From the first byte on, a failure is "uncertain". */
  private write(doc: Doc, base: Buffer | null, generation: number): void {
    const payload = JSON.stringify(doc) + "\n"
    if (Buffer.byteLength(payload) > AGENTS_LIMIT)
      throw new AgentError("limit", "The catalog would exceed its size limit. Nothing was changed.")
    if (!validDoc(JSON.parse(payload)))
      throw new AgentError("unavailable", "The new catalog could not be validated. Nothing was changed.")
    const now = this.readCatalog()
    if ((now.bytes === null) !== (base === null) || (base !== null && !now.bytes!.equals(base)))
      throw new AgentError(
        "store_untrusted",
        "The stored catalog changed while this change was being made. Nothing was changed.",
        "conflict",
      )
    this.confirmOwner(generation)
    try {
      writePrivateFile(
        join(this.options.dir, AGENTS_PENDING_FILE),
        registryPending(this.serviceId, doc.revision - 1, base, doc.revision, payload),
      )
    } catch {
      throw new AgentError("unavailable", "The commit could not be recorded. Nothing was changed.")
    }
    this.confirmOwner(generation)
    try {
      this.lastSeen = sha256(payload)
      writePrivateFile(this.file, payload)
      if (this.readCatalog().doc?.revision !== doc.revision) throw new Error("mismatch")
      this.confirmOwner(generation)
      writePrivateFile(
        join(this.options.dir, AGENTS_MARK_FILE),
        markText(this.serviceId, sha256(payload), doc.revision),
      )
    } catch {
      throw new AgentError(
        "uncertain",
        "The write may or may not have taken effect. Read the catalog to learn the outcome; repeating the same operation_id is safe.",
      )
    }
    try {
      this.confirmOwner(generation)
      rmSync(join(this.options.dir, AGENTS_PENDING_FILE), { force: true })
    } catch {
      /* the intent is finished; the next writer removes it from the records */
    }
  }

  private failure(error: unknown): Failure {
    if (error instanceof AgentError)
      return { ok: false, code: error.code, message: error.message, ...(error.reason ? { reason: error.reason } : {}) }
    return { ok: false, code: "unavailable", message: "The catalog operation could not be completed." }
  }

  private empty(epoch: string, revision: number): Doc {
    return {
      schema_version: 1,
      service_id: this.serviceId,
      epoch,
      revision,
      agents: {},
      bindings: {},
      memberships: {},
      tombstones: [],
      receipts: [],
      audit: [],
    }
  }

  // ------------------------------------------------------------------ release (review and apply)

  /**
   * What the stored set is, judged passively, with every source accounted for. A record that is oversized, linked or unreadable, or
   * an archive file that is not exactly one of ours, BLOCKS every release: nothing is read past its limit, nothing is replaced as if
   * it were empty, nothing is discarded. The same function is used at the review and again at the commit.
   */
  private inspect(principal: AgentPrincipal, epoch: string | null) {
    const dir = this.options.dir
    const agents = readSrc(dir, AGENTS_FILE)
    const mark = readSrc(dir, AGENTS_MARK_FILE)
    const pending = readSrc(dir, AGENTS_PENDING_FILE)
    const archive = this.archiveState()
    const set = this.setDigest(principal, epoch, agents, mark, pending, archive.digest)
    const bad = (
      [
        ["catalog", agents],
        ["mark", mark],
        ["intent", pending],
      ] as Array<[string, Src]>
    )
      .filter(([, src]) => src.state === "oversized" || src.state === "unreadable")
      .map(([name]) => name)
    let doc: Doc | null = null
    let state: CatalogReview["state"] = "untrusted"
    let reason: string | null = null
    let purposes: Array<"initialize" | "reopen" | "recover"> = []
    let guidance: string[] = []
    if (epoch === null) {
      state = "registry_held"
      reason = "registry_held"
      guidance = [
        "The workspace registry is held. Release it first (opencomms service registry recover); nothing here was changed.",
      ]
    } else if (bad.length > 0) {
      state = "blocked"
      reason = "unreadable_source"
      guidance = [
        `The ${bad.join(", ")} record is larger than any valid one, linked, or not an ordinary readable file. Nothing was read, copied, replaced or deleted.`,
        "Keep the evidence: with the service stopped, copy the file aside by hand, then repair or remove the original; review again.",
      ]
    } else if (archive.unaccounted > 0) {
      state = "blocked"
      reason = "unaccounted_evidence"
      guidance = [
        "The service folder holds an agents-evidence file that is not exactly one this service made (its name, size or content is not recognised). Nothing was changed.",
        "Inspect it and keep it elsewhere, then remove it by hand; the service never deletes evidence. Review again.",
      ]
    } else if (agents.state === "absent" && mark.state === "absent" && pending.state === "absent") {
      state = "unused"
      purposes = ["initialize"]
    } else {
      let judgement: Judgement
      try {
        const parsed = agents.state === "present" ? this.parseDoc(agents.bytes) : null
        doc = parsed
        const facts =
          parsed && agents.state === "present" ? { revision: parsed.revision, digest: sha256(agents.bytes) } : null
        const records: CommitRecords = {
          mark: mark.state === "present" ? parseMark(mark.bytes) : null,
          pending: pending.state === "present" ? parsePending(pending.bytes) : null,
        }
        judgement =
          agents.state === "present" && !parsed
            ? { state: "untrusted", reason: "damaged" }
            : judgeStore(this.serviceId, facts, records)
      } catch {
        judgement = { state: "untrusted", reason: "damaged" }
      }
      if (judgement.state === "unused") {
        state = "unused"
        purposes = ["initialize"]
      } else if (judgement.state === "untrusted") {
        state = "untrusted"
        reason = judgement.reason
        const kept = this.findKept(archive, agents, mark, pending) !== null
        if (!kept && archive.used >= AGENTS_EVIDENCE_SLOTS) {
          state = "blocked"
          reason = "archive_full"
          guidance = [
            "All four archive slots hold other evidence, so the exact old records cannot be kept before they are replaced. Nothing was changed.",
            "Copy agents-evidence.1.json to .4.json elsewhere, then remove at least one by hand (the service never deletes evidence); review again.",
          ]
        } else purposes = ["recover"]
      } else {
        state = "coherent"
        purposes = ["reopen"]
      }
    }
    return { epoch, agents, mark, pending, archive, set, doc, state, reason, purposes, guidance }
  }

  /** Passive: nothing is settled, adopted, written or held. */
  review(principal: AgentPrincipal): CatalogReview | Failure {
    try {
      this.operatorOnly(principal)
      const epoch = this.options.registry.acceptedEpoch()
      const view = this.inspect(principal, epoch)
      const { agents, mark, pending, archive, set, doc, state, reason, purposes, guidance } = view
      const catalogDigest = sha256(JSON.stringify([srcDigest(agents), srcDigest(mark), srcDigest(pending)]))
      let decision: string | null = null
      if (purposes.length > 0 && epoch !== null) {
        decision = randomBytes(16).toString("hex")
        this.pruneDecisions()
        this.decisions.set(decision, {
          id: decision,
          set,
          purposes,
          principal: {
            service_id: principal.service_id,
            generation: principal.service_generation,
            incarnation: principal.incarnation,
            session: principal.session,
            order: principal.order,
          },
          epoch,
          expires: this.mono() + DECISION_TTL_MS,
          used: false,
        })
      }
      const present = (name: string, src: Src) =>
        src.state === "present" ? [{ record: name, bytes: src.bytes.length, sha256: sha256(src.bytes) }] : []
      return {
        state,
        reason,
        purposes,
        decision,
        guidance,
        catalog: {
          revision: doc?.revision ?? null,
          agents: doc ? Object.keys(doc.agents).length : null,
          memberships: doc ? Object.keys(doc.memberships).length : null,
          digest: catalogDigest,
          epoch: doc?.epoch ?? null,
        },
        epoch,
        stored_epoch_matches: doc && epoch ? doc.epoch === epoch : null,
        set,
        archive: {
          used: archive.used,
          total: AGENTS_EVIDENCE_SLOTS,
          full: archive.used >= AGENTS_EVIDENCE_SLOTS,
          unaccounted: archive.unaccounted,
          already_kept: purposes.includes("recover") ? this.findKept(archive, agents, mark, pending) !== null : null,
          kept_as: purposes.includes("recover") ? (this.findKept(archive, agents, mark, pending)?.how ?? null) : null,
          needs_slot: purposes.includes("recover") ? this.findKept(archive, agents, mark, pending) === null : null,
        },
        // Every record that a recovery replaces or retires is first kept, byte for byte, in ONE archive slot.
        preserves: purposes.includes("recover")
          ? [...present("catalog", agents), ...present("mark", mark), ...present("intent", pending)]
          : [],
        history: (doc?.audit ?? []).slice(-8).map((e) => ({ kind: e.kind, revision: e.revision })),
        agent_ids: purposes.some((p) => p !== "initialize") && doc ? Object.keys(doc.agents).sort() : [],
        consequences: Object.fromEntries(purposes.map((p) => [p, CONSEQUENCES[p] ?? []])),
        ids:
          agents.state !== "present"
            ? "not_applicable"
            : doc
              ? "retained"
              : this.foreign(agents.bytes)
                ? "foreign_evidence_only"
                : "none",
      }
    } catch (error) {
      return this.failure(error)
    }
  }

  /** The exact bytes of the three records (and the recovery's plan), in one deterministic envelope. */
  private envelope(agents: Src, mark: Src, pending: Src, plan: Plan | null): Buffer {
    const b64 = (src: Src) => (src.state === "present" ? src.bytes.toString("base64") : null)
    return Buffer.from(
      JSON.stringify({
        schema_version: 1,
        kind: "agents-evidence",
        service_id: this.serviceId,
        catalog: b64(agents),
        mark: b64(mark),
        intent: b64(pending),
        plan,
      }) + "\n",
    )
  }

  private foreign(bytes: Buffer): boolean {
    try {
      const v: unknown = JSON.parse(bytes.toString("utf8"))
      return isRecord(v) && typeof v["service_id"] === "string" && v["service_id"] !== this.serviceId
    } catch {
      return false
    }
  }

  /** The reviewed set binds the owner, the epoch, every source record AND the archive slots as they are now. */
  private setDigest(
    principal: AgentPrincipal,
    epoch: string | null,
    agents: Src,
    mark: Src,
    pending: Src,
    archive: string,
  ): string {
    return sha256(
      JSON.stringify([
        this.serviceId,
        epoch,
        principal.service_generation,
        principal.incarnation,
        srcDigest(agents),
        srcDigest(mark),
        srcDigest(pending),
        archive,
      ]),
    )
  }

  /**
   * The archive slots as they are. Only an exact, readable archive of this service counts as a kept copy; any other name under the
   * archive prefix, an oversize or unreadable slot, or content that is not one of our envelopes is UNACCOUNTED and blocks a release.
   */
  private archiveState(): {
    used: number
    kept: Kept[]
    unaccounted: number
    slots: Set<number>
    digest: string
  } {
    const dir = this.options.dir
    const prefix = foldName(AGENTS_EVIDENCE_PREFIX)
    const kept: Kept[] = []
    const slots = new Set<number>()
    const rows: string[] = []
    let unaccounted = 0
    for (const name of readdirSync(dir)) {
      const folded = foldName(name)
      if (!folded.startsWith(prefix)) continue
      const m = /^([1-9])\.json$/.exec(folded.slice(prefix.length))
      const slot = m ? Number(m[1]) : 0
      const s = m && slot <= AGENTS_EVIDENCE_SLOTS ? readSrcLimit(dir, name, ARCHIVE_LIMIT) : null
      const digest = s ? (s.state === "present" ? sha256(s.bytes) : s.state) : "unrecognised"
      rows.push(`${folded}:${digest}`)
      const parsed = s && s.state === "present" ? this.parseEnvelope(s.bytes) : null
      if (parsed) {
        kept.push({ slot, ...parsed })
        slots.add(slot)
      } else unaccounted++
    }
    return {
      used: slots.size + unaccounted,
      kept,
      unaccounted,
      slots,
      digest: sha256(JSON.stringify(rows.sort())),
    }
  }

  private parseEnvelope(bytes: Buffer): Omit<Kept, "slot"> | null {
    try {
      const v: unknown = JSON.parse(bytes.toString("utf8"))
      const b64 = (x: unknown): Buffer | null | undefined =>
        x === null
          ? null
          : typeof x === "string" && /^[A-Za-z0-9+/]*={0,2}$/.test(x)
            ? Buffer.from(x, "base64")
            : undefined
      if (
        !isRecord(v) ||
        !exactly(v, ["schema_version", "kind", "service_id", "catalog", "mark", "intent", "plan"]) ||
        v["schema_version"] !== 1 ||
        v["kind"] !== "agents-evidence" ||
        v["service_id"] !== this.serviceId
      )
        return null
      const catalog = b64(v["catalog"])
      const mark = b64(v["mark"])
      const intent = b64(v["intent"])
      if (catalog === undefined || mark === undefined || intent === undefined) return null
      const p = v["plan"]
      let plan: Plan | null = null
      if (p !== null) {
        if (
          !isRecord(p) ||
          !exactly(p, ["revision", "at", "sentinel"]) ||
          !int(p["revision"], 1) ||
          !int(p["at"], 0) ||
          typeof p["sentinel"] !== "string" ||
          !HEX64.test(p["sentinel"])
        )
          return null
        plan = p as unknown as Plan
      }
      return { catalog, mark, intent, plan }
    } catch {
      return null
    }
  }

  /**
   * Whether these exact originals are already kept, and why that is enough. Either an archive holds EXACTLY this set (the same
   * catalog, mark and intent, byte for byte), or the set is a proven continuation of the same interrupted recovery, at ANY epoch: the
   * archive holds this recovery's plan, and every record is either an archived original or exactly what that plan writes (the
   * sentinel mark, the plan's catalog as rebuilt from the archived original for whichever epoch it claims, the final mark of that
   * catalog; the intent may be gone because the plan removes it). A set that shares only the catalog, or carries any other mark or
   * intent, is NEW original data and is never covered: it needs a slot of its own.
   */
  private findKept(
    archive: { kept: Kept[] },
    agents: Src,
    mark: Src,
    pending: Src,
  ): { how: "exact" | "continuation"; kept: Kept } | null {
    const bytes = (src: Src) => (src.state === "present" ? src.bytes : null)
    const same = (a: Buffer | null, b: Buffer | null) => (a === null || b === null ? a === b : a.equals(b))
    const [c, m, i] = [bytes(agents), bytes(mark), bytes(pending)]
    for (const kept of archive.kept)
      if (same(c, kept.catalog) && same(m, kept.mark) && same(i, kept.intent)) return { how: "exact", kept }
    for (const kept of archive.kept) {
      const plan = kept.plan
      if (!plan) continue
      let catalogOk = same(c, kept.catalog)
      let derivedDigest: string | null = null
      if (!catalogOk && c !== null) {
        const mine = this.parseDoc(c)
        if (mine && mine.revision === plan.revision) {
          const rebuilt = Buffer.from(JSON.stringify(this.planned(kept, mine.epoch, plan)) + NL)
          if (rebuilt.equals(c)) {
            catalogOk = true
            derivedDigest = sha256(c)
          }
        }
      }
      const markOk =
        same(m, kept.mark) ||
        (m !== null && m.equals(Buffer.from(markText(this.serviceId, plan.sentinel, plan.revision)))) ||
        (m !== null &&
          derivedDigest !== null &&
          m.equals(Buffer.from(markText(this.serviceId, derivedDigest, plan.revision))))
      const intentOk = i === null || same(i, kept.intent)
      if (catalogOk && markOk && intentOk) return { how: "continuation", kept }
    }
    return null
  }

  /** The catalog a recovery writes for `epoch`: rebuilt from the ARCHIVED original, so every retry makes identical bytes. */
  private planned(kept: { catalog: Buffer | null }, epoch: string, plan: { revision: number; at: number }): Doc {
    const retained = kept.catalog ? this.parseDoc(kept.catalog) : null
    if (retained) return this.nextEpochDoc(retained, epoch, plan.revision, plan.at, "release.recover")
    const fresh = this.empty(epoch, plan.revision)
    fresh.audit.push({
      at: plan.at,
      actor: OPERATOR_ID,
      operation_id: "release",
      kind: "release.recover",
      revision: plan.revision,
    })
    return fresh
  }

  private parseDoc(bytes: Buffer): Doc | null {
    try {
      const v: unknown = JSON.parse(bytes.toString("utf8"))
      return validDoc(v) && v.service_id === this.serviceId ? v : null
    } catch {
      return null
    }
  }

  private pruneDecisions(): void {
    const t = this.mono()
    for (const [id, d] of this.decisions) if (d.used || d.expires <= t) this.decisions.delete(id)
    while (this.decisions.size >= 8) this.decisions.delete(this.decisions.keys().next().value as string)
  }

  /**
   * Applies a reviewed decision once. Under the writer's fence, the exact set is re-read and its digest must still be the reviewed
   * one immediately before the first effect.
   */
  apply(
    principal: AgentPrincipal,
    input: { decision: string; purpose: string; operation_id: string },
  ): Outcome<{ revision: number; purpose: string; agents: number; epoch: string }> {
    try {
      this.operatorOnly(principal)
      if (!isRecord(input) || !only(input, ["decision", "purpose", "operation_id"]))
        throw new AgentError(
          "invalid_request",
          "A decision, a purpose and an operation_id are required, and nothing else.",
        )
      if (typeof input.operation_id !== "string" || !OPERATION.test(input.operation_id))
        throw new AgentError("invalid_request", "A valid operation_id is required.")
      const again = this.lastApplied
      if (again && again.operation_id === input.operation_id) {
        if (again.purpose !== input.purpose)
          throw new AgentError("conflict", "This operation id was already used for a different request.")
        if (this.held !== null || this.epoch !== this.options.registry.acceptedEpoch())
          throw new AgentError("held", "That release no longer stands. Review the catalog again.", "stale_release")
        const doc = this.read().doc
        if (doc.revision !== again.revision)
          throw new AgentError("held", "That release no longer stands. Review the catalog again.", "stale_release")
        return {
          ok: true,
          receipt: { operation_id: input.operation_id, revision: doc.revision, outcome: "replayed", kind: "release" },
          data: {
            revision: doc.revision,
            purpose: again.purpose,
            agents: Object.keys(doc.agents).length,
            epoch: doc.epoch,
          },
        }
      }
      const decision = typeof input.decision === "string" ? this.decisions.get(input.decision) : undefined
      const purpose = input.purpose as "initialize" | "reopen" | "recover"
      return this.options.guard.fenced(() => {
        // Everything that makes the decision good is judged INSIDE the fence, immediately before the first effect: the principal
        // (live, current, this connection), the owner and generation, the expiry, the registry epoch and the exact reviewed set.
        this.principalOk(principal, "operator")
        if (
          !decision ||
          decision.used ||
          decision.expires <= this.mono() ||
          decision.principal.service_id !== principal.service_id ||
          decision.principal.generation !== principal.service_generation ||
          decision.principal.incarnation !== principal.incarnation ||
          decision.principal.session !== principal.session ||
          decision.principal.order !== principal.order
        )
          throw new AgentError(
            "unauthorized",
            "That decision is not valid for this connection, or it has expired or was used. Review again.",
            "decision",
          )
        if (!(decision.purposes as string[]).includes(input.purpose))
          throw new AgentError("invalid_request", "That purpose is not one this review offers.")
        decision.used = true // single use, even when what follows is refused
        const epoch = this.options.registry.acceptedEpoch()
        if (epoch === null || epoch !== decision.epoch)
          throw new AgentError("unavailable", "The workspace registry changed since the review. Review again.", "epoch")
        const view = this.inspect(principal, epoch)
        if (view.set !== decision.set)
          throw new AgentError(
            "conflict",
            "The stored catalog is not the set that was reviewed. Nothing was changed. Review again.",
            "set",
          )
        // Verified again at the commit: a record that became oversized or unreadable, or unaccounted evidence, is refused.
        if (!(view.purposes as string[]).includes(purpose))
          throw new AgentError(
            "store_untrusted",
            "That release is no longer possible. Nothing was changed. Review again.",
            view.reason ?? "blocked",
          )
        const { agents, mark, pending } = view
        // From here on the catalog is HELD until the release has fully succeeded: a refused, failed or lost release never leaves it
        // released (not even one that was released before), and the exact set stays reviewable.
        this.held = this.held ?? "unconfirmed"
        this.epoch = null
        const doc = this.release(purpose, epoch, principal.service_generation, agents, pending, mark)
        this.epoch = epoch
        this.held = null
        this.presence.clear()
        this.evidence.clear()
        this.observed.clear()
        this.lastApplied = { operation_id: input.operation_id, purpose, revision: doc.revision }
        return {
          ok: true as const,
          receipt: {
            operation_id: input.operation_id,
            revision: doc.revision,
            outcome: "applied" as const,
            kind: "release",
          },
          data: { revision: doc.revision, purpose, agents: Object.keys(doc.agents).length, epoch },
        }
      })
    } catch (error) {
      return this.failure(error)
    }
  }

  /** The effects of a release. Every step is safe to repeat: a crash leaves the old store, or a store that is reviewed again. */
  private release(
    purpose: "initialize" | "reopen" | "recover",
    epoch: string,
    generation: number,
    agents: Src,
    pending: Src,
    mark: Src,
  ): Doc {
    const at = this.now()
    const dir = this.options.dir
    const audit = (doc: Doc, kind: string): void => {
      doc.audit.push({ at, actor: OPERATOR_ID, operation_id: "release", kind, revision: doc.revision })
      if (doc.audit.length > MAX_AUDIT) doc.audit.splice(0, doc.audit.length - MAX_AUDIT)
    }
    if (purpose === "initialize") {
      if (pending.state === "present") {
        // A first commit that never landed: its intent is kept before it is removed.
        this.archive(agents, mark, pending, null)
        this.confirmOwner(generation)
        rmSync(join(dir, AGENTS_PENDING_FILE), { force: true })
      }
      const doc = this.empty(epoch, 1)
      audit(doc, "release.initialize")
      this.lastSeen = undefined
      this.write(doc, null, generation)
      this.lastSeen = sha256(JSON.stringify(doc) + "\n")
      return doc
    }
    if (purpose === "reopen") {
      this.lastSeen = undefined
      // Judged and settled exactly as a released owner would, but only here, under the fence, after the reviewed set matched.
      // The ungated readers are used: the catalog stays held for the whole release.
      const probe = this.readStore()
      this.settleStore(probe, generation)
      const settled = this.readStore()
      const doc = this.nextEpochDoc(settled.doc, epoch, settled.doc.revision + 1, at, "release.reopen")
      this.write(doc, settled.bytes, generation)
      this.lastSeen = sha256(JSON.stringify(doc) + "\n")
      return doc
    }
    // recover: keep the exact originals (and this recovery's plan) first, then replace the whole set. A retry of the SAME recovery
    // (at any epoch) finds its own plan in the archive, builds its records from the ARCHIVED original, and writes the same sentinel,
    // so repeated interruption and restarts never use another slot and never lose or double a record.
    const state = this.archiveState()
    const found = this.findKept(state, agents, mark, pending)
    const original = found
      ? { catalog: found.kept.catalog, mark: found.kept.mark, intent: found.kept.intent }
      : {
          catalog: agents.state === "present" ? agents.bytes : null,
          mark: mark.state === "present" ? mark.bytes : null,
          intent: pending.state === "present" ? pending.bytes : null,
        }
    let plan = found?.kept.plan ?? null
    if (!plan) {
      const retained = original.catalog ? this.parseDoc(original.catalog) : null
      const seenMark = original.mark ? parseMark(original.mark) : "damaged"
      const seenPending = original.intent ? parsePending(original.intent) : "damaged"
      const revision =
        Math.max(
          retained?.revision ?? 0,
          seenMark !== "damaged" ? seenMark.revision : 0,
          seenPending !== "damaged" ? seenPending.to_revision : 0,
        ) + 1
      const digest = (b: Buffer | null) => (b === null ? "none" : sha256(b))
      plan = {
        revision,
        at,
        sentinel: sha256(
          [
            "agents-recovery",
            this.serviceId,
            digest(original.catalog),
            digest(original.mark),
            digest(original.intent),
            revision,
            at,
          ].join("|"),
        ),
      }
    }
    const doc = this.planned(original, epoch, plan)
    const payload = JSON.stringify(doc) + NL
    if (Buffer.byteLength(payload) > AGENTS_LIMIT || !validDoc(JSON.parse(payload)))
      throw new AgentError("limit", "The recovered catalog would not be valid. Nothing was changed.")
    if (agents.state === "present" || mark.state === "present" || pending.state === "present")
      this.archive(agents, mark, pending, plan)
    this.confirmOwner(generation)
    rmSync(join(dir, AGENTS_PENDING_FILE), { force: true })
    this.confirmOwner(generation)
    // Sentinel mark first (until the catalog lands the set reads as untrusted and is reviewed again), then the catalog, then the
    // final mark that makes the set current. Every intermediate set is recognizable as this recovery's own from the archive alone.
    try {
      writePrivateFile(join(dir, AGENTS_MARK_FILE), markText(this.serviceId, plan.sentinel, plan.revision))
      this.confirmOwner(generation)
      this.lastSeen = sha256(payload)
      writePrivateFile(this.file, payload)
      this.confirmOwner(generation)
      writePrivateFile(join(dir, AGENTS_MARK_FILE), markText(this.serviceId, sha256(payload), doc.revision))
    } catch {
      throw new AgentError("uncertain", "The recovery may or may not have taken effect. Review the catalog again.")
    }
    return doc
  }

  private settleStore(seen: { doc: Doc; bytes: Buffer; judgement: Judgement }, generation: number): void {
    const j = seen.judgement
    const dir = this.options.dir
    this.confirmOwner(generation)
    if (j.state === "landed")
      writePrivateFile(join(dir, AGENTS_MARK_FILE), markText(this.serviceId, sha256(seen.bytes), seen.doc.revision))
    if (j.state === "landed" || j.state === "unlanded" || ("discard_pending" in j && j.discard_pending)) {
      this.confirmOwner(generation)
      rmSync(join(dir, AGENTS_PENDING_FILE), { force: true })
    }
  }

  /** Identities and tombstones are kept; every endpoint, readiness and grant is not. */
  private nextEpochDoc(old: Doc, epoch: string, revision: number, at: number, kind: string): Doc {
    const doc: Doc = {
      schema_version: 1,
      service_id: this.serviceId,
      epoch,
      revision,
      agents: {},
      bindings: {},
      memberships: {},
      tombstones: old.tombstones.slice(-MAX_TOMBSTONES),
      receipts: [],
      audit: old.audit.slice(-(MAX_AUDIT - 1)),
    }
    for (const [id, a] of Object.entries(old.agents)) doc.agents[id] = { ...a, generation: a.generation + 1 }
    for (const [key, m] of Object.entries(old.memberships)) doc.memberships[key] = { ...m, inactive: true }
    doc.audit.push({ at, actor: OPERATOR_ID, operation_id: "release", kind, revision })
    return doc
  }

  /**
   * Keeps the exact originals (and the plan that will replace them) in a free, exclusive slot; never overwritten, never deleted. A set
   * that is already kept (exactly, or as a proven continuation of the same recovery) is not archived again.
   */
  private archive(agents: Src, mark: Src, pending: Src, plan: Plan | null): void {
    const dir = this.options.dir
    const state = this.archiveState()
    if (state.unaccounted > 0)
      throw new AgentError(
        "evidence_full",
        "The service folder holds unaccounted archive files. Nothing was changed.",
        "unaccounted_evidence",
      )
    if (this.findKept(state, agents, mark, pending) !== null) return
    const bytes = this.envelope(agents, mark, pending, plan)
    for (let slot = 1; slot <= AGENTS_EVIDENCE_SLOTS; slot++) {
      if (state.slots.has(slot)) continue
      if (createPrivateFile(join(dir, `${AGENTS_EVIDENCE_PREFIX}${slot}.json`), bytes)) {
        // The copy must read back exactly before anything it protects is touched.
        const back = readSrcLimit(dir, `${AGENTS_EVIDENCE_PREFIX}${slot}.json`, ARCHIVE_LIMIT)
        if (back.state !== "present" || !back.bytes.equals(bytes))
          throw new AgentError("uncertain", "The archive copy could not be verified. Nothing was replaced.")
        return
      }
    }
    throw new AgentError(
      "evidence_full",
      "All four archive slots hold other evidence. Copy them elsewhere and remove one by hand; nothing was changed.",
      "archive_full",
    )
  }

  // ------------------------------------------------------------------ mutations

  /**
   * Every read, decision, replay and effect starts here: the principal must be a verified one of this service, in the right role, LIVE
   * right now, from the service's CURRENT generation, and this owner must still hold the election.
   */
  private principalOk(p: unknown, role: "operator" | "client" | "any"): asserts p is AgentPrincipal {
    if (!(p instanceof AgentPrincipal) || p.service_id !== this.serviceId)
      throw new AgentError("unauthorized", "An authenticated connection is required.")
    if (role !== "any" && p.role !== role)
      throw new AgentError(
        "unauthorized",
        role === "operator" ? "Only the operator can do this." : "Only an endpoint can do this.",
      )
    if (!p.live) throw new AgentError("unauthorized", "This principal is no longer current. Nothing was changed.")
    this.generationOk(p.service_generation)
  }

  /** The service identity and generation are exactly those the caller was admitted under, and the election is still held. */
  private generationOk(generation: number): void {
    let owned = false
    try {
      owned = this.options.guard.owns()
    } catch {
      owned = false
    }
    if (!owned) throw new AgentError("displaced", "This service no longer holds the catalog. Nothing was changed.")
    let identity: ReturnType<typeof readState> | "unreadable"
    try {
      identity = readState(this.options.dir)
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
      throw new AgentError("unauthorized", "This connection is from an earlier service generation. Connect again.")
  }

  private operatorOnly(p: unknown): asserts p is AgentPrincipal {
    this.principalOk(p, "operator")
  }

  private live(p: AgentPrincipal, final?: () => void): void {
    if (!p.live) throw new AgentError("unauthorized", "This principal is no longer current. Nothing was changed.")
    final?.()
  }

  private mutate<T extends Record<string, string | number>>(
    principal: unknown,
    kind: string,
    input: Record<string, unknown>,
    options: {
      keys: readonly string[]
      growth?: boolean
      final?: () => void
      replay?: (doc: Doc, result: Record<string, string | number>) => void
    },
    apply: (doc: Doc) => T,
  ): Outcome<T> {
    try {
      this.operatorOnly(principal)
      if (
        !isRecord(input) ||
        !Object.keys(input).every((k) => ["operation_id", "expected_revision", ...options.keys].includes(k))
      )
        throw new AgentError("invalid_request", "An argument is not accepted by this operation.")
      const { operation_id: operationId, expected_revision: expectedRevision, ...intent } = input
      if (typeof operationId !== "string" || !OPERATION.test(operationId))
        throw new AgentError("invalid_request", "A valid operation_id is required.")
      if (!int(expectedRevision, 1))
        throw new AgentError("invalid_request", "expected_revision is required and must be a whole number.")
      const digest = sha256(
        JSON.stringify([
          kind,
          Object.keys(intent)
            .sort()
            .map((k) => [k, intent[k]]),
        ]),
      )
      const key = `${principal.client_id}:${operationId}`
      return this.options.guard.fenced(() => {
        const identity = readState(this.options.dir)
        if (
          identity === "missing" ||
          identity === "malformed" ||
          identity.service_id !== this.serviceId ||
          identity.generation !== principal.service_generation
        )
          throw new AgentError("unauthorized", "This connection is from an earlier service generation. Connect again.")
        this.settle(principal.service_generation)
        const current = this.read()
        const doc = current.doc
        // Current authority is judged BEFORE any stored receipt is honoured.
        this.live(principal, options.final)
        const seen = doc.receipts.find((r) => r.key === key)
        if (seen) {
          if (seen.digest !== digest)
            throw new AgentError("conflict", "This operation id was already used for a different request.")
          options.replay?.(doc, seen.result)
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
          throw new AgentError(
            "stale_revision",
            `The catalog is at revision ${doc.revision}, not ${String(expectedRevision)}.`,
          )
        const now = this.now()
        if (options.growth === true) this.fit(doc, true)
        this.deferred = []
        const data = apply(doc)
        doc.revision += 1
        doc.receipts.push({ key, digest, revision: doc.revision, kind, at: now, result: data })
        if (doc.receipts.length > MAX_RECEIPTS) doc.receipts.splice(0, doc.receipts.length - MAX_RECEIPTS)
        doc.audit.push({
          at: now,
          actor: principal.client_id,
          operation_id: operationId,
          kind,
          ...(typeof data["agent_id"] === "string" ? { agent_id: data["agent_id"] } : {}),
          revision: doc.revision,
        })
        if (doc.audit.length > MAX_AUDIT) doc.audit.splice(0, doc.audit.length - MAX_AUDIT)
        this.fit(doc, options.growth === true)
        this.live(principal, options.final)
        this.write(doc, current.bytes, principal.service_generation)
        for (const forget of this.deferred) forget()
        this.deferred = []
        this.sweep(doc)
        return {
          ok: true as const,
          receipt: { operation_id: operationId, revision: doc.revision, outcome: "applied" as const, kind },
          data,
        }
      })
    } catch (error) {
      this.deferred = [] // a failed or refused edit forgets nothing
      return this.failure(error)
    }
  }

  private agentOf(doc: Doc, id: unknown): AgentRec {
    if (typeof id !== "string" || !AGENT_ID.test(id))
      throw new AgentError("invalid_request", "A valid agent id is required.")
    const agent = doc.agents[id]
    if (!agent) throw new AgentError("not_found", "No such agent.")
    return agent
  }
  private generationOf(agent: AgentRec, expected: unknown): void {
    if (!int(expected, 1))
      throw new AgentError("invalid_request", "expected_generation is required and must be a whole number.")
    if (agent.generation !== expected)
      throw new AgentError("stale_generation", "The agent changed since it was reviewed.")
  }

  register(
    principal: AgentPrincipal,
    input: { operation_id: string; expected_revision: number; name: string; mode: string; declared?: string[] },
  ): Outcome<{ agent_id: string; generation: number }> {
    return this.mutate(
      principal,
      "register",
      { ...input },
      {
        keys: ["name", "mode", "declared"],
        growth: true,
        replay: (doc, result) => {
          if (!doc.agents[String(result["agent_id"])])
            throw new AgentError(
              "not_found",
              "That agent was retired. A new registration needs a new operation; nothing was restored.",
            )
        },
      },
      (doc) => {
        const declared = input.declared ?? []
        if (typeof input.name !== "string" || !NAME.test(input.name))
          throw new AgentError("invalid_request", "A display name of 1 to 80 printable characters is required.")
        if (!(MODES as readonly unknown[]).includes(input.mode))
          throw new AgentError("invalid_request", "That mode is not supported.")
        if (
          !Array.isArray(declared) ||
          declared.length > MAX_DECLARED ||
          new Set(declared).size !== declared.length ||
          !declared.every((c) => typeof c === "string" && CAPABILITY.test(c))
        )
          throw new AgentError(
            "invalid_request",
            "Declared capabilities are names of 1 to 32 lowercase characters (at most 16, once each).",
          )
        if (Object.keys(doc.agents).length >= MAX_AGENTS)
          throw new AgentError("limit", "Too many agents. Retire one first.")
        let id: string
        do id = "ag-" + randomBytes(16).toString("hex")
        while (id in doc.agents || doc.tombstones.some((t) => t.id === id))
        doc.agents[id] = {
          id,
          name: input.name,
          mode: input.mode as Mode,
          declared: [...declared],
          generation: 1,
          created: doc.revision + 1,
        }
        return { agent_id: id, generation: 1 }
      },
    )
  }

  /** Withdrawal never grows the catalog: the agent, its endpoint and its memberships go together; the id is never issued again. */
  retire(
    principal: AgentPrincipal,
    input: { operation_id: string; expected_revision: number; agent_id: string; expected_generation: number },
  ): Outcome<{ agent_id: string }> {
    return this.mutate(principal, "retire", { ...input }, { keys: ["agent_id", "expected_generation"] }, (doc) => {
      const agent = this.agentOf(doc, input.agent_id)
      this.generationOf(agent, input.expected_generation)
      delete doc.agents[agent.id]
      this.later(() => this.forget(agent.id))
      delete doc.bindings[agent.id]
      for (const key of Object.keys(doc.memberships))
        if (doc.memberships[key]!.agent_id === agent.id) delete doc.memberships[key]
      doc.tombstones.push({ id: agent.id, at: this.now() })
      if (doc.tombstones.length > MAX_TOMBSTONES) doc.tombstones.splice(0, doc.tombstones.length - MAX_TOMBSTONES)
      return { agent_id: agent.id }
    })
  }

  private bindingOps(kind: "bind" | "rebind") {
    return (
      principal: AgentPrincipal,
      input: {
        operation_id: string
        expected_revision: number
        agent_id: string
        grant_id: string
        expected_generation: number
      },
    ): Outcome<{ agent_id: string; binding_generation: number }> =>
      this.mutate(
        principal,
        kind,
        { ...input },
        {
          keys: ["agent_id", "grant_id", "expected_generation"],
          growth: kind === "bind",
          // The target must be a CURRENT principal at the final boundary, and before any stored receipt is honoured.
          final: () => {
            if (
              typeof input.grant_id !== "string" ||
              !GRANT_ID.test(input.grant_id) ||
              !this.options.probe.current(input.grant_id)
            )
              throw new AgentError(
                "unauthorized",
                "That endpoint is not a current principal that may carry an agent. Nothing was changed.",
                "target",
              )
          },
          replay: (doc, result) => {
            const b = doc.bindings[String(result["agent_id"])]
            if (!b || b.generation !== result["binding_generation"] || b.grant_id !== input.grant_id)
              throw new AgentError(
                "stale_generation",
                "That binding no longer stands. Review the agent; nothing was bound or restored.",
              )
          },
        },
        (doc) => {
          const agent = this.agentOf(doc, input.agent_id)
          this.generationOf(agent, input.expected_generation)
          if (typeof input.grant_id !== "string" || !GRANT_ID.test(input.grant_id))
            throw new AgentError("invalid_request", "A valid grant id is required.")
          const held = doc.bindings[agent.id]
          if (kind === "bind" && held)
            throw new AgentError("conflict", "The agent already has an endpoint. Rebind it explicitly.")
          if (kind === "rebind" && !held)
            throw new AgentError("not_found", "The agent has no endpoint to replace. Bind it first.")
          if (held && held.grant_id === input.grant_id)
            throw new AgentError("conflict", "That endpoint is already bound to this agent.")
          // One endpoint, one identity: a principal cannot carry two agents.
          for (const [id, b] of Object.entries(doc.bindings))
            if (b.grant_id === input.grant_id && id !== agent.id)
              throw new AgentError("conflict", "That endpoint already carries another agent.", "endpoint")
          agent.generation += 1
          this.later(() => this.forget(agent.id))
          doc.bindings[agent.id] = { grant_id: input.grant_id, generation: agent.generation, at: this.now() }
          return { agent_id: agent.id, binding_generation: agent.generation }
        },
      )
  }
  bind = this.bindingOps("bind")
  rebind = this.bindingOps("rebind")

  unbind(
    principal: AgentPrincipal,
    input: { operation_id: string; expected_revision: number; agent_id: string; expected_generation: number },
  ): Outcome<{ agent_id: string; generation: number }> {
    return this.mutate(principal, "unbind", { ...input }, { keys: ["agent_id", "expected_generation"] }, (doc) => {
      const agent = this.agentOf(doc, input.agent_id)
      this.generationOf(agent, input.expected_generation)
      if (!doc.bindings[agent.id]) throw new AgentError("not_found", "The agent has no endpoint.")
      delete doc.bindings[agent.id]
      agent.generation += 1 // reports made for the old endpoint are stale from now on
      this.later(() => this.forget(agent.id))
      return { agent_id: agent.id, generation: agent.generation }
    })
  }

  grantMember(
    principal: AgentPrincipal,
    input: {
      operation_id: string
      expected_revision: number
      agent_id: string
      workspace_id: string
      expected_workspace_generation: number
    },
  ): Outcome<{ agent_id: string; workspace_id: string; membership_generation: number }> {
    return this.mutate(
      principal,
      "grant_member",
      { ...input },
      {
        keys: ["agent_id", "workspace_id", "expected_workspace_generation"],
        growth: true,
        replay: (doc, result) => {
          const m = doc.memberships[`${String(result["agent_id"])}:${String(result["workspace_id"])}`]
          const fact = m ? this.registryFact(m.workspace_id) : null
          if (
            !m ||
            m.inactive ||
            m.generation !== result["membership_generation"] ||
            !fact ||
            fact.inactive ||
            fact.generation !== m.workspace_generation
          )
            throw new AgentError(
              "stale_generation",
              "That membership no longer stands. Review the agent; nothing was granted or restored.",
            )
        },
      },
      (doc) => {
        const agent = this.agentOf(doc, input.agent_id)
        if (typeof input.workspace_id !== "string" || !WORKSPACE_ID.test(input.workspace_id))
          throw new AgentError("invalid_request", "A valid workspace id is required.")
        if (!int(input.expected_workspace_generation, 1))
          throw new AgentError("invalid_request", "expected_workspace_generation is required.")
        const fact = this.registryFact(input.workspace_id)
        if (!fact) throw new AgentError("not_found", "No such registration.")
        if (fact.inactive)
          throw new AgentError(
            "conflict",
            "That registration was kept only as history. Revalidate it before it is granted again.",
            "inactive",
          )
        if (fact.generation !== input.expected_workspace_generation)
          throw new AgentError("stale_generation", "The registration changed since it was reviewed.")
        const key = `${agent.id}:${input.workspace_id}`
        const held = doc.memberships[key]
        if (held && !held.inactive) throw new AgentError("conflict", "The agent is already a member.")
        if (!held && Object.keys(doc.memberships).length >= MAX_MEMBERSHIPS)
          throw new AgentError("limit", "Too many memberships. Revoke one first.")
        const generation = doc.revision + 1
        this.later(() => this.forget(agent.id, input.workspace_id))
        doc.memberships[key] = {
          agent_id: agent.id,
          workspace_id: input.workspace_id,
          workspace_generation: fact.generation,
          generation,
          at: this.now(),
        }
        return { agent_id: agent.id, workspace_id: input.workspace_id, membership_generation: generation }
      },
    )
  }

  revokeMember(
    principal: AgentPrincipal,
    input: {
      operation_id: string
      expected_revision: number
      agent_id: string
      workspace_id: string
      expected_membership_generation: number
    },
  ): Outcome<{ agent_id: string; workspace_id: string }> {
    return this.mutate(
      principal,
      "revoke_member",
      { ...input },
      { keys: ["agent_id", "workspace_id", "expected_membership_generation"] },
      (doc) => {
        const agent = this.agentOf(doc, input.agent_id)
        const key = `${agent.id}:${String(input.workspace_id)}`
        const m = doc.memberships[key]
        if (!m) throw new AgentError("not_found", "The agent is not a member there.")
        if (m.generation !== input.expected_membership_generation)
          throw new AgentError("stale_generation", "That is not the membership that was reviewed.")
        delete doc.memberships[key]
        this.later(() => this.forget(agent.id, m.workspace_id))
        return { agent_id: agent.id, workspace_id: m.workspace_id }
      },
    )
  }

  private registryFact(workspaceId: string, clientId?: string): RegistryFact | null {
    const out = this.options.registry.facts(workspaceId, clientId)
    // A held or failing registry is "unavailable", never "no registration" and never "no grant".
    if (!out.ok)
      throw new AgentError("unavailable", "The workspace registry cannot be read right now.", "registry_unavailable")
    return out.fact
  }

  // ------------------------------------------------------------------ reports and evidence (memory only)

  /**
   * Expired evidence and observations are dropped (they only ever grant, so dropping is safe). A presence record is NOT dropped by
   * time: it carries the last accepted sequence of the current endpoint generation, and freshness is judged when it is used, so an
   * old report can never renew an expired presence. Records of agents that no longer exist, or of an endpoint generation that is
   * gone, are pruned whenever a catalog document is at hand; that keeps them bounded by the number of agents.
   */
  private sweep(doc?: Doc): void {
    const t = this.mono()
    for (const [k, e] of this.evidence) if (e.expires <= t) this.evidence.delete(k)
    for (const [k, o] of this.observed) if (o.expires <= t) this.observed.delete(k)
    if (doc)
      for (const [id, p] of this.presence) {
        const b = doc.bindings[id]
        if (!doc.agents[id] || !b || b.generation !== p.binding_generation) this.presence.delete(id)
      }
  }

  /** Memory that an edit invalidates is forgotten only once that edit has COMMITTED; a failed or refused edit forgets nothing. */
  private deferred: Array<() => void> = []
  private later(fn: () => void): void {
    this.deferred.push(fn)
  }

  /** What the memory held about an agent (or about one registration of it) goes when its endpoint, membership or identity does. */
  private forget(agentId: string, workspaceId?: string): void {
    if (workspaceId === undefined) this.presence.delete(agentId)
    // Evidence keys are agent|capability|scope and observation keys agent|registration|kind.
    for (const key of [...this.evidence.keys()]) {
      const [id, , scope] = key.split("|")
      if (id === agentId && (workspaceId === undefined || scope === workspaceId)) this.evidence.delete(key)
    }
    for (const key of [...this.observed.keys()]) {
      const [id, ws] = key.split("|")
      if (id === agentId && (workspaceId === undefined || ws === workspaceId)) this.observed.delete(key)
    }
  }

  /**
   * An endpoint's own report: that it is attached, whether it is busy, and what it claims. Only the CURRENT principal of the bound
   * endpoint, at the current binding generation, with a strictly newer sequence, is accepted. A claim can lower availability but
   * never raise it: nothing in a report makes a capability verified.
   */
  report(
    principal: unknown,
    input: { agent_id: string; binding_generation: number; seq: number; busy_workspaces?: string[]; claims?: string[] },
  ): { ok: true; outcome: "accepted" | "replayed" } | Failure {
    try {
      this.principalOk(principal, "client")
      if (
        !isRecord(input) ||
        !Object.keys(input).every((k) =>
          ["agent_id", "binding_generation", "seq", "busy_workspaces", "claims"].includes(k),
        )
      )
        throw new AgentError("invalid_request", "An argument is not accepted by this operation.")
      if (
        typeof input.agent_id !== "string" ||
        !AGENT_ID.test(input.agent_id) ||
        !int(input.binding_generation, 1) ||
        !int(input.seq, 1)
      )
        throw new AgentError("invalid_request", "An agent id, a binding generation and a sequence are required.")
      const busy = input.busy_workspaces ?? []
      if (
        !Array.isArray(busy) ||
        busy.length > MAX_DECLARED ||
        !busy.every((w) => typeof w === "string" && WORKSPACE_ID.test(w))
      )
        throw new AgentError("invalid_request", "busy_workspaces are registration ids (at most 16).")
      const claims = input.claims ?? []
      if (
        !Array.isArray(claims) ||
        claims.length > MAX_DECLARED ||
        !claims.every((c) => typeof c === "string" && CAPABILITY.test(c))
      )
        throw new AgentError("invalid_request", "Claims are capability names (at most 16).")
      const doc = this.read().doc
      const binding = doc.bindings[input.agent_id]
      if (!binding || binding.grant_id !== principal.selector || binding.generation !== input.binding_generation)
        throw new AgentError("stale_generation", "That is not the current endpoint of this agent.", "binding")
      if (!principal.live) throw new AgentError("unauthorized", "This principal is no longer current.")
      this.sweep(doc)
      const content = JSON.stringify([[...busy].sort(), [...claims].sort()])
      const had = this.presence.get(input.agent_id)
      if (had && had.binding_generation === binding.generation) {
        if (input.seq === had.seq) {
          // The same report again changes nothing (it never refreshes presence); the same sequence with other content is a conflict.
          if (had.content !== content)
            throw new AgentError("conflict", "That sequence was already used for a different report.", "sequence")
          return { ok: true, outcome: "replayed" }
        }
        if (input.seq < had.seq) throw new AgentError("stale_report", "A newer report was already accepted.")
      }
      this.presence.set(input.agent_id, {
        binding_generation: binding.generation,
        order: this.options.probe.connection ? principal.order : 0,
        seq: input.seq,
        at: this.mono(),
        busy: busy.map((workspace_id) => ({
          workspace_id,
          membership_generation: doc.memberships[`${input.agent_id}:${workspace_id}`]?.generation ?? 0,
        })),
        claims: [...claims],
        content,
      })
      return { ok: true, outcome: "accepted" }
    } catch (error) {
      return this.failure(error)
    }
  }

  private recordEvidence(
    doc: Doc,
    input: { agent_id: unknown; capability: unknown; scope?: unknown; binding_generation: unknown; ttl_ms: unknown },
    source: "operator" | "service",
  ): { ok: true; expires_in_ms: number } {
    const agent = this.agentOf(doc, input.agent_id)
    const binding = doc.bindings[agent.id]
    if (!binding || binding.generation !== input.binding_generation)
      throw new AgentError("stale_generation", "That is not the current endpoint of this agent.", "binding")
    if (typeof input.capability !== "string" || !CAPABILITY.test(input.capability))
      throw new AgentError("invalid_request", "A capability name is required.")
    if (!agent.declared.includes(input.capability))
      throw new AgentError("conflict", "The agent never declared that capability.", "undeclared")
    const scope = input.scope === undefined ? "global" : input.scope
    if (scope !== "global" && (typeof scope !== "string" || !WORKSPACE_ID.test(scope)))
      throw new AgentError("invalid_request", "A scope is global or a registration id.")
    let membership: number | null = null
    if (scope !== "global") {
      // Evidence about one registration needs a CURRENT membership there, and is bound to that exact membership generation.
      const m = doc.memberships[`${agent.id}:${scope}`]
      const fact = this.registryFact(scope as string)
      if (!m || m.inactive || !fact || fact.inactive || fact.generation !== m.workspace_generation)
        throw new AgentError("conflict", "The agent has no current membership there.", "not_member")
      membership = m.generation
    }
    if (!int(input.ttl_ms, EVIDENCE_TTL_MIN_MS, EVIDENCE_TTL_MAX_MS))
      throw new AgentError("invalid_request", "The lifetime must be between 1 second and 10 minutes.")
    const order = this.connectionOf(binding.grant_id)
    if (order === null)
      throw new AgentError(
        "conflict",
        "The endpoint is not connected, so nothing can be observed about it.",
        "not_connected",
      )
    this.sweep()
    const key = `${agent.id}|${input.capability}|${scope}`
    if (!this.evidence.has(key) && this.evidence.size >= MAX_EVIDENCE)
      throw new AgentError("limit", "Too many unexpired observations. Wait for some to expire.")
    const at = this.mono()
    this.evidence.set(key, {
      binding_generation: binding.generation,
      order,
      membership_generation: membership,
      source,
      scope,
      at,
      expires: at + input.ttl_ms,
    })
    return { ok: true, expires_in_ms: input.ttl_ms }
  }

  /** The operator's attestation: trusted evidence that a declared capability works at the current endpoint. */
  attest(
    principal: AgentPrincipal,
    input: {
      agent_id: string
      capability: string
      scope?: string
      binding_generation: number
      ttl_ms: number
      /** The connection the operator reviewed (see `inventory`): an observation never lands on another one after a reconnect. */
      expected_connection?: number
      /** For a registration scope: the membership generation that was reviewed (see `members`). */
      expected_membership_generation?: number
    },
  ): { ok: true; expires_in_ms: number; scope: string; connection: number } | Failure {
    try {
      this.operatorOnly(principal)
      if (
        !isRecord(input) ||
        !Object.keys(input).every((k) =>
          [
            "agent_id",
            "capability",
            "scope",
            "binding_generation",
            "ttl_ms",
            "expected_connection",
            "expected_membership_generation",
          ].includes(k),
        )
      )
        throw new AgentError("invalid_request", "An argument is not accepted by this operation.")
      const doc = this.read().doc
      if (!principal.live) throw new AgentError("unauthorized", "This principal is no longer current.")
      const agent = typeof input.agent_id === "string" ? doc.agents[input.agent_id] : undefined
      const binding = agent ? doc.bindings[agent.id] : undefined
      if (input.expected_connection !== undefined) {
        if (!int(input.expected_connection, 0))
          throw new AgentError("invalid_request", "expected_connection must be a whole number.")
        const now = binding ? this.connectionOf(binding.grant_id) : null
        if (now !== input.expected_connection)
          throw new AgentError(
            "stale_generation",
            "The endpoint reconnected since it was reviewed. Nothing was observed.",
            "connection",
          )
      }
      if (input.expected_membership_generation !== undefined) {
        const m = agent && typeof input.scope === "string" ? doc.memberships[`${agent.id}:${input.scope}`] : undefined
        if (!m || m.inactive || m.generation !== input.expected_membership_generation)
          throw new AgentError(
            "stale_generation",
            "The membership changed since it was reviewed. Nothing was observed.",
            "membership",
          )
      }
      const done = this.recordEvidence(doc, input, "operator")
      return {
        ...done,
        scope: typeof input.scope === "string" ? input.scope : "global",
        connection: binding ? (this.connectionOf(binding.grant_id) ?? 0) : 0,
      }
    } catch (error) {
      return this.failure(error)
    }
  }

  /**
   * What service code (never an agent, never a wire request) uses to record trusted observations: verified capabilities and the
   * delivered / accepted facts. The handle is not reachable from any request.
   */
  verifier(generation: number): {
    verify(input: {
      agent_id: string
      capability: string
      scope?: string
      binding_generation: number
      ttl_ms: number
    }): { ok: true; expires_in_ms: number } | Failure
    observe(input: {
      agent_id: string
      workspace_id: string
      binding_generation: number
      kind: "delivered" | "accepted"
      ttl_ms: number
    }): { ok: true } | Failure
  } {
    return {
      verify: (input) => {
        try {
          this.generationOk(generation)
          return this.recordEvidence(this.read().doc, input, "service")
        } catch (error) {
          return this.failure(error)
        }
      },
      observe: (input) => {
        try {
          this.generationOk(generation)
          const doc = this.read().doc
          const agent = this.agentOf(doc, input.agent_id)
          const binding = doc.bindings[agent.id]
          if (!binding || binding.generation !== input.binding_generation)
            throw new AgentError("stale_generation", "That is not the current endpoint of this agent.", "binding")
          if (
            (input.kind !== "delivered" && input.kind !== "accepted") ||
            typeof input.workspace_id !== "string" ||
            !WORKSPACE_ID.test(input.workspace_id) ||
            !int(input.ttl_ms, EVIDENCE_TTL_MIN_MS, EVIDENCE_TTL_MAX_MS)
          )
            throw new AgentError("invalid_request", "A kind, a registration and a lifetime are required.")
          // A delivery or an acceptance is a fact about ONE registration's work, under that membership; never agent-wide.
          const m = doc.memberships[`${agent.id}:${input.workspace_id}`]
          const fact = this.registryFact(input.workspace_id)
          if (!m || m.inactive || !fact || fact.inactive || fact.generation !== m.workspace_generation)
            throw new AgentError("conflict", "The agent has no current membership there.", "not_member")
          this.sweep()
          const key = `${agent.id}|${input.workspace_id}|${input.kind}`
          if (!this.observed.has(key) && this.observed.size >= MAX_OBSERVED)
            throw new AgentError("limit", "Too many unexpired observations. Wait for some to expire.")
          const at = this.mono()
          this.observed.set(key, {
            binding_generation: binding.generation,
            membership_generation: m.generation,
            at,
            expires: at + input.ttl_ms,
          })
          return { ok: true as const }
        } catch (error) {
          return this.failure(error)
        }
      },
    }
  }

  // ------------------------------------------------------------------ passive views

  private page<R>(rows: R[], args: Record<string, unknown>, revision: number | string) {
    if (
      !isRecord(args) ||
      !Object.keys(args).every((k) =>
        ["offset", "limit", "revision", "workspace_id", "agent_id", "capability"].includes(k),
      )
    )
      throw new AgentError("invalid_request", "An argument is not accepted by this operation.")
    const offset = args["offset"] === undefined ? 0 : args["offset"]
    const limit = args["limit"] === undefined ? ROW_PAGE.default : args["limit"]
    if (!int(offset, 0) || !int(limit, 1, ROW_PAGE.max))
      throw new AgentError("invalid_request", "The page is not valid.")
    if (offset > 0 && args["revision"] !== revision)
      throw new AgentError("stale_revision", "The catalog changed since the first page.")
    if (offset > rows.length) throw new AgentError("invalid_request", "That page does not exist.")
    let slice = rows.slice(offset, offset + limit)
    while (slice.length > 1 && Buffer.byteLength(JSON.stringify(slice)) > PAGE_BYTES)
      slice = slice.slice(0, slice.length - 1)
    return {
      revision,
      total: rows.length,
      offset,
      ...(offset + slice.length < rows.length ? { next: offset + slice.length } : {}),
      rows: slice,
    }
  }

  /** The order of the endpoint's current connection, 0 when connections are not tracked, null when it is not connected. */
  private connectionOf(grantId: string): number | null {
    const probe = this.options.probe
    if (!probe.current(grantId)) return null
    return probe.connection ? probe.connection(grantId) : 0
  }

  private fresh<E extends { expires: number }>(e: E | undefined): e is E {
    return e !== undefined && e.expires > this.mono()
  }

  /** Never ready without a live endpoint, a current membership and unexpired verified evidence for that capability. */
  private availability(
    doc: Doc,
    agent: AgentRec,
    workspaceId: string,
    capability: string | null,
    membership: Membership | null,
    rootStatus: string | null,
  ): Availability {
    if (!membership) return "denied"
    if (capability !== null && !agent.declared.includes(capability)) return "unsupported"
    const binding = doc.bindings[agent.id]
    if (!binding) return "offline"
    const connection = this.connectionOf(binding.grant_id)
    if (connection === null) return "offline"
    // An enrolled registration is not an available root: an offline, replaced or unverified root is never ready.
    if (rootStatus !== "ready") return "offline"
    const presence = this.presence.get(agent.id)
    if (
      !presence ||
      presence.binding_generation !== binding.generation ||
      presence.order !== connection ||
      presence.at + PRESENCE_TTL_MS <= this.mono()
    )
      return "unknown"
    const wanted = capability === null ? agent.declared : [capability]
    const verified = wanted.some((c) => this.verifiedFor(agent, binding, c, workspaceId, membership) !== null)
    if (!verified) return "unknown"
    return presence.busy.some(
      (b) => b.workspace_id === workspaceId && b.membership_generation === membership.generation,
    )
      ? "busy"
      : "ready"
  }

  /** Fresh trusted evidence for a capability, bound to the current endpoint AND (when registration-scoped) the current membership. */
  private verifiedFor(
    agent: AgentRec,
    binding: Binding,
    capability: string,
    workspaceId: string,
    membership: Membership,
  ): Evidence | null {
    for (const scope of ["global", workspaceId]) {
      const e = this.evidence.get(`${agent.id}|${capability}|${scope}`)
      if (!this.fresh(e) || e.binding_generation !== binding.generation) continue
      if (e.order !== this.connectionOf(binding.grant_id)) continue // observed on an earlier connection: no prior readiness
      if (scope !== "global" && e.membership_generation !== membership.generation) continue
      return e
    }
    return null
  }

  private agentView(
    doc: Doc,
    agent: AgentRec,
    workspaceId: string,
    capability: string | null,
    membership: Membership | null,
    rootStatus: string | null,
  ) {
    const binding = doc.bindings[agent.id]
    const presence = this.presence.get(agent.id)
    const connection = binding ? this.connectionOf(binding.grant_id) : null
    // Five independent facts. Issued: the endpoint's grant is a current principal. Connected: it has a real, current connection now.
    // Reported: a recent report from THAT connection. Delivered and accepted: observed by the service for this registration.
    const issued = !!binding && this.options.probe.current(binding.grant_id)
    const connected = connection !== null
    const reported =
      !!binding &&
      connected &&
      !!presence &&
      presence.binding_generation === binding.generation &&
      presence.order === connection &&
      presence.at + PRESENCE_TTL_MS > this.mono()
    const observed = (kind: "delivered" | "accepted") => {
      const o = this.observed.get(`${agent.id}|${workspaceId}|${kind}`)
      return this.fresh(o) &&
        !!binding &&
        !!membership &&
        o.binding_generation === binding.generation &&
        o.membership_generation === membership.generation
        ? "observed"
        : "not_observed"
    }
    return {
      agent_id: agent.id,
      name: agent.name,
      mode: agent.mode,
      availability: this.availability(doc, agent, workspaceId, capability, membership, rootStatus),
      // Independent facts: none of them implies another, and none of them is readiness.
      facts: { issued, connected, reported, delivered: observed("delivered"), accepted: observed("accepted") },
      // Only this registration's view: global and this registration's own evidence, never another registration's.
      capabilities: agent.declared.map((name) => {
        const e = membership && binding ? this.verifiedFor(agent, binding, name, workspaceId, membership) : null
        return e
          ? {
              name,
              state: "verified",
              source: e.source,
              scope: e.scope === "global" ? "global" : "this",
              observed_ms_ago: Math.max(0, this.mono() - e.at),
            }
          : { name, state: "declared" }
      }),
    }
  }

  /** How much the memory-only state holds (counts only): bounded by sweeping and by forgetting with every change of identity. */
  memoryCounts(): { presence: number; evidence: number; observed: number } {
    try {
      this.sweep(this.read().doc)
    } catch {
      this.sweep()
    }
    return { presence: this.presence.size, evidence: this.evidence.size, observed: this.observed.size }
  }

  revision(): number {
    return this.read().doc.revision
  }

  /** Operator: every agent, its endpoint and its membership count. Passive. */
  inventory(principal: AgentPrincipal, args: Record<string, unknown> = {}) {
    try {
      this.operatorOnly(principal)
      const { doc } = this.read()
      const rows = Object.values(doc.agents)
        .sort((a, b) => (a.id < b.id ? -1 : 1))
        .map((a) => {
          const b = doc.bindings[a.id]
          return {
            agent_id: a.id,
            name: a.name,
            mode: a.mode,
            generation: a.generation,
            declared: a.declared,
            endpoint: b
              ? {
                  grant_id: b.grant_id,
                  binding_generation: b.generation,
                  current: this.options.probe.current(b.grant_id),
                  /** The order of its live connection (changes with every reconnect), or null when it is not connected. */
                  connection: this.connectionOf(b.grant_id),
                }
              : null,
            memberships: Object.values(doc.memberships).filter((m) => m.agent_id === a.id).length,
          }
        })
      const { rows: agents, ...frame } = this.page(rows, args, doc.revision)
      return { ok: true as const, ...frame, agents, tombstones: doc.tombstones.length }
    } catch (error) {
      return this.failure(error)
    }
  }

  /** Operator: every membership, by registration id and both generations, whether still current. Passive. */
  members(principal: AgentPrincipal, args: Record<string, unknown> = {}) {
    try {
      this.operatorOnly(principal)
      const { doc } = this.read()
      const wanted = typeof args["agent_id"] === "string" ? args["agent_id"] : null
      const rows = Object.values(doc.memberships)
        .filter((m) => wanted === null || m.agent_id === wanted)
        .sort((a, b) => (`${a.agent_id}:${a.workspace_id}` < `${b.agent_id}:${b.workspace_id}` ? -1 : 1))
      // The page is cut FIRST; only its registrations (at most 64) are then looked up, in one validated read of the registry.
      const { rows: slice, ...frame } = this.page(rows, args, doc.revision)
      const ids = [...new Set(slice.map((m) => m.workspace_id))]
      const out = ids.length === 0 ? { ok: true as const, facts: {} } : this.options.registry.factsMany(ids)
      if (!out.ok)
        throw new AgentError("unavailable", "The workspace registry cannot be read right now.", "registry_unavailable")
      const members = slice.map((m) => {
        const fact = out.facts[m.workspace_id] ?? null
        return {
          agent_id: m.agent_id,
          workspace_id: m.workspace_id,
          workspace_generation: m.workspace_generation,
          membership_generation: m.generation,
          inactive: m.inactive === true,
          root_status: fact ? fact.status : "withdrawn",
          current: !m.inactive && !!fact && !fact.inactive && fact.generation === m.workspace_generation,
        }
      })
      return { ok: true as const, ...frame, members }
    } catch (error) {
      return this.failure(error)
    }
  }

  /**
   * Discovery for ONE registration. A client learns only about agents that are current members of a registration the client itself
   * holds a CURRENT grant for: nothing about their other memberships, endpoints, paths, tasks or conversations. Passive: no
   * attach, no launch, no provider call, no revision change.
   */
  discover(principal: unknown, args: Record<string, unknown>) {
    try {
      this.principalOk(principal, "any")
      if (!isRecord(args) || typeof args["workspace_id"] !== "string" || !WORKSPACE_ID.test(args["workspace_id"]))
        throw new AgentError("invalid_request", "A registration id is required.")
      if (!Object.keys(args).every((k) => ["workspace_id", "capability", "offset", "limit", "view"].includes(k)))
        throw new AgentError("invalid_request", "An argument is not accepted by this operation.")
      const capability = args["capability"] === undefined ? null : args["capability"]
      if (capability !== null && (typeof capability !== "string" || !CAPABILITY.test(capability)))
        throw new AgentError("invalid_request", "A capability name is required.")
      const { doc } = this.read()
      this.sweep()
      const workspaceId = args["workspace_id"]
      const fact = this.registryFact(workspaceId, principal.role === "client" ? principal.client_id : undefined)
      // Not a registration, or not one this client holds a grant for: the same empty answer, so nothing is learned about either.
      const visible = !!fact && !fact.inactive && (principal.role === "operator" || fact.granted)
      const rows = visible
        ? Object.values(doc.agents)
            .map((a) => ({ a, m: doc.memberships[`${a.id}:${workspaceId}`] }))
            .filter(({ m }) => !!m && !m.inactive && m.workspace_generation === fact.generation)
            .sort((x, y) => (x.a.id < y.a.id ? -1 : 1))
            .map(({ a, m }) => this.agentView(doc, a, workspaceId, capability, m!, fact.status))
        : []
      // A page's identity is a token over what THIS caller may see (the registration's grant and generation, the visible agents and
      // their membership generations, the connection it asks from): it survives the passage of time and unrelated edits, and a
      // changed access, membership or superseded connection invalidates it. No global catalog revision or count is ever shown.
      const identity = visible
        ? rows.map((r) => [
            r.agent_id,
            doc.memberships[`${r.agent_id}:${workspaceId}`]?.generation ?? 0,
            // A rebind or unbind of a visible agent is a different page; an edit to an agent that is not shown is not.
            doc.agents[r.agent_id]?.generation ?? 0,
          ])
        : []
      const view = sha256(
        JSON.stringify([
          principal.order,
          principal.client_id,
          workspaceId,
          capability,
          visible ? fact!.generation : 0,
          visible ? (fact!.grant_generation ?? 0) : 0,
          identity,
        ]),
      ).slice(0, 32)
      // One kind of cursor only: an offset above zero WITH the view token of the first page, and nothing else. A token without an
      // offset, an offset without its token, a `revision`, or a token that is not one of ours is refused, never reinterpreted.
      const { view: asked, ...rest } = args
      const offsetAsked = rest["offset"]
      if (
        (asked === undefined) !== (offsetAsked === undefined || offsetAsked === 0) ||
        (asked !== undefined && (typeof asked !== "string" || !HEX32.test(asked)))
      )
        throw new AgentError("invalid_request", "That page cursor is not recognized.")
      const {
        rows: agents,
        revision: viewToken,
        ...frame
      } = this.page(rows, asked === undefined ? rest : { ...rest, revision: asked }, view)
      return { ok: true as const, view: viewToken, ...frame, agents }
    } catch (error) {
      return this.failure(error)
    }
  }

  /** The availability of ONE agent for one registration (operator). Passive. */
  availabilityOf(principal: AgentPrincipal, input: { agent_id: string; workspace_id: string; capability?: string }) {
    try {
      this.operatorOnly(principal)
      if (
        input.capability !== undefined &&
        (typeof input.capability !== "string" || !CAPABILITY.test(input.capability))
      )
        throw new AgentError("invalid_request", "A capability is a name of 1 to 32 lowercase characters.")
      const { doc } = this.read()
      const agent = doc.agents[String(input.agent_id)]
      if (!agent) {
        const retired = doc.tombstones.some((t) => t.id === input.agent_id)
        return { ok: true as const, availability: retired ? ("denied" as const) : ("unknown" as const), retired }
      }
      const fact = this.registryFact(String(input.workspace_id))
      const m = doc.memberships[`${agent.id}:${String(input.workspace_id)}`]
      const member = !!m && !m.inactive && !!fact && !fact.inactive && m.workspace_generation === fact.generation
      return {
        ok: true as const,
        ...this.agentView(
          doc,
          agent,
          String(input.workspace_id),
          input.capability ?? null,
          member ? m! : null,
          fact?.status ?? "unverified",
        ),
        retired: false,
      }
    } catch (error) {
      return this.failure(error)
    }
  }
}
