/**
 * Explicit initialization, reopening and recovery of the workspace registry store (OC21-A44-R).
 *
 * Nothing in the stored set proves its own continuity: a registry, its mark, its counter and its intents can all be put back
 * together from one older snapshot, a healthy set and a coherent older pair look the same, and an emptied folder looks like a
 * first use. So an integrated owner never decides this by itself. It starts held, and only an operator who is independently
 * authenticated on the secure channel, on a live, rechecked connection, may be shown what was found (a review) and may give a
 * short-lived, single-use decision about it (a recovery). Nothing here is a guarantee about history nobody saw.
 *
 * What a recovery does, in every case: it starts a NEW registry epoch. The revision is above everything seen; every grant,
 * selection, session, receipt and attachment is dropped; each root is kept only as inactive history until the operator
 * revalidates it and grants it afresh; the audit trail and the service identity are kept; nothing is imported from another
 * identity; no project path is touched. A healthy reopen and an older coherent pair are treated identically.
 *
 *   initialize    a first use, confirmed by the operator (nothing found, nothing preserved)
 *   reopen        the set found is the one expected; its bytes stay in place and NO evidence slot is used
 *   recover       the set is disputed, stale, conflicting or incomplete: its bytes are preserved first, exclusively
 *   adopt_legacy  a registry with no mark: preserved first like a recovery
 *   resume        finish an interrupted recovery, after proof of the whole recorded transition
 *   abandon       drop an interrupted recovery that has taken no irreversible step
 *
 * Authority is bound only inside the rechecked listener (see isLiveOperatorScope): a context is recognised only while that
 * listener handles that live request. A decision is bound to the exact source set (identity, registry, mark, intent, journal,
 * receipt and every evidence part, each by full digest and size), to this owner's incarnation, to the operator session, to a
 * purpose and to a server-issued operation id. The latest review replaces every earlier decision; any observed change retires
 * them for good.
 *
 * A bounded journal records the transition before its first effect and after each step; a bounded receipt records the last
 * finished one. The registry stays held until the receipt exists and the new epoch is proven to be what was committed, so no
 * partial state is ever visible to a reader. A new owner that finds an interrupted journal stays held until an explicit review.
 */
import { createHash, randomBytes } from "node:crypto"
import { rmSync } from "node:fs"
import { join } from "node:path"
import { performance } from "node:perf_hooks"
import { createPrivateFile, writePrivateFile } from "../core/atomic-file.js"
import { ServiceError } from "./protocol.js"
import { isLiveOperatorScope } from "./secure-transport.js"
import {
  CONTROL_LIMITS,
  EVIDENCE_PARTS,
  REGISTRY_EVIDENCE_PREFIX,
  REGISTRY_EVIDENCE_SETS,
  REGISTRY_JOURNAL_FILE,
  REGISTRY_MARK_FILE,
  REGISTRY_PENDING_FILE,
  REGISTRY_RECEIPT_FILE,
  STATE_FILE,
  WORKSPACES_FILE,
  evidenceInventory,
  readControl,
  readState,
  type EvidencePart,
} from "./state.js"
import { markText } from "./registry-commit.js"
import { RegistryError, type EpochPlan, type EpochWriter, type WorkspaceRegistry } from "./workspaces.js"

export const EVIDENCE_SETS = REGISTRY_EVIDENCE_SETS
export const DECISION_TTL_MS = 60_000

/** What the secure listener establishes about the live, rechecked operator connection a request arrived on. */
export interface RecoveryContext {
  readonly role: "operator"
  readonly service_id: string
  readonly generation: number
  readonly incarnation: string
  readonly session: string
  readonly order: number
}

/** What a listener is given: the two operations, which refuse any context that is not a live one of that listener. */
export interface RegistryPort {
  review(context: RecoveryContext): unknown
  recover(context: RecoveryContext, input: Record<string, unknown>): unknown
}

export type Purpose = "initialize" | "reopen" | "recover" | "adopt_legacy" | "resume" | "abandon" | "cleanup"
type ApplyPurpose = "initialize" | "reopen" | "recover" | "adopt_legacy"
type Phase = "intent" | "archived" | "committing" | "landed" | "marked"
const PHASES: readonly Phase[] = ["intent", "archived", "committing", "landed", "marked"]
const PARTS = ["registry", "mark", "pending"] as const
type Part = (typeof PARTS)[number]
const FILES: Record<Part, string> = {
  registry: WORKSPACES_FILE,
  mark: REGISTRY_MARK_FILE,
  pending: REGISTRY_PENDING_FILE,
}
const needsArchive = (purpose: ApplyPurpose) => purpose === "recover" || purpose === "adopt_legacy"

export type Source =
  | { state: "absent" }
  | { state: "present"; sha256: string; size: number }
  | { state: "unreadable" }
  | { state: "oversized" }

interface Slot {
  slot: number
  complete: boolean
  parts: Partial<Record<EvidencePart, Source>>
}

interface ExactSet {
  identity: Source
  registry: Source
  mark: Source
  pending: Source
  journal: Source
  receipt: Source
  slots: Slot[]
  unrecognised: number
  listing: "ok" | "unreadable"
}

/** The record of a recovery in progress. Bounded (2 KB), strict, and bound to every digest the transition depends on. */
interface Journal {
  schema_version: 1
  service_id: string
  operation: string
  purpose: ApplyPurpose
  incarnation: string
  generation: number
  phase: Phase
  slot: number | null
  at: number
  /** The exact bytes found, by digest (null: absent). */
  sources: Record<Part, string | null>
  /** The digest of the whole reviewed source set. */
  set: string
  target: { revision: number; digest: string; size: number }
  /** The digest of the evidence slot's completion marker, once the slot is complete. */
  done: string | null
}

/**
 * The proof of the last COMPLETED transition: the revision it reached, the registry digest committed there, and the evidence
 * slot and inventory that back it. It is a flat reference, never a chain, and never an authorization of anything.
 */
interface PriorProof {
  revision: number
  target: string
  slot: number | null
  inventory: string | null
}

interface Receipt {
  schema_version: 1
  service_id: string
  operation: string
  purpose: ApplyPurpose | "abandon"
  outcome: "completed" | "abandoned"
  revision: number | null
  target: string | null
  slot: number | null
  set: string
  journal: string
  inventory: string | null
  incarnation: string
  /**
   * What an abandonment carries forward from the completed transition it did not replace, so abandoning an attempt never
   * forgets how far the store had really got. Null on a completed receipt (it is its own proof) and on a first use that was
   * abandoned. A receipt written before this field existed has none, which reads as null.
   */
  prior?: PriorProof | null
}

