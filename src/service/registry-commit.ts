/**
 * What was last committed to the workspace registry, kept apart from it (OC21-A44).
 *
 * The registry file describes itself only: a service id and a revision. A copy of an older registry put back over the
 * live one is therefore a perfectly valid document, and brings back whatever the newer one had removed (a revoked
 * grant) and lets old operations apply again. These two small records say what the service itself last committed:
 *
 *  - the MARK: the service id, the revision and the digest of the exact registry bytes of the last completed commit;
 *  - the PENDING intent: written before a commit replaces the registry, naming the revision it starts from (and the
 *    digest it must still be), the revision it makes and the digest of what it will write.
 *
 * A commit is: write the intent, replace the registry, write the mark, remove the intent. Nothing here ever decides
 * from a prose message or a timestamp, holds a path, a secret or any registry content, or repairs anything by itself:
 * judging is a pure function of what is on disk, and only the elected writer, under its fence, completes a transition
 * that can be completed without any doubt. Everything else is refused and left exactly as it is.
 *
 * Limit, by construction: a mark and a registry that are put back TOGETHER as one coherent older pair, or a loss of the
 * whole set of records, cannot be told from a service that never went further, and the service generation does not
 * change that. Only a record kept outside this folder could.
 */
import { createHash } from "node:crypto"
import { readControl, REGISTRY_MARK_FILE, REGISTRY_PENDING_FILE, CONTROL_LIMITS } from "./state.js"
import { join } from "node:path"
import { ServiceError } from "./protocol.js"

export { REGISTRY_MARK_FILE, REGISTRY_PENDING_FILE }

const HEX32 = /^[0-9a-f]{32}$/
const HEX64 = /^[0-9a-f]{64}$/

export interface Mark {
  schema_version: 1
  service_id: string
  revision: number
  digest: string
}
export interface Pending {
  schema_version: 1
  service_id: string
  from_revision: number
  to_revision: number
  /** The digest the registry must still have for this intent to start; null for the very first commit. */
  base_digest: string | null
  new_digest: string
}

/** Why a store is not trusted. A typed value: nothing parses prose. */
export type StoreReason =
  | "legacy"
  | "stale"
  | "conflict"
  | "absent"
  | "identity"
  | "damaged"
  /** An integrated owner has not been given an explicit first initialization or recovery yet. */
  | "unconfirmed"
  /** What this owner last read or wrote changed without it: nothing proves the change is legitimate. */
  | "changed"

export const sha256 = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex")

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const exactly = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && keys.every((key) => key in value)
const revision = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0

/** The serialized mark of a commit. Pure: the same inputs always give the same bytes. Used by the registry and by tests. */
export function registryMark(serviceId: string, registryBytes: Buffer | string, atRevision: number): string {
  return markText(serviceId, sha256(registryBytes), atRevision)
}

/** The same record from the registry's digest: a recovery proves the mark it expects as a record of its own. */
export function markText(serviceId: string, registryDigest: string, atRevision: number): string {
  const mark: Mark = { schema_version: 1, service_id: serviceId, revision: atRevision, digest: registryDigest }
  return JSON.stringify(mark) + "\n"
}

/** The serialized intent of a commit from `from` (whose registry bytes are `base`, or null for the first) to `to`. */
export function registryPending(
  serviceId: string,
  from: number,
  base: Buffer | string | null,
  to: number,
  newBytes: Buffer | string,
): string {
  const pending: Pending = {
    schema_version: 1,
    service_id: serviceId,
    from_revision: from,
    to_revision: to,
    base_digest: base === null ? null : sha256(base),
    new_digest: sha256(newBytes),
  }
  return JSON.stringify(pending) + "\n"
}

function parseMark(bytes: Buffer): Mark | "damaged" {
  try {
    const value: unknown = JSON.parse(bytes.toString("utf8"))
    if (
      isRecord(value) &&
      exactly(value, ["schema_version", "service_id", "revision", "digest"]) &&
      value["schema_version"] === 1 &&
      typeof value["service_id"] === "string" &&
      HEX32.test(value["service_id"]) &&
      revision(value["revision"]) &&
      (value["revision"] as number) >= 1 &&
      typeof value["digest"] === "string" &&
      HEX64.test(value["digest"])
    )
      return value as unknown as Mark
  } catch {
    /* damaged */
  }
  return "damaged"
}

