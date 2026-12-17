/** Shared safety checks for the two project documents. Business validation stays with each schema. */
import { createHash } from "node:crypto"
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import {
  checkPrivateDirectory,
  createPrivateFile,
  documentRevision,
  ensurePrivateDirectory,
  preserveDocument,
  writePrivateFile,
} from "./atomic-file.js"
import { assertLease, sameFile, withProjectLockSync } from "./project-lock.js"

export function projectBinding(dir: string): string {
  let path = resolve(dir)
  try {
    path = realpathSync.native(path)
  } catch {
    /* a new project's directory can be created on first save */
  }
  return createHash("sha256")
    .update(process.platform === "win32" ? path.toLowerCase() : path)
    .digest("hex")
}

export type Validation<T> = { ok: true; state: T } | { ok: false; reason: string }
type Revision = { file: string; value: string | null; migration: boolean }
const revisions = new WeakMap<object, Revision>()

export function rememberRevision<T extends object>(state: T, file: string, value: string | null, migration = false): T {
  revisions.set(state, { file, value, migration })
  return state
}

const witness = (file: string, value: string | null) =>
  value
    ? createHash("sha256")
        .update(JSON.stringify([file, value]))
        .digest("hex")
    : null

/** Observe the current private file without loading its contents. */
export function currentRevisionWitness(file: string): string | null {
  checkPrivateDirectory(dirname(file))
  return witness(file, documentRevision(file))
}

/** Bound to the exact physical document version, not just equivalent JSON.
 * Only snapshots returned by this store can prove that no intervening
 * queue publication or restore took place. Do not export file paths. */
export function revisionWitness(state: object): string | null {
  const rev = revisions.get(state)
  return rev ? witness(rev.file, rev.value) : null
}

function parse<T>(raw: Buffer, validate: (value: unknown) => Validation<T>): Validation<T> {
  try {
    return validate(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)))
  } catch {
    // A JSON parser's error text can include user content and credentials.
    return { ok: false, reason: "invalid JSON or encoding" }
  }
}

export function loadDocument<T extends object>(
  file: string,
  validate: (value: unknown) => Validation<T>,
  rejected: (reason: string, kind: "unreadable" | "rejected") => T,
  needsMigration?: (state: T) => boolean,
  mode: "load" | "inspect" = "load",
): T | null {
  const dir = dirname(file)
  checkPrivateDirectory(dir)
  // Atomic replacement can race a lock-free reader. Associate only the actual
  // document incarnation read with the object later supplied to save().
  for (let attempt = 0; attempt < 4; attempt++) {
    const version = documentRevision(file)
    if (version === null) return null
    const raw = readFileSync(file)
    if (version !== documentRevision(file)) continue
    const result = parse(raw, validate)
    if (!result.ok) {
      const kind = result.reason === "invalid JSON or encoding" ? "unreadable" : "rejected"
      if (mode === "load") preserveDocument(dir, basename(file, ".json") + "." + kind, raw)
      return rejected(result.reason, kind)
    }
    return rememberRevision(result.state, file, version, needsMigration?.(result.state))
  }
  throw new Error("The OpenComms document changed during read. Retry with the current project selected.")
}

export function saveDocument<T extends object & { recovery_required?: boolean }>(
  file: string,
  state: T,
  validate: (value: unknown) => Validation<T>,
  migrationBackup?: string,
): void {
  withProjectLockSync(dirname(file), () => {
    if (state.recovery_required)
      throw new Error("Recovery required. Inspect the preserved document and restore a verified backup before writing.")
    const result = validate(state)
    if (!result.ok)
      throw new Error(
        "Invalid " + basename(file) + " candidate rejected (" + result.reason + "). Existing state is unchanged.",
      )
    const dir = dirname(file)
    ensurePrivateDirectory(dir)
    assertLease(dir)
    const current = documentRevision(file)
    const rev = revisions.get(state)
    if (rev && (rev.file !== file || rev.value !== current))
      throw new Error("Project state changed or belongs to another project. Reload before writing.")
    if (current !== null && (!rev || rev.migration)) {
      const raw = readFileSync(file)
      const old = parse(raw, validate)
      if (!old.ok) throw new Error("Recovery required. Refusing to overwrite an invalid " + basename(file) + ".")
      if (!rev) throw new Error("Project state changed. Reload the current document before writing.")
      if (migrationBackup && rev.migration) createPrivateFile(join(dir, migrationBackup), raw)
    }
    const payload = JSON.stringify(state)
    writePrivateFile(file, payload)
    rememberRevision(state, file, documentRevision(file))
  })
}