/** The last completed transition this receipt vouches for: its own, or the one an abandonment carried forward. */
function proofOf(receipt: Receipt | null): PriorProof | null {
  if (!receipt) return null
  if (receipt.outcome === "completed")
    return receipt.revision === null || receipt.target === null
      ? null
      : { revision: receipt.revision, target: receipt.target, slot: receipt.slot, inventory: receipt.inventory }
  return receipt.prior ?? null
}

interface Decision {
  id: string
  operation: string
  set: string
  purposes: Purpose[]
  context: RecoveryContext
  expires: number
  used: boolean
}

const refuse = (reason: string, message: string): never => {
  throw new ServiceError("principal_refused", message, { reason })
}

const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex")
const short = (source: Source) => (source.state === "present" ? source.sha256.slice(0, 12) : null)
const HEX32 = /^[0-9a-f]{32}$/
const HEX64 = /^[0-9a-f]{64}$/
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const count = (v: unknown, min = 0) => Number.isSafeInteger(v) && (v as number) >= min

function readSource(path: string, limit: number): Source {
  try {
    const bytes = readControl(path, limit)
    return bytes ? { state: "present", sha256: sha(bytes), size: bytes.length } : { state: "absent" }
  } catch (error) {
    return error instanceof ServiceError && error.code === "malformed_state"
      ? { state: "oversized" }
      : { state: "unreadable" }
  }
}

const sourceSha = (source: Source): string | null | "unestablished" =>
  source.state === "present" ? source.sha256 : source.state === "absent" ? null : "unestablished"

function exactSet(dir: string): ExactSet {
  const out: ExactSet = {
    identity: readSource(join(dir, STATE_FILE), CONTROL_LIMITS[STATE_FILE]!),
    registry: readSource(join(dir, WORKSPACES_FILE), CONTROL_LIMITS[WORKSPACES_FILE]!),
    mark: readSource(join(dir, REGISTRY_MARK_FILE), CONTROL_LIMITS[REGISTRY_MARK_FILE]!),
    pending: readSource(join(dir, REGISTRY_PENDING_FILE), CONTROL_LIMITS[REGISTRY_PENDING_FILE]!),
    journal: readSource(join(dir, REGISTRY_JOURNAL_FILE), CONTROL_LIMITS[REGISTRY_JOURNAL_FILE]!),
    receipt: readSource(join(dir, REGISTRY_RECEIPT_FILE), CONTROL_LIMITS[REGISTRY_RECEIPT_FILE]!),
    slots: [],
    unrecognised: 0,
    listing: "ok",
  }
  try {
    const inventory = evidenceInventory(dir)
    out.unrecognised = inventory.unrecognised.length
    for (const [slot, parts] of [...inventory.slots].sort((a, b) => a[0] - b[0])) {
      const entry: Slot = { slot, complete: parts.has("done"), parts: {} }
      for (const part of EVIDENCE_PARTS) {
        const name = parts.get(part)
        // An evidence part is bounded like the record it preserves; the completion marker is tiny.
        if (name)
          entry.parts[part] = readSource(
            join(dir, name),
            part === "registry"
              ? CONTROL_LIMITS[WORKSPACES_FILE]!
              : part === "done"
                ? 1024
                : CONTROL_LIMITS[REGISTRY_MARK_FILE]!,
          )
      }
      out.slots.push(entry)
    }
  } catch {
    out.listing = "unreadable"
  }
  return out
}

/** Whether every source's exact bytes are established (absent is established; unreadable and oversized are not). */
function established(set: ExactSet): "ok" | "unreadable" | "oversized" {
  const all: Source[] = [set.identity, set.registry, set.mark, set.pending, set.journal, set.receipt]
  for (const slot of set.slots) all.push(...(Object.values(slot.parts) as Source[]))
  if (set.listing !== "ok" || all.some((s) => s.state === "unreadable")) return "unreadable"
  if (all.some((s) => s.state === "oversized")) return "oversized"
  return "ok"
}

// ------------------------------------------------------------------ the two records

function parseJournal(bytes: Buffer): Journal | null {
  try {
    const v: unknown = JSON.parse(bytes.toString("utf8"))
    if (!isRecord(v) || !isRecord(v["sources"]) || !isRecord(v["target"])) return null
    const keys = [
      "schema_version",
      "service_id",
      "operation",
      "purpose",
      "incarnation",
      "generation",
      "phase",
      "slot",
      "at",
      "sources",
      "set",
      "target",
      "done",
    ]
    if (Object.keys(v).length !== keys.length || !keys.every((k) => k in v)) return null
    const s = v["sources"]
    const t = v["target"]
    const digest = (x: unknown) => x === null || (typeof x === "string" && HEX64.test(x))
    if (
      v["schema_version"] !== 1 ||
      typeof v["service_id"] !== "string" ||
      !HEX32.test(v["service_id"]) ||
      typeof v["operation"] !== "string" ||
      !HEX32.test(v["operation"]) ||
      !["initialize", "reopen", "recover", "adopt_legacy"].includes(v["purpose"] as string) ||
      typeof v["incarnation"] !== "string" ||
      !HEX32.test(v["incarnation"]) ||
      !count(v["generation"]) ||
      !PHASES.includes(v["phase"] as Phase) ||
      !(v["slot"] === null || (count(v["slot"], 1) && (v["slot"] as number) <= EVIDENCE_SETS)) ||
      !count(v["at"]) ||
      Object.keys(s).length !== 3 ||
      !PARTS.every((p) => digest(s[p])) ||
      typeof v["set"] !== "string" ||
      !HEX64.test(v["set"]) ||
      Object.keys(t).length !== 3 ||
      !count(t["revision"], 1) ||
      typeof t["digest"] !== "string" ||
      !HEX64.test(t["digest"]) ||
      !count(t["size"], 1) ||
      !digest(v["done"]) ||
      // The slot is used exactly when the purpose preserves evidence.
      (v["slot"] === null) === needsArchive(v["purpose"] as ApplyPurpose)
    )
      return null
    return v as unknown as Journal
  } catch {
    return null
  }
}