function parsePending(bytes: Buffer): Pending | "damaged" {
  try {
    const value: unknown = JSON.parse(bytes.toString("utf8"))
    if (
      isRecord(value) &&
      exactly(value, ["schema_version", "service_id", "from_revision", "to_revision", "base_digest", "new_digest"]) &&
      value["schema_version"] === 1 &&
      typeof value["service_id"] === "string" &&
      HEX32.test(value["service_id"]) &&
      revision(value["from_revision"]) &&
      revision(value["to_revision"]) &&
      value["to_revision"] === (value["from_revision"] as number) + 1 && // a commit makes exactly the next revision
      (value["base_digest"] === null ||
        (typeof value["base_digest"] === "string" && HEX64.test(value["base_digest"]))) &&
      // Only the first commit has no base, and only it has none.
      (value["base_digest"] === null) === (value["from_revision"] === 0) &&
      typeof value["new_digest"] === "string" &&
      HEX64.test(value["new_digest"])
    )
      return value as unknown as Pending
  } catch {
    /* damaged */
  }
  return "damaged"
}

export interface CommitRecords {
  mark: Mark | null | "damaged"
  pending: Pending | null | "damaged"
}

/** Read both records: private, ordinary, bounded files only. An oversize, linked or odd one is damaged, never read. */
export function readCommitRecords(dir: string): CommitRecords {
  const read = <T>(name: string, parse: (bytes: Buffer) => T | "damaged"): T | null | "damaged" => {
    try {
      const bytes = readControl(join(dir, name), CONTROL_LIMITS[name]!)
      return bytes === null ? null : parse(bytes)
    } catch (error) {
      // A file that changed while it was read is looked at again by the caller; anything else is not trusted.
      if (error instanceof ServiceError && error.code === "unavailable") throw error
      return "damaged"
    }
  }
  return { mark: read(REGISTRY_MARK_FILE, parseMark), pending: read(REGISTRY_PENDING_FILE, parsePending) }
}

/** What is known about the registry file itself, from bytes already read and validated. */
export interface RegistryFacts {
  revision: number
  digest: string
}

export type Judgement =
  /** Nothing has ever been committed (or the first commit never landed). */
  | { state: "unused"; discard_pending: boolean }
  /** The registry is exactly the last committed one. `discard_pending`: a finished intent is still lying there. */
  | { state: "current"; discard_pending: boolean }
  /** An intent's registry landed but its mark did not: complete the mark (writer only). */
  | { state: "landed"; pending: Pending }
  /** An intent never replaced the registry: it can be discarded (writer only). */
  | { state: "unlanded" }
  | { state: "untrusted"; reason: StoreReason }

/**
 * Judge the store. Pure and passive. `registry` is null when there is no registry file. Refusals are decided here and
 * never repaired here; a transition is only ever reported as `landed` or `unlanded` when it is unequivocal against BOTH
 * the exact registry and the committed mark.
 */
export function judgeStore(serviceId: string, registry: RegistryFacts | null, records: CommitRecords): Judgement {
  const { mark, pending } = records
  if (mark === "damaged" || pending === "damaged") return { state: "untrusted", reason: "damaged" }
  if ((mark && mark.service_id !== serviceId) || (pending && pending.service_id !== serviceId))
    return { state: "untrusted", reason: "identity" }
  const untrusted = (reason: StoreReason): Judgement => ({ state: "untrusted", reason })

  if (!mark) {
    if (!registry) {
      // Nothing committed, and no registry. An intent here is a first commit that never landed.
      if (!pending) return { state: "unused", discard_pending: false }
      return pending.from_revision === 0 && pending.base_digest === null
        ? { state: "unused", discard_pending: true }
        : untrusted("absent")
    }
    // A registry with no mark. Only the first commit, caught between its registry and its mark, is explained by that.
    if (!pending) return untrusted("legacy")
    return pending.from_revision === 0 &&
      pending.base_digest === null &&
      pending.to_revision === registry.revision &&
      pending.new_digest === registry.digest
      ? { state: "landed", pending }
      : untrusted("conflict")
  }

  // A mark exists: something was committed, so a missing registry is lost authority, never an empty one.
  if (!registry) return untrusted("absent")

  if (pending) {
    const fromMark = pending.from_revision === mark.revision && pending.base_digest === mark.digest
    if (fromMark) {
      if (registry.revision === pending.to_revision && registry.digest === pending.new_digest)
        return { state: "landed", pending }
      if (registry.revision === mark.revision && registry.digest === mark.digest) return { state: "unlanded" }
      return untrusted("conflict")
    }
    // The mark already moved on to this very intent's result: only the intent's removal was left to do.
    if (pending.to_revision === mark.revision && pending.new_digest === mark.digest) {
      if (registry.revision === mark.revision && registry.digest === mark.digest)
        return { state: "current", discard_pending: true }
    }
    // Any other intent is stale or foreign to this mark: it never downgrades a newer mark nor completes a different
    // transition, and it is kept as evidence.
    return untrusted("conflict")
  }

  if (registry.revision < mark.revision) return untrusted("stale")
  if (registry.revision > mark.revision) return untrusted("conflict")
  return registry.digest === mark.digest ? { state: "current", discard_pending: false } : untrusted("conflict")
}
