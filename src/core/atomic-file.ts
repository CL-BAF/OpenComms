import { createHash, randomBytes } from "node:crypto"
import {
  closeSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"

export const MAX_DOCUMENT_BYTES = 256 * 1024 * 1024

/** Refuse junctions and symlinks at each application-owned directory. */
function privateDirectoryExists(dir: string): boolean {
  const stat = lstatSync(dir, { throwIfNoEntry: false })
  if (stat && !stat.isDirectory()) throw new Error("OpenComms data directory must be a real directory, not a link.")
  return stat !== undefined
}

export function checkPrivateDirectory(dir: string): void {
  privateDirectoryExists(dir)
}

export function ensurePrivateDirectory(dir: string): void {
  // Check the current directory on every call. Only creation needs a second observation.
  if (privateDirectoryExists(dir)) return
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (!privateDirectoryExists(dir))
    throw new Error("OpenComms data directory disappeared during creation. Check the project and retry.")
}

export function documentRevision(file: string, limit = MAX_DOCUMENT_BYTES, singleLink = false): string | null {
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false })
  if (!stat) return null
  if (!stat.isFile() || (singleLink && stat.nlink !== 1n))
    throw new Error("OpenComms refuses a linked or non-regular data file. Inspect the project state.")
  if (stat.size > limit)
    throw new Error("OpenComms data file exceeds the safe read limit. Back it up and inspect it offline.")
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("/")
}

function syncParent(file: string): void {
  if (process.platform === "win32") return
  let fd: number | undefined
  try {
    fd = openSync(dirname(file), "r")
    fsyncSync(fd)
  } catch {
    // Some filesystems do not support directory sync. The data file itself is flushed.
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // The rename or link already published the new file. Directory
        // cleanup cannot turn that publication into a failed write.
      }
    }
  }
}

const tempFor = (file: string) => join(dirname(file), `.oc.${process.pid}.${randomBytes(12).toString("hex")}.tmp`)
export function writePrivateFile(file: string, payload: string): void {
  replaceStateFile(file, tempFor(file), payload)
}

/** Publish complete bytes only if absent, even when several processes initialise a project. */
export function createPrivateFile(file: string, payload: string | Buffer): boolean {
  const temp = tempFor(file)
  if (documentRevision(file) !== null) return false
  let cleanup = true
  try {
    try {
      writeFileSync(temp, payload, { mode: 0o600, flag: "wx", flush: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") cleanup = false
      throw error
    }
    try {
      linkSync(temp, file)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false
      throw error
    }
    syncParent(file)
    return true
  } finally {
    if (cleanup) rmSync(temp, { force: true })
  }
}

/** Identical rejected bytes need a single backup, even on a frequently-polled view. */
export function preserveDocument(dir: string, prefix: string, bytes: Buffer): string {
  const digest = createHash("sha256").update(bytes).digest("hex")
  const file = join(dir, `${prefix}.${digest}.json`)
  if (!createPrivateFile(file, bytes) && !readFileSync(file).equals(bytes))
    throw new Error("Recovery backup differs from the original. No changes made.")
  return file
}

/** Keep the last valid file intact if an atomic replacement is unavailable. */
export function replaceStateFile(file: string, temporary: string, payload: string): void {
  if (file === temporary || dirname(file) !== dirname(temporary)) throw new Error("Invalid state staging path.")
  if (Buffer.byteLength(payload) > MAX_DOCUMENT_BYTES)
    throw new Error(
      "OpenComms data exceeds the safe write limit. Run opencomms doctor in the project and reduce the proposed change before retrying.",
    )
  documentRevision(file)
  let cleanup = true
  try {
    try {
      writeFileSync(temporary, payload, { encoding: "utf8", flag: "wx", mode: 0o600, flush: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") cleanup = false
      throw error
    }
    let pause: Int32Array | undefined
    for (const delay of [0, 50, 100]) {
      // Persistence is synchronous; only this bounded failure path blocks.
      if (delay) {
        pause ??= new Int32Array(new SharedArrayBuffer(4))
        Atomics.wait(pause, 0, 0, delay)
      }
      try {
        renameSync(temporary, file)
      } catch (error) {
        if (delay === 100) throw error
        continue
      }
      // Rename consumed our staging name. A subsequent file there belongs to another writer.
      cleanup = false
      syncParent(file)
      return
    }
  } catch (cause) {
    throw new Error(`OpenComms: failed to persist state at ${file}`, { cause })
  } finally {
    try {
      if (cleanup) rmSync(temporary, { force: true })
    } catch {
      // Cleanup is best-effort and must not hide the persistence error.
    }
  }
}