function parseReceipt(bytes: Buffer): Receipt | null {
  try {
    const v: unknown = JSON.parse(bytes.toString("utf8"))
    if (!isRecord(v)) return null
    const keys = [
      "schema_version",
      "service_id",
      "operation",
      "purpose",
      "outcome",
      "revision",
      "target",
      "slot",
      "set",
      "journal",
      "inventory",
      "incarnation",
    ]
    const withPrior = "prior" in v
    if (Object.keys(v).length !== keys.length + (withPrior ? 1 : 0) || !keys.every((k) => k in v)) return null
    const digestOrNull = (x: unknown) => x === null || (typeof x === "string" && HEX64.test(x))
    if (withPrior && v["prior"] !== null) {
      const p = v["prior"]
      if (
        !isRecord(p) ||
        Object.keys(p).length !== 4 ||
        !count(p["revision"], 1) ||
        typeof p["target"] !== "string" ||
        !HEX64.test(p["target"]) ||
        !(p["slot"] === null || count(p["slot"], 1)) ||
        !digestOrNull(p["inventory"])
      )
        return null
    }
    if (
      v["schema_version"] !== 1 ||
      typeof v["service_id"] !== "string" ||
      !HEX32.test(v["service_id"]) ||
      typeof v["operation"] !== "string" ||
      !HEX32.test(v["operation"]) ||
      !["initialize", "reopen", "recover", "adopt_legacy", "abandon"].includes(v["purpose"] as string) ||
      (v["outcome"] !== "completed" && v["outcome"] !== "abandoned") ||
      !(v["revision"] === null || count(v["revision"], 1)) ||
      !digestOrNull(v["target"]) ||
      !(v["slot"] === null || count(v["slot"], 1)) ||
      typeof v["set"] !== "string" ||
      !HEX64.test(v["set"]) ||
      typeof v["journal"] !== "string" ||
      !HEX64.test(v["journal"]) ||
      !digestOrNull(v["inventory"]) ||
      typeof v["incarnation"] !== "string" ||
      !HEX32.test(v["incarnation"])
    )
      return null
    return v as unknown as Receipt
  } catch {
    return null
  }
}

type JournalRead =
  { kind: "absent" } | { kind: "damaged" } | { kind: "valid"; journal: Journal; sha: string; bytes: Buffer }

function readJournal(dir: string): JournalRead {
  try {
    const bytes = readControl(join(dir, REGISTRY_JOURNAL_FILE), CONTROL_LIMITS[REGISTRY_JOURNAL_FILE]!)
    if (!bytes) return { kind: "absent" }
    const journal = parseJournal(bytes)
    return journal ? { kind: "valid", journal, sha: sha(bytes), bytes } : { kind: "damaged" }
  } catch {
    return { kind: "damaged" }
  }
}

function readReceipt(dir: string): Receipt | null {
  try {
    const bytes = readControl(join(dir, REGISTRY_RECEIPT_FILE), CONTROL_LIMITS[REGISTRY_RECEIPT_FILE]!)
    return bytes ? parseReceipt(bytes) : null
  } catch {
    return null
  }
}

type ReceiptRead = { kind: "absent" } | { kind: "damaged" } | { kind: "valid"; receipt: Receipt; sha: string }

/** The receipt exactly as it is: absent, valid, or damaged (present but not a receipt of this service). */
function readReceiptStrict(dir: string, serviceId: string): ReceiptRead {
  try {
    const bytes = readControl(join(dir, REGISTRY_RECEIPT_FILE), CONTROL_LIMITS[REGISTRY_RECEIPT_FILE]!)
    if (!bytes) return { kind: "absent" }
    const receipt = parseReceipt(bytes)
    return receipt && receipt.service_id === serviceId
      ? { kind: "valid", receipt, sha: sha(bytes) }
      : { kind: "damaged" }
  } catch {
    return { kind: "damaged" }
  }
}

/** Whether a receipt is exactly the receipt of this journal's transition (completed or abandoned). */
function receiptMatches(receipt: Receipt, journal: Journal, journalSha: string): boolean {
  if (receipt.operation !== journal.operation || receipt.set !== journal.set || receipt.journal !== journalSha)
    return false
  if (receipt.slot !== journal.slot) return false
  if (receipt.outcome === "abandoned")
    return (
      receipt.purpose === "abandon" &&
      receipt.revision === null &&
      receipt.target === null &&
      receipt.inventory === null
    )
  return (
    journal.phase === "marked" &&
    receipt.purpose === journal.purpose &&
    receipt.revision === journal.target.revision &&
    receipt.target === journal.target.digest &&
    receipt.inventory === journal.done &&
    receipt.incarnation === journal.incarnation
  )
}

/** Whether the archive a proof refers to is gone or is not the one it recorded. No slot named means nothing to require. */
function evidenceMissing(set: ExactSet, proof: PriorProof | null): boolean {
  if (!proof || proof.slot === null) return false
  const entry = set.slots.find((slot) => slot.slot === proof.slot)
  const done = entry?.parts["done"]
  return !entry || !entry.complete || !done || done.state !== "present" || done.sha256 !== proof.inventory
}

/** A completed evidence slot, checked byte for byte: its marker, its identity and every part and absence it records. */
function slotProblem(dir: string, entry: Slot): string | null {
  const marker = entry.parts["done"]
  if (!marker || marker.state !== "present") return null // not complete: judged as partial elsewhere
  let bytes: Buffer | null
  try {
    bytes = readControl(join(dir, slotName(entry.slot, "done")), 1024)
  } catch {
    return "unreadable"
  }
  if (!bytes || sha(bytes) !== marker.sha256) return "changed"
  try {
    const v: unknown = JSON.parse(bytes.toString("utf8"))
    if (!isRecord(v) || !isRecord(v["parts"])) return "marker"
    const keys = ["schema_version", "operation", "purpose", "slot", "set", "parts"]
    const parts = v["parts"]
    if (
      Object.keys(v).length !== keys.length ||
      !keys.every((k) => k in v) ||
      v["schema_version"] !== 1 ||
      typeof v["operation"] !== "string" ||
      !HEX32.test(v["operation"]) ||
      (v["purpose"] !== "recover" && v["purpose"] !== "adopt_legacy") ||
      v["slot"] !== entry.slot ||
      typeof v["set"] !== "string" ||
      !HEX64.test(v["set"]) ||
      Object.keys(parts).length !== 3
    )
      return "marker"
    for (const part of PARTS) {
      const recorded = parts[part]
      const found = entry.parts[part]
      if (recorded === null) {
        if (found !== undefined) return "inventory"
      } else if (
        typeof recorded !== "string" ||
        !HEX64.test(recorded) ||
        !found ||
        found.state !== "present" ||
        found.sha256 !== recorded
      )
        return "inventory"
    }
    return null
  } catch {
    return "marker"
  }
}

