/**
 * Single-writer ownership of one project's native runtime.
 *
 * The lease is the file `runtime.lock` with the payload `{ pid, nonce, at }`.
 * Start, stale takeover, every fenced write and release all run inside one
 * short mutex (`.state.lock` in the runtime directory), so a takeover cannot
 * interleave with the owner's check-and-write. A superseded instance finds
 * that its nonce or file identity changed and refuses to write. Only a
 * conclusive ESRCH counts as a gone owner, so a live or unreadable owner is
 * never displaced.
 *
 * A same-process check cannot see a different owner on the same PID, and a
 * reused PID still blocks takeover. That limit is the same as the project lock.
 */
import { randomBytes } from "node:crypto"
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  statSync,
  unlinkSync,
  type BigIntStats,
} from "node:fs"
import { join } from "node:path"
import { createPrivateFile, writePrivateFile } from "../core/atomic-file.js"
import { processIsGone, sameFile, withProjectLockSync } from "../core/project-lock.js"

export const DISPLACED_MESSAGE =
  "This OpenComms runtime no longer owns the project. Another process took over. Reload before retrying."

export class OwnershipError extends Error {
  constructor(
    message: string,
    /** busy: another live owner. displaced: this instance lost the lease.
     * contended: the short mutex is held; the caller may retry.
     * removed: the runtime directory no longer exists, so there is nothing to write to. */
    readonly kind: "busy" | "displaced" | "contended" | "removed",
    readonly owner_pid?: number,
  ) {
    super(message)
    this.name = "OwnershipError"
  }
}

/** What a store needs to guard an authoritative write. */
export interface WriteGuard {
  /**
   * Run a write only while this instance still owns the project. `tries`
   * bounds how long a busy mutex is awaited (about 10 ms each), for callers
   * that run on a timer and must not hold the event loop.
   */
  fenced<T>(write: () => T, tries?: number): T
  /** Positive proof that this instance still holds the lease. A missing lock is not proof: reopen instead. */
  owns(): boolean
}

const MUTEX_TRIES = 40
const MUTEX_WAIT_MS = 10

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** A lease record is a few dozen bytes. Anything larger is not one, and is never read beyond this. */
export const OWNER_RECORD_LIMIT = 4096

/**
 * Read the lease record, bounded and checked at the moment of use: it must be an ordinary single-link file no larger
 * than the limit, the descriptor opened must be that same file, no more than the limit is ever read, and the file must
 * still be the same one afterwards. A file that is oversize, linked, swapped, corrupt or truncated is `unreadable`
 * (ambiguity, so the caller refuses and never takes over); only a file that is really absent is `missing`.
 */
/** The documented lease record, exactly: who holds it, the instance's nonce and when it was taken. */
export interface LeaseRecord {
  pid: number
  nonce: string
  at: number
}
/** Any printable token of sensible length: older and foreign owners wrote their own, and this instance writes 24 hex. */
const NONCE = /^[!-~]{1,128}$/

/** A parsed value is a lease record only if it is complete and typed: nothing missing, nothing extra, nothing odd. */
function leaseRecord(value: unknown): LeaseRecord | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const keys = Object.keys(value).sort()
  if (keys.length !== 3 || keys[0] !== "at" || keys[1] !== "nonce" || keys[2] !== "pid") return null
  const { pid, nonce, at } = value as Record<string, unknown>
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid < 1) return null
  if (typeof nonce !== "string" || !NONCE.test(nonce)) return null
  if (typeof at !== "number" || !Number.isSafeInteger(at) || at < 0) return null
  return { pid, nonce, at }
}

