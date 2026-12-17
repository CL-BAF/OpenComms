/** Shared safety checks for the two project documents. Business validation stays with each schema. */
import { createHash } from "node:crypto"
import { readFileSync, realpathSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import {
  checkPrivateDirectory,
  createPrivateFile,
  documentRevision,
  ensurePrivateDirectory,
  preserveDocument,
  writePrivateFile,
} from "./atomic-file.js"
import { assertLease, withProjectLockSync } from "./project-lock.js"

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
      preserveDocument(dir, basename(file, ".json") + "." + kind, raw)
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
  if (documentRevision(source) === null) throw new Error("Backup is missing.")
  const result = parse(readFileSync(source), validate)
  if (!result.ok) throw new Error("Invalid backup (" + result.reason + "). No changes made.")
  prepare(result.state)
  const checked = validate(result.state)
  if (!checked.ok) throw new Error("Recovery state rejected. No changes made.")
  if (documentRevision(file) !== null) preserveDocument(dir, base + ".pre-restore", readFileSync(file))
  writePrivateFile(file, JSON.stringify(result.state))
}