const slotName = (slot: number, part: EvidencePart) => `${REGISTRY_EVIDENCE_PREFIX}${slot}.${part}`

/** The completion marker of an evidence slot: the checked inventory, including which parts were absent. Deterministic. */
function doneText(journal: Journal): string {
  return (
    JSON.stringify({
      schema_version: 1,
      operation: journal.operation,
      purpose: journal.purpose,
      slot: journal.slot,
      set: journal.set,
      parts: journal.sources,
    }) + "\n"
  )
}

/** Why an interruption cannot be finished, or null: the whole recorded transition, proven from what is on disk. */
function proveResume(journal: Journal, set: ExactSet, serviceId: string): string | null {
  if (journal.service_id !== serviceId) return "foreign"
  const cur: Record<Part, string | null | "unestablished"> = {
    registry: sourceSha(set.registry),
    mark: sourceSha(set.mark),
    pending: sourceSha(set.pending),
  }
  if (PARTS.some((p) => cur[p] === "unestablished")) return "unreadable"
  const src = journal.sources
  const tgt = journal.target.digest
  // The new mark is a serialized record of its own: its exact bytes are what the recovery would have written.
  const tgtMark = sha(markText(serviceId, journal.target.digest, journal.target.revision))
  const phaseAt = PHASES.indexOf(journal.phase)
  // The evidence slot, where this purpose has one.
  if (journal.slot !== null) {
    const entry = set.slots.find((s) => s.slot === journal.slot)
    const expectedDone = sha(doneText(journal))
    for (const part of PARTS) {
      const found = entry?.parts[part]
      if (found !== undefined && (found.state !== "present" || found.sha256 !== src[part])) return "evidence_mismatch"
      if (phaseAt >= PHASES.indexOf("archived") && (src[part] === null) === (found !== undefined))
        return "evidence_incomplete"
    }
    const done = entry?.parts["done"]
    if (done !== undefined && (done.state !== "present" || done.sha256 !== expectedDone)) return "evidence_mismatch"
    if (phaseAt >= PHASES.indexOf("archived") && !done) return "evidence_incomplete"
    if (journal.done !== null && journal.done !== expectedDone) return "evidence_mismatch"
  }
  // Evidence that was already there (earlier slots) is ordinary history: it is preserved and is not part of this transition.
  const unchanged = cur.registry === src.registry && cur.mark === src.mark && cur.pending === src.pending
  switch (journal.phase) {
    case "intent":
    case "archived":
      return unchanged ? null : "source_changed"
    case "committing": {
      const pendingOk = cur.pending === src.pending || cur.pending === null
      if (!pendingOk) return "source_changed"
      if (cur.registry === src.registry && cur.mark === src.mark) return null
      return cur.registry === tgt && (cur.mark === src.mark || cur.mark === tgtMark) ? null : "source_changed"
    }
    case "landed":
      return cur.registry === tgt && (cur.mark === src.mark || cur.mark === tgtMark) && cur.pending === null
        ? null
        : "source_changed"
    case "marked":
      return cur.registry === tgt && cur.mark === tgtMark && cur.pending === null ? null : "source_changed"
  }
}

/** No irreversible step: nothing archived, nothing removed or replaced, and no part of a slot on disk. */
function abandonable(journal: Journal, set: ExactSet): boolean {
  if (journal.phase !== "intent") return false
  if (journal.slot !== null && set.slots.some((s) => s.slot === journal.slot)) return false
  return (
    sourceSha(set.registry) === journal.sources.registry &&
    sourceSha(set.mark) === journal.sources.mark &&
    sourceSha(set.pending) === journal.sources.pending
  )
}

export interface RecoveryOptions {
  mono?: () => number
  /** Wall time recorded in the journal and the audit trail. */
  now?: () => number
  /**
   * TEST ONLY, on an isolated harness: called after each durable step of an apply, so a test can end the process there. It
   * is not reachable from a request, a service option, the CLI or the environment.
   */
  failpoint?: (step: string) => void
}

export class RegistryRecovery implements RegistryPort {
  private busy = false
  /** The only decision this owner has outstanding: the latest review replaces all earlier ones, on every connection. */
  private current: Decision | null = null
  private lastObserved: string | null = null
  private readonly mono: () => number
  private readonly now: () => number
  private readonly failpoint: ((step: string) => void) | undefined

  constructor(
    private readonly registry: WorkspaceRegistry,
    private readonly dir: string,
    private readonly serviceId: string,
    private readonly incarnation: string,
    options: RecoveryOptions = {},
  ) {
    this.mono = options.mono ?? (() => performance.now())
    this.now = options.now ?? Date.now
    this.failpoint = options.failpoint
  }

  /** Runs one request with the re-entry guard; the proof of a live context is checked first, then cleared by its owner. */
  private scoped<T>(context: RecoveryContext, run: () => T): T {
    if (!isLiveOperatorScope(context) || context.role !== "operator")
      return refuse("operator", "This request did not come from a live operator connection.")
    if (this.busy) return refuse("scope", "A registry request is already being handled.")
    this.busy = true
    try {
      return run()
    } finally {
      this.busy = false
    }
  }

  review(context: RecoveryContext): unknown {
    return this.scoped(context, () => this.assess(context))
  }

  recover(context: RecoveryContext, input: Record<string, unknown>): unknown {
    return this.scoped(context, () => this.decide(context, input))
  }

  /**
   * The context must be a live one (proved above), an operator on this service, generation and incarnation, over a held,
   * integrated registry on this very directory; anything mixed or stale yields no review and no decision. Returns the
   * digest of the identity record that was checked, so an assessment is bound to exactly that identity.
   *
   * Any refusal is also a discontinuity of what was observed: the outstanding decision is retired for good, and the next
   * review reports a change even when identical bytes come back.
   */
  private verified(context: RecoveryContext, requireHeld = true): string {
    try {
      return this.binding(context, requireHeld)
    } catch (error) {
      this.current = null
      this.lastObserved = "discontinuity"
      throw error
    }
  }