function snapshotBytes(file: string): Buffer {
  const revision = documentRevision(file)
  if (revision === null) throw new Error("Backup or source document is missing.")
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const current = fstatSync(fd, { bigint: true })
    if (current.nlink !== 1n || !sameFile(current, lstatSync(file, { bigint: true })))
      throw new Error("Use the original local document without links.")
    const bytes = readFileSync(fd)
    if (revision !== documentRevision(file)) throw new Error("Document changed during verification.")
    return bytes
  } finally {
    closeSync(fd)
  }
}

const snapshotScope = (file: string) => projectBinding(dirname(dirname(file))).slice(0, 16)
const digest = (raw: Buffer) => createHash("sha256").update(raw).digest("hex")

/** Hash the exact private bytes without creating a backup or triggering a migration. */
export function snapshotDigest(file: string): string {
  return digest(snapshotBytes(file))
}

/** Store immutable, content-addressed copies of the exact on-disk bytes.
 * The caller can hold one project lease across both stores. */
export function backupDocument<T extends { project_binding?: string }>(
  file: string,
  validate: (value: unknown) => Validation<T>,
  source?: T,
) {
  const dir = dirname(file)
  return withProjectLockSync(dir, () => {
    // A retention backup must describe the same document the transition
    // loaded, even if a caller mistakenly supplies another store or copy.
    const revision = source && revisions.get(source)
    const bytes = snapshotBytes(file)
    if (source && (!revision || revision.file !== file || revision.value !== documentRevision(file)))
      throw new Error("Project state changed. Reload before preserving the original history.")
    const checked = parse(bytes, validate)
    if (
      !checked.ok ||
      (checked.state.project_binding !== undefined && checked.state.project_binding !== projectBinding(dirname(dir)))
    )
      throw new Error("Only verified project documents can be backed up.")
    const prefix = basename(file, ".json") + ".backup." + snapshotScope(file)
    const destination = preserveDocument(dir, prefix, bytes)
    if (!snapshotBytes(destination).equals(bytes)) throw new Error("Backup verification failed.")
    return { file: basename(destination), sha256: digest(bytes), size_bytes: bytes.length }
  })
}

/** Recovery is deliberately separate from normal saves. Validate a local backup,
 * retain exact prior bytes and do not silently clear any live owner or stop gate. */
export function restoreDocument<T extends object>(
  file: string,
  sourceName: string,
  validate: (value: unknown) => Validation<T>,
  prepare: (state: T) => void,
): void {
  const dir = dirname(file)
  const base = basename(file, ".json")
  if (
    !sourceName.startsWith(base + ".") ||
    !/^[A-Za-z0-9._-]{1,180}\.json$/.test(sourceName) ||
    sourceName === basename(file)
  )
    throw new Error("Select a matching backup filename in .opencomms, without a directory.")
  checkPrivateDirectory(dir)
  assertLease(dir)
  const source = join(dir, sourceName)
  // Verify the exact bytes used for recovery under the store's existing lease.
  // Legacy local backups continue through the same schema and project validator.
  const raw = snapshotBytes(source)
  const scoped = /\.(backup|pre-restore)\.[0-9a-f]{16}\.[0-9a-f]{64}\.json$/.exec(sourceName)
  if (scoped && sourceName !== [base, scoped[1], snapshotScope(file), digest(raw), "json"].join("."))
    throw new Error("Invalid backup digest or project scope. No changes made.")
  if (
    /\.pre-restore\.[0-9a-f]{64}\.json$/.test(sourceName) &&
    sourceName !== base + ".pre-restore." + digest(raw) + ".json"
  )
    throw new Error("Invalid backup digest. No changes made.")
  const result = parse(raw, validate)
  if (!result.ok) throw new Error("Invalid backup (" + result.reason + "). No changes made.")
  prepare(result.state)
  const checked = validate(result.state)
  if (!checked.ok) throw new Error("Recovery state rejected. No changes made.")
  if (documentRevision(file) !== null) {
    const prior = snapshotBytes(file)
    preserveDocument(dir, base + ".pre-restore." + snapshotScope(file), prior)
  }
  writePrivateFile(file, JSON.stringify(result.state))
}