/** The one reader of a lease record: bounded, checked, and complete or unreadable. Exported so that a look at a lease agrees exactly with what acquiring it would decide. */
export function readOwner(
  file: string,
  /** Releasing an owned file must distinguish transient read failure from a replacement. */
  propagateIO = false,
): { state: "missing" } | { state: "unreadable" } | { state: "ok"; owner: LeaseRecord } {
  let fd: number | undefined
  try {
    const before = lstatSync(file, { bigint: true, throwIfNoEntry: false })
    if (!before) return { state: "missing" }
    if (!before.isFile() || before.isSymbolicLink() || before.nlink > 1n || before.size > BigInt(OWNER_RECORD_LIMIT))
      return { state: "unreadable" }
    fd = openSync(file, "r")
    // The device number of a handle and of a path lookup differ on Windows, so the file index alone identifies it there.
    const opened = fstatSync(fd, { bigint: true })
    if ((process.platform !== "win32" && opened.dev !== before.dev) || opened.ino !== before.ino)
      return { state: "unreadable" }
    // The whole file, or nothing: keep reading until the end, never past the limit, and the bytes read must be exactly
    // the size the opened file reports (a short read or a file that changed under the read is not a record).
    const buffer = Buffer.alloc(OWNER_RECORD_LIMIT + 1)
    let length = 0
    for (;;) {
      const got = readSync(fd, buffer, length, OWNER_RECORD_LIMIT + 1 - length, length)
      if (got === 0) break
      length += got
      if (length > OWNER_RECORD_LIMIT) return { state: "unreadable" }
    }
    if (BigInt(length) !== opened.size || BigInt(length) !== before.size) return { state: "unreadable" }
    const after = lstatSync(file, { bigint: true, throwIfNoEntry: false })
    if (!after) return { state: "missing" }
    if ((process.platform !== "win32" && after.dev !== before.dev) || after.ino !== before.ino)
      return { state: "unreadable" }
    try {
      const record = leaseRecord(JSON.parse(buffer.subarray(0, length).toString("utf8")))
      return record ? { state: "ok", owner: record } : { state: "unreadable" } // incomplete, mistyped or extra fields
    } catch {
      return { state: "unreadable" } // corrupt or truncated
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "missing" }
    if (propagateIO) throw error
    return { state: "unreadable" }
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export class RuntimeLease implements WriteGuard {
  readonly nonce = randomBytes(12).toString("hex")
  private identity: BigIntStats | null = null
  /** The exact record this instance wrote: the evidence of ownership that verify, fence and release all compare. */
  private written: LeaseRecord | null = null
  private held = false

  constructor(
    private readonly dir: string,
    private readonly now: () => number = Date.now,
    /** Told when a write succeeded but releasing the mutex afterwards failed. */
    private readonly onWarning?: (message: string) => void,
  ) {}

  // On Windows an existence check is expensive under contention. Keep checking the
  // directory before the lock on every call, including after another owner takes over.
  private folderPresent(): boolean {
    if (process.platform === "win32") {
      try {
        return statSync(this.dir, { throwIfNoEntry: false }) !== undefined
      } catch {
        // Preserve the existing result for inaccessible paths and other I/O errors.
      }
    }
    return existsSync(this.dir)
  }

  private get file(): string {
    return join(this.dir, "runtime.lock")
  }

  get isHeld(): boolean {
    return this.held
  }

  /** Run `fn` inside the runtime-directory mutex, waiting briefly for another holder. */
  private locked<T>(fn: () => T, tries = MUTEX_TRIES): T {
    for (let attempt = 0; ; attempt++) {
      let started = false
      let finished = false
      let value: T | undefined
      try {
        return withProjectLockSync(this.dir, () => {
          started = true
          value = fn()
          finished = true
          return value
        })
      } catch (error) {
        // The body ran and returned, so its effect is committed; only releasing the mutex failed. Never repeat it.
        // The failure is reported, not hidden.
        if (finished) {
          this.onWarning?.(`The mutex could not be released cleanly: ${(error as Error).message}`.slice(0, 300))
          return value as T
        }
        // The body's own failure belongs to the caller. It is never retried or reinterpreted as contention.
        if (started) throw error
        // Only a failure to acquire the mutex can be contention.
        const code = (error as NodeJS.ErrnoException | undefined)?.code
        const contended =
          error instanceof Error &&
          (/^OpenComms project is busy/.test(error.message) ||
            // Windows reports EPERM or EBUSY for a lock file that another process is deleting.
            (process.platform === "win32" && (code === "EPERM" || code === "EBUSY")))
        if (!contended) throw error
        if (attempt + 1 >= tries)
          throw new OwnershipError("The runtime state is being written by another operation. Try again.", "contended")
        pause(MUTEX_WAIT_MS)
      }
    }
  }

  /** Take the lease, or replace the lease of an owner that is conclusively gone. */
  acquire(): void {
    this.locked(() => {
      const record: LeaseRecord = { pid: process.pid, nonce: this.nonce, at: this.now() }
      const payload = JSON.stringify(record)
      for (let attempt = 0; attempt < 2; attempt++) {
        if (createPrivateFile(this.file, payload)) return this.adopt(record)
        const read = readOwner(this.file)
        if (read.state === "missing") continue
        // Only a complete, typed record whose owner is conclusively gone may be replaced. A malformed, incomplete,
        // oversized or ambiguous record is never taken over or removed: it is refused as busy.
        const pid = read.state === "ok" ? read.owner.pid : undefined
        if (pid === undefined || !processIsGone(pid))
          throw new OwnershipError(
            `The native runtime for this project is already running in another OpenComms process${
              pid !== undefined ? ` (process ${pid})` : ""
            }. Use that console, or stop it first.`,
            "busy",
            pid,
          )
        // Replace the whole file at once; no instance ever sees a half-written lease.
        writePrivateFile(this.file, payload)
        return this.adopt(record)
      }
      throw new OwnershipError("Could not take the runtime lock. Try again.", "busy")
    })
  }

  private adopt(record: LeaseRecord): void {
    this.identity = lstatSync(this.file, { bigint: true })
    this.written = record
    this.held = true
  }

  /**
   * held: the lock file is the one this instance created. Anything else is not
   * ownership: another instance replaced it, it was removed (a successor may
   * have come and gone), or the whole runtime directory is gone. A previous
   * owner never takes a missing lock back; it must be opened afresh.
   */
  private status(releasing = false): "held" | "missing" | "replaced" | "removed" {
    if (!this.held || !this.identity || !this.written) return "replaced"
    if (!releasing && !this.folderPresent()) return "removed"
    const stat = lstatSync(this.file, { bigint: true, throwIfNoEntry: false })
    if (!stat) return "missing"
    if (!sameFile(this.identity, stat)) return "replaced"
    // The record must still be, field for field, the one this instance wrote: a rewrite that kept the nonce but changed
    // the pid or the time, or dropped a field, is not this owner's lease.
    const read = readOwner(this.file, releasing)
    return read.state === "ok" &&
      read.owner.nonce === this.nonce &&
      read.owner.pid === this.written.pid &&
      read.owner.at === this.written.at
      ? "held"
      : "replaced"
  }

  /** Whether the lock file is still the one this instance created. */
  verify(): boolean {
    return this.status() === "held"
  }

  owns(): boolean {
    return this.status() === "held"
  }

  fenced<T>(write: () => T, tries = MUTEX_TRIES): T {
    // Check first: taking the mutex would recreate a removed directory.
    if (this.held && !this.folderPresent())
      throw new OwnershipError("The runtime directory was removed, so nothing can be written.", "removed")
    return this.locked(() => {
      if (this.status() !== "held") {
        this.held = false
        throw new OwnershipError(DISPLACED_MESSAGE, "displaced")
      }
      return write()
    }, tries)
  }

  /**
   * Remove the lock if it is still ours. Returns "not_owner" when another
   * instance holds it (never removed). A busy mutex or a failed removal throws
   * and keeps the lease, so the caller can retry and the lock is not stranded.
   */
  release(tries = MUTEX_TRIES): "released" | "not_owner" {
    if (!this.held) return "not_owner"
    if (!lstatSync(this.dir, { throwIfNoEntry: false })) {
      this.held = false // nothing to remove, and the mutex would recreate the directory
      return "not_owner"
    }
    const outcome = this.locked(() => {
      if (this.status(true) !== "held") return "not_owner" as const
      // Verified a moment ago; the identity is checked again right before the removal so a swap in between is not removed.
      const stat = lstatSync(this.file, { bigint: true, throwIfNoEntry: false })
      if (!stat || !this.identity || !sameFile(this.identity, stat)) return "not_owner" as const
      unlinkSync(this.file)
      return "released" as const
    }, tries)
    this.held = false
    return outcome
  }
}