  private binding(context: RecoveryContext, requireHeld: boolean): string {
    const binding = this.registry.binding()
    const before = readSource(join(this.dir, STATE_FILE), CONTROL_LIMITS[STATE_FILE]!)
    const identity = readState(this.dir)
    const after = readSource(join(this.dir, STATE_FILE), CONTROL_LIMITS[STATE_FILE]!)
    if (
      !binding.integrated ||
      (requireHeld && this.registry.heldReason() === null) ||
      binding.dir !== this.dir ||
      binding.serviceId !== this.serviceId ||
      context.service_id !== this.serviceId ||
      context.incarnation !== this.incarnation ||
      before.state !== "present" ||
      after.state !== "present" ||
      before.sha256 !== after.sha256 ||
      identity === "missing" ||
      identity === "malformed" ||
      identity.service_id !== this.serviceId ||
      identity.generation !== context.generation
    )
      return refuse("binding", "No decision is available for this binding.")
    return before.sha256
  }

  /**
   * The exact set, read twice around the registry's own judgement. A set that changes between the reads is looked at again,
   * a few times; one that never settles is reported as unstable with the facts derived from it withheld, so a summary never
   * mixes two moments. The digest covers exactly the set that is reported.
   */
  private observe() {
    let second = exactSet(this.dir)
    let view = this.registry.inspect()
    let journal: JournalRead = readJournal(this.dir)
    let receipt: ReceiptRead = readReceiptStrict(this.dir, this.serviceId)
    for (let attempt = 0; attempt < 3; attempt++) {
      const first = exactSet(this.dir)
      view = this.registry.inspect()
      journal = readJournal(this.dir)
      receipt = readReceiptStrict(this.dir, this.serviceId)
      second = exactSet(this.dir)
      const journalSha = journal.kind === "valid" ? journal.sha : null
      const agrees =
        second.journal.state === "present" ? second.journal.sha256 === journalSha : journal.kind !== "valid"
      const receiptAgrees =
        second.receipt.state === "present"
          ? receipt.kind === "valid"
            ? second.receipt.sha256 === receipt.sha
            : receipt.kind === "damaged"
          : receipt.kind === "absent"
      if (JSON.stringify(first) === JSON.stringify(second) && agrees && receiptAgrees) {
        const key = JSON.stringify([second, view.classification, view.reason ?? null, view.revision])
        return {
          set: second,
          view,
          journal,
          receipt,
          stable: true,
          digest: sha(key + "|" + this.serviceId + "|" + this.incarnation),
        }
      }
    }
    const unsettled = {
      classification: "untrusted" as const,
      reason: "changed_during_assessment",
      revision: null,
      counts: null,
    }
    const key = JSON.stringify([second, "unstable"])
    return {
      set: second,
      view: unsettled,
      journal: { kind: "damaged" } as JournalRead,
      receipt: { kind: "damaged" } as ReceiptRead,
      stable: false,
      digest: sha(key + "|" + this.serviceId + "|" + this.incarnation),
    }
  }

  private identityIs(observed: ReturnType<RegistryRecovery["observe"]>, digest: string): boolean {
    return observed.set.identity.state === "present" && observed.set.identity.sha256 === digest
  }

  /**
   * Remembers what was last observed. A different set invalidates every earlier decision for good: returning to the
   * earlier bytes later does not make one usable again.
   */
  private note(digest: string): boolean {
    const changed = this.lastObserved !== null && this.lastObserved !== digest
    if (changed) this.current = null
    this.lastObserved = digest
    return changed
  }

  private reportDiscontinuity(): boolean {
    this.lastObserved = "discontinuity"
    return true
  }

  private plan(observed: ReturnType<RegistryRecovery["observe"]>, identityBound = true) {
    const { set, view, stable, journal, receipt } = observed
    const used = set.slots.length
    const full = used >= EVIDENCE_SETS
    const noEvidence = used === 0 && set.unrecognised === 0
    const noStore = set.registry.state === "absent" && set.mark.state === "absent" && set.pending.state === "absent"
    const interrupted = set.journal.state !== "absent"
    // Reliable local evidence already present: a valid, completed receipt of this service names a revision that has been
    // reached and the exact registry that was committed there. It is never ignored, and never undone.
    const known = proofOf(receipt.kind === "valid" ? receipt.receipt : null)
    const found = view.revision ?? 0
    const rollback =
      known !== null &&
      known.revision !== null &&
      (found < known.revision || (found === known.revision && sourceSha(set.registry) !== known.target))
    const classification = !(set.identity.state === "present")
      ? "identity_unavailable"
      : interrupted
        ? "interrupted"
        : noStore && noEvidence && view.classification === "none" && !rollback
          ? "no_records"
          : view.classification === "legacy"
            ? "adopt_legacy"
            : view.classification === "current" || view.classification === "unused"
              ? "unconfirmed_current"
              : "unproved"
    let purposes: Purpose[] =
      classification === "no_records"
        ? ["initialize"]
        : classification === "adopt_legacy"
          ? ["adopt_legacy"]
          : classification === "unconfirmed_current"
            ? // A known rollback is not routine: only an adjudicated recovery, which preserves what is found first.
              rollback
              ? ["recover"]
              : ["reopen", "recover"]
            : classification === "unproved" || (classification !== "interrupted" && rollback)
              ? ["recover"]
              : []
    let proof: string | null = null
    if (classification === "interrupted" && journal.kind === "valid") {
      const own =
        receipt.kind === "valid" && receipt.receipt.operation === journal.journal.operation ? receipt.receipt : null
      if (own) {
        // Its own receipt exists: only the cleanup of the journal is left, and only if the receipt is exactly this
        // transition's. Nothing is applied again and nothing is released; anything else is a conflict, kept as it is.
        const matches = receiptMatches(own, journal.journal, journal.sha)
        proof = !matches
          ? "receipt_conflict"
          : own.outcome === "abandoned"
            ? abandonable(journal.journal, set)
              ? null
              : "abandoned_changed"
            : proveResume(journal.journal, set, this.serviceId)
        if (proof === null) purposes = ["cleanup"]
      } else {
        proof = proveResume(journal.journal, set, this.serviceId)
        if (proof === null) purposes = abandonable(journal.journal, set) ? ["resume", "abandon"] : ["resume"]
      }
    }
    const archiveBlocked = full && purposes.some((p) => p === "recover" || p === "adopt_legacy")
    if (full) purposes = purposes.filter((p) => p !== "recover" && p !== "adopt_legacy")
    const partial = set.slots.filter(
      (slot) => !slot.complete && !(journal.kind === "valid" && journal.journal.slot === slot.slot),
    )
    const bytes = established(set)
    // The archive the current receipt still refers to must be there, complete, and be the one it recorded. This holds in an
    // interruption too: an unfinished transition is resumed only while what the last completed one points to is intact.
    // (Slots that nothing refers to any more are history; they are never required.)
    const receiptEvidenceMissing = evidenceMissing(set, known)
    const damagedSlot = set.slots.some(
      (slot) =>
        !(journal.kind === "valid" && journal.journal.slot === slot.slot) && slotProblem(this.dir, slot) !== null,
    )
    const ineligible: string | null =
      classification === "identity_unavailable"
        ? "identity"
        : bytes !== "ok"
          ? bytes
          : !identityBound
            ? "identity_changed"
            : !stable
              ? "unstable"
              : set.unrecognised > 0
                ? "unrecognised_evidence"
                : interrupted && journal.kind !== "valid"
                  ? "journal_damaged"
                  : receipt.kind === "damaged"
                    ? "receipt_damaged"
                    : receiptEvidenceMissing
                      ? "receipt_evidence_missing"
                      : damagedSlot
                        ? "evidence_damaged"
                        : partial.length > 0
                          ? "partial_evidence"
                          : proof !== null
                            ? proof === "receipt_conflict"
                              ? "receipt_conflict"
                              : "journal_unproven"
                            : purposes.length === 0
                              ? archiveBlocked
                                ? "evidence_full"
                                : "none"
                              : null
    return { classification, purposes: ineligible === null ? purposes : [], ineligible, used, proof }
  }

  /**
   * A bounded, typed, content-free summary of what was found, and the single-use decision that can act on it (if any).
   * The latest review replaces every earlier decision of this owner, whichever connection made it.
   */
  private assess(context: RecoveryContext): unknown {
    const checked = this.verified(context)
    const observed = this.observe()
    // The identity checked before the observation must be the one inside it, and still the one afterwards.
    const bound = this.verified(context) === checked && this.identityIs(observed, checked)
    const { set, view } = observed
    const { classification, purposes, ineligible, used } = this.plan(observed, bound)
    const changed = this.note(observed.digest) || (!bound && this.reportDiscontinuity())
    this.current = null
    let decision: string | null = null
    let operation: string | null = null
    if (ineligible === null) {
      decision = randomBytes(16).toString("hex")
      // A resumed or abandoned transition keeps its own operation; everything else gets a fresh one, issued here.
      operation =
        observed.journal.kind === "valid" && purposes.some((p) => p === "resume" || p === "abandon" || p === "cleanup")
          ? observed.journal.journal.operation
          : randomBytes(16).toString("hex")
      this.current = {
        id: decision,
        operation,
        set: observed.digest,
        purposes,
        context,
        expires: this.mono() + DECISION_TTL_MS,
        used: false,
      }
    }
    const display = (source: Source) => ({
      state: source.state,
      digest: short(source),
      size: source.state === "present" ? source.size : null,
    })
    const receipt = observed.receipt.kind === "valid" ? observed.receipt.receipt : null
    return {
      held: this.registry.heldReason(),
      continuity: "unproved",
      classification,
      cause: view.reason ?? null,
      purposes,
      revision: view.revision,
      counts: view.counts,
      sources: {
        identity: display(set.identity),
        registry: display(set.registry),
        mark: display(set.mark),
        intent: display(set.pending),
        journal: display(set.journal),
      },
      interruption:
        observed.journal.kind === "valid"
          ? { phase: observed.journal.journal.phase, purpose: observed.journal.journal.purpose }
          : null,
      last_receipt: receipt ? { outcome: receipt.outcome, purpose: receipt.purpose } : null,
      evidence: {
        sets: used,
        capacity: EVIDENCE_SETS,
        full: used >= EVIDENCE_SETS,
        partial: set.slots.filter((slot) => !slot.complete).length,
        unrecognised: set.unrecognised,
      },
      set: observed.digest.slice(0, 12),
      changed_since_last_review: changed,
      eligible: ineligible === null,
      ineligible,
      decision,
      operation_id: operation,
      expires_in_ms: decision ? DECISION_TTL_MS : null,
      applied: false,
    }
  }

  // ------------------------------------------------------------------ the recovery itself

  private step(name: string): void {
    this.failpoint?.(name)
  }

  private saveJournal(journal: Journal, phase: Phase): Journal {
    const next: Journal = { ...journal, phase }
    const text = JSON.stringify(next) + "\n"
    if (Buffer.byteLength(text) > CONTROL_LIMITS[REGISTRY_JOURNAL_FILE]!)
      throw new RegistryError("limit", "The recovery journal would exceed its bound.")
    writePrivateFile(join(this.dir, REGISTRY_JOURNAL_FILE), text)
    return next
  }

  /** Exclusive, verified copies of every part found, then the completion marker, last. Returns the marker's digest. */
  private archive(journal: Journal): string {
    const slot = journal.slot!
    for (const part of PARTS) {
      const expected = journal.sources[part]
      const path = join(this.dir, FILES[part])
      const limit = CONTROL_LIMITS[FILES[part]]!
      const bytes = readControl(path, limit)
      if (expected === null) {
        if (bytes !== null) throw new RegistryError("conflict", "A record appeared that was not reviewed.")
        continue
      }
      if (!bytes || sha(bytes) !== expected) throw new RegistryError("conflict", "A record is not the one reviewed.")
      const target = join(this.dir, slotName(slot, part))
      const existing = readControl(target, limit)
      if (existing === null) {
        if (!createPrivateFile(target, bytes)) throw new RegistryError("conflict", "An evidence part already exists.")
        this.step(`archive-${part}`)
      } else if (sha(existing) !== expected) {
        throw new RegistryError("conflict", "An evidence part exists with other bytes. It was not overwritten.")
      }
      const copy = readControl(target, limit)
      if (!copy || sha(copy) !== expected) throw new RegistryError("uncertain", "An evidence copy did not verify.")
    }
    const marker = doneText(journal)
    const markerPath = join(this.dir, slotName(slot, "done"))
    const existing = readControl(markerPath, 1024)
    if (existing === null) {
      if (!createPrivateFile(markerPath, marker)) throw new RegistryError("conflict", "The marker already exists.")
    } else if (existing.toString("utf8") !== marker) {
      throw new RegistryError("conflict", "An evidence marker exists with other content. It was not overwritten.")
    }
    this.step("archive-done")
    return sha(marker)
  }

  /** The exact new epoch: the stored one if it already landed, else a deterministic rebuild that must match the journal. */
  private targetPlan(writer: EpochWriter, journal: Journal): EpochPlan {
    const stored = writer.base()
    const storedSha = stored ? sha(stored) : null
    if (stored && storedSha === journal.target.digest)
      return {
        payload: stored.toString("utf8"),
        digest: journal.target.digest,
        revision: journal.target.revision,
        size: stored.length,
        baseDigest: journal.sources.registry,
        workspaces: 0,
      }
    if (storedSha !== journal.sources.registry)
      throw new RegistryError("conflict", "The stored registry is neither the one reviewed nor the new epoch.")
    const plan = writer.plan({
      purpose: journal.purpose,
      operation: journal.operation,
      at: journal.at,
      slot: journal.slot,
      keep: journal.purpose !== "initialize",
      revision: journal.target.revision,
    })
    if (plan.digest !== journal.target.digest)
      throw new RegistryError("conflict", "The new epoch cannot be rebuilt exactly as recorded.")
    return plan
  }

  /** Carries a journal from whatever phase it is in to a finished, released epoch. Every step is idempotent. */
  private execute(writer: EpochWriter, start: Journal): Receipt {
    let journal = start
    if (journal.phase === "intent") {
      const done = needsArchive(journal.purpose) ? this.archive(journal) : null
      journal = this.saveJournal({ ...journal, done }, "archived")
      this.step("journal-archived")
    }
    if (journal.phase === "archived") {
      journal = this.saveJournal(journal, "committing") // before the first irreversible change to the live set
      this.step("journal-committing")
    }
    let plan: EpochPlan | null = null
    if (journal.phase === "committing") {
      plan = this.targetPlan(writer, journal)
      writer.removePending()
      this.step("pending-removed")
      const stored = writer.base()
      if (!stored || sha(stored) !== plan.digest) {
        writer.writeRegistry(plan)
        this.step("registry-written")
      }
      journal = this.saveJournal(journal, "landed")
      this.step("journal-landed")
    }
    if (journal.phase === "landed") {
      plan = this.targetPlan(writer, journal)
      writer.writeMark(plan)
      this.step("mark-written")
      journal = this.saveJournal(journal, "marked")
      this.step("journal-marked")
    }
    plan = plan ?? this.targetPlan(writer, journal)
    const journalBytes = readControl(join(this.dir, REGISTRY_JOURNAL_FILE), CONTROL_LIMITS[REGISTRY_JOURNAL_FILE]!)
    const receipt: Receipt = {
      schema_version: 1,
      service_id: this.serviceId,
      operation: journal.operation,
      purpose: journal.purpose,
      outcome: "completed",
      revision: journal.target.revision,
      target: journal.target.digest,
      slot: journal.slot,
      set: journal.set,
      journal: sha(journalBytes ?? Buffer.alloc(0)),
      inventory: journal.done,
      // The owner whose request began the transition, so the receipt is the same whichever owner finishes it.
      incarnation: journal.incarnation,
      prior: null,
    }
    writePrivateFile(join(this.dir, REGISTRY_RECEIPT_FILE), JSON.stringify(receipt) + "\n")
    this.step("receipt-written")
    // Only now, with the receipt written and the new epoch proven to be what was committed, is the hold lifted.
    writer.release(plan)
    this.step("released")
    rmSync(join(this.dir, REGISTRY_JOURNAL_FILE), { force: true })
    this.step("journal-removed")
    return receipt
  }

  /**
   * The authority check and the apply. The decision is verified against the exact set again, immediately before the first
   * effect, and used once; replaying an operation answers with its exact prior receipt and changes nothing.
   */
  private decide(context: RecoveryContext, input: Record<string, unknown>): unknown {
    const id = input["decision"]
    const purpose = input["purpose"]
    const operation = input["operation_id"]
    if (
      typeof id !== "string" ||
      !HEX32.test(id) ||
      typeof purpose !== "string" ||
      typeof operation !== "string" ||
      !HEX32.test(operation)
    )
      return refuse("decision", "A decision, a purpose and its operation_id are required.")
    // A replay answers with the exact prior receipt only. It never applies anything and never releases an owner.
    const prior = readReceipt(this.dir)
    if (prior && prior.operation === operation && readJournal(this.dir).kind === "absent") {
      this.verified(context, false)
      // A reply is a statement about a transition and its archive: with the archive it refers to gone, it says nothing.
      const set = exactSet(this.dir)
      const proof = proofOf(prior)
      const entry = proof && proof.slot !== null ? set.slots.find((slot) => slot.slot === proof.slot) : undefined
      if (evidenceMissing(set, proof) || (entry && slotProblem(this.dir, entry) !== null))
        return refuse("evidence", "The archive that receipt refers to is missing or damaged. Nothing is reported.")
      return {
        applied: false,
        replayed: true,
        released: this.registry.heldReason() === null,
        receipt: this.show(prior),
      }
    }
    const checked = this.verified(context)
    const decision = this.current
    if (!decision || decision.id !== id) return refuse("unknown", "That decision is not known here.")
    if (decision.used) return refuse("used", "That decision was already used.")
    if (this.mono() >= decision.expires) {
      this.current = null
      return refuse("expired", "That decision has expired. Review again.")
    }
    const bound = decision.context
    if (
      bound.session !== context.session ||
      bound.order !== context.order ||
      bound.incarnation !== context.incarnation ||
      bound.generation !== context.generation ||
      bound.service_id !== context.service_id
    )
      return refuse("session", "That decision belongs to another session.")
    if (decision.operation !== operation) return refuse("operation", "That is not the operation this review issued.")
    const observed = this.observe()
    const identityBound = this.verified(context) === checked && this.identityIs(observed, checked)
    const changed = this.note(observed.digest)
    const fresh = this.plan(observed)
    if (!identityBound || changed || fresh.ineligible !== null || observed.digest !== decision.set) {
      this.current = null // gone for good: the earlier bytes coming back do not revive it
      return refuse("stale", "What was found has changed since it was reviewed. Review again.")
    }
    if (!(decision.purposes as string[]).includes(purpose))
      return refuse("purpose", "That purpose is not one this review offers.")
    return this.apply(context, purpose as Purpose, decision, observed)
  }

  private show(receipt: Receipt) {
    return {
      operation_id: receipt.operation,
      purpose: receipt.purpose,
      outcome: receipt.outcome,
      revision: receipt.revision,
      slot: receipt.slot,
      target: receipt.target ? receipt.target.slice(0, 12) : null,
    }
  }

  private apply(
    context: RecoveryContext,
    purpose: Purpose,
    decision: Decision,
    observed: ReturnType<RegistryRecovery["observe"]>,
  ): unknown {
    try {
      const result = this.registry.withEpoch(context, context.generation, (writer) => {
        const found = observed.journal
        if (purpose === "cleanup") {
          // Only the journal goes. The receipt is checked to be exactly this transition's and is left byte for byte as it is;
          // nothing is applied again and no owner is released by an old receipt.
          if (found.kind !== "valid" || observed.receipt.kind !== "valid")
            throw new RegistryError("conflict", "There is no finished transition to clean up.")
          if (!receiptMatches(observed.receipt.receipt, found.journal, found.sha))
            throw new RegistryError("conflict", "The receipt is not this transition's.")
          decision.used = true
          rmSync(join(this.dir, REGISTRY_JOURNAL_FILE), { force: true })
          this.step("journal-removed")
          return { receipt: observed.receipt.receipt, released: false, cleaned: true }
        }
        if (purpose === "abandon") {
          if (found.kind !== "valid" || !abandonable(found.journal, observed.set))
            throw new RegistryError("conflict", "That recovery has taken an irreversible step.")
          decision.used = true
          const receipt: Receipt = {
            schema_version: 1,
            service_id: this.serviceId,
            operation: found.journal.operation,
            purpose: "abandon",
            outcome: "abandoned",
            revision: null,
            target: null,
            slot: found.journal.slot,
            set: found.journal.set,
            journal: found.sha,
            inventory: null,
            incarnation: context.incarnation,
            // How far the store had really got is not forgotten by abandoning an attempt on it.
            prior: proofOf(observed.receipt.kind === "valid" ? observed.receipt.receipt : null),
          }
          writePrivateFile(join(this.dir, REGISTRY_RECEIPT_FILE), JSON.stringify(receipt) + "\n")
          this.step("receipt-written")
          rmSync(join(this.dir, REGISTRY_JOURNAL_FILE), { force: true })
          this.step("journal-removed")
          return { receipt, released: false, cleaned: false }
        }
        if (purpose === "resume") {
          if (found.kind !== "valid") throw new RegistryError("conflict", "There is no recovery to resume.")
          // The whole recorded transition is proven again against the exact set, and the plan rebuilt, before any effect.
          if (proveResume(found.journal, observed.set, this.serviceId) !== null)
            throw new RegistryError("conflict", "The recorded transition cannot be proven.")
          this.targetPlan(writer, found.journal)
          decision.used = true
          return { receipt: this.execute(writer, found.journal), released: true, cleaned: false }
        }
        // A new transition. Everything that can be refused (bounds, capacity) is refused before the journal exists.
        const slot = needsArchive(purpose) ? this.freeSlot(observed.set) : null
        const at = this.now()
        const knownRevision =
          proofOf(observed.receipt.kind === "valid" ? observed.receipt.receipt : null)?.revision ?? 0
        const epoch = writer.plan({
          purpose,
          operation: decision.operation,
          at,
          slot,
          keep: purpose !== "initialize",
          floor: knownRevision,
        })
        const journal: Journal = {
          schema_version: 1,
          service_id: this.serviceId,
          operation: decision.operation,
          purpose,
          incarnation: context.incarnation,
          generation: context.generation,
          phase: "intent",
          slot,
          at,
          sources: {
            registry: sourceSha(observed.set.registry) as string | null,
            mark: sourceSha(observed.set.mark) as string | null,
            pending: sourceSha(observed.set.pending) as string | null,
          },
          set: observed.digest,
          target: { revision: epoch.revision, digest: epoch.digest, size: epoch.size },
          done: null,
        }
        const text = JSON.stringify(journal) + "\n"
        if (Buffer.byteLength(text) > CONTROL_LIMITS[REGISTRY_JOURNAL_FILE]!)
          throw new RegistryError("limit", "The recovery journal would exceed its bound.")
        decision.used = true
        if (!createPrivateFile(join(this.dir, REGISTRY_JOURNAL_FILE), text))
          throw new RegistryError("conflict", "A recovery journal already exists.")
        this.step("journal-created")
        return { receipt: this.execute(writer, journal), released: true, cleaned: false }
      })
      this.current = null
      this.lastObserved = null
      return {
        applied: !result.cleaned,
        ...(result.cleaned ? { cleaned: true } : {}),
        released: result.released,
        purpose,
        receipt: this.show(result.receipt),
      }
    } catch (error) {
      if (error instanceof ServiceError) throw error
      this.current = null
      this.lastObserved = "discontinuity"
      const released = this.registry.heldReason() === null
      const receipt = readReceipt(this.dir)
      // The new epoch was proven and the owner released; only the cleanup of the journal is left (a new owner finishes it
      // under a fresh review). The answer reflects what actually happened.
      if (released && receipt && receipt.operation === decision.operation)
        return { applied: true, released: true, cleanup: "pending", purpose, receipt: this.show(receipt) }
      throw new ServiceError("principal_refused", "The recovery did not finish. Review again.", {
        reason: error instanceof RegistryError ? error.code : "interrupted",
        held: !released,
      })
    }
  }

  /** The lowest evidence slot with no part at all; none free means the archive is full. */
  private freeSlot(set: ExactSet): number {
    const taken = new Set(set.slots.map((slot) => slot.slot))
    for (let slot = 1; slot <= EVIDENCE_SETS; slot++) if (!taken.has(slot)) return slot
    throw new RegistryError("limit", "The evidence archive is full.")
  }
}
