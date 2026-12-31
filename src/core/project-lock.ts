/** One project mutex for channel, task and integration mutations. Never hold it while calling a provider. */
import { AsyncLocalStorage } from "node:async_hooks"
import { randomBytes } from "node:crypto"
import {
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  opendirSync,
  readFileSync,
  readSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
  type BigIntStats,
} from "node:fs"
import { join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { ensurePrivateDirectory } from "./atomic-file.js"

export const LOCK_TIMEOUT_MS = 5_000
export const LOCK_STALE_MS = 15_000
export class ProjectLockTimeout extends Error {}
interface Lease {
  path: string
  fd: number
  token: string
  active: boolean
}
const context = new AsyncLocalStorage<Lease>()
const stat = (file: string) => lstatSync(file, { bigint: true, throwIfNoEntry: false })
// On Windows libuv can report dev=0 for lstat but a volume ID for fstat.
export const sameFile = (a: BigIntStats, b?: BigIntStats) =>
  b !== undefined &&
  b.isFile() &&
  (process.platform === "win32" || a.dev === b.dev) &&
  a.ino === b.ino &&
  a.birthtimeNs === b.birthtimeNs

/** Only ESRCH is conclusive. Access denied and PID reuse must not evict a live owner. */
export function processIsGone(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff || pid === process.pid) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH"
  }
}

/** A crash after unlinking the old lease can leave its empty claim behind.
 * Only recognize the names created below. Never remove one while inspecting a
 * profile, and never follow a link or ignore a file or a nonempty directory. */
export function emptyLockClaim(dir: string, name: string): boolean {
  if (!/^\.state\.lock\.reap-(?:0|[1-9]\d{0,19})-(?:0|[1-9]\d{0,19})$/.test(name)) return false
  const path = join(dir, name)
  try {
    const info = stat(path)
    if (!info) return true // The reaper just finished.
    if (!info.isDirectory() || info.isSymbolicLink()) return false
    const folder = opendirSync(path, { bufferSize: 1 })
    try {
      return folder.readSync() === null
    } finally {
      folder.closeSync()
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true
    throw error
  }
}

function recoverAbandonedLock(path: string): boolean {
  const before = stat(path)
  if (!before) return true
  if (!before.isFile() || before.size > 512n) throw new Error("Unsafe project lock. Inspect .opencomms/.state.lock.")
  let owner: string
  try {
    owner = readFileSync(path, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true
    throw error
  }
  const match = /^([1-9]\d{0,9})@\d+(?:@[a-f0-9]{32})?$/.exec(owner)
  // A crash can leave a file between exclusive creation and writing the PID.
  if (match ? !processIsGone(Number(match[1])) : Date.now() - Number(before.mtimeMs) <= LOCK_STALE_MS) return false

  // Only one contender can reap this incarnation. A delayed second contender
  // must recheck the inode and nonce before removing anything.
  const claim = path + ".reap-" + before.ino + "-" + before.birthtimeNs
  try {
    mkdirSync(claim, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    const pending = stat(claim)
    if (pending?.isDirectory() && Date.now() - Number(pending.mtimeMs) > LOCK_STALE_MS) {
      try {
        rmdirSync(claim)
      } catch {
        /* another contender completed recovery */
      }
    }
    return false
  }
  try {
    if (sameFile(before, stat(path)) && readFileSync(path, "utf8") === owner) unlinkSync(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true
    throw error
  } finally {
    try {
      rmdirSync(claim)
    } catch {
      /* a leftover empty claim never blocks a new incarnation */
    }
  }
}

function acquire(path: string): Lease | null {
  let fd: number
  try {
    fd = openSync(path, "wx+", 0o600)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    try {
      recoverAbandonedLock(path)
    } catch (conflict) {
      // Another process can mark the file for deletion between exclusive
      // creation failing and the metadata read. Windows reports EPERM for
      // that short interval. Never reap on an access failure.
      const code = (conflict as NodeJS.ErrnoException).code
      if (code !== "ENOENT" && !(process.platform === "win32" && (code === "EPERM" || code === "EBUSY"))) throw conflict
    }
    return null
  }
  const token = [process.pid, Date.now(), randomBytes(16).toString("hex")].join("@")
  try {
    writeFileSync(fd, token, "utf8")
    return { path, fd, token, active: true }
  } catch (error) {
    try {
      if (sameFile(fstatSync(fd, { bigint: true }), stat(path))) unlinkSync(path)
    } finally {
      closeSync(fd)
    }
    throw error
  }
}

function owns(lease: Lease): boolean {
  if (!lease.active || !sameFile(fstatSync(lease.fd, { bigint: true }), stat(lease.path))) return false
  const data = Buffer.alloc(lease.token.length + 1)
  return (
    readSync(lease.fd, data, 0, data.length, 0) === lease.token.length &&
    data.toString("utf8", 0, lease.token.length) === lease.token
  )
}

function release(lease: Lease): void {
  try {
    if (!owns(lease)) throw new Error("OpenComms lost project lock ownership. The replacement lock was preserved.")
    unlinkSync(lease.path)
  } finally {
    lease.active = false
    closeSync(lease.fd)
  }
}

const lockPath = (dir: string) => join(resolve(dir), ".state.lock")
/** Guard a write against removal or replacement of the current writer's lease. */
export function assertLease(dir: string): void {
  const lease = context.getStore()
  if (lease?.active && lease.path === lockPath(dir) && !owns(lease))
    throw new Error("OpenComms lost project lock ownership. Reload before retrying.")
}

/** Return the error to rethrow after a failed release. */
function settleRelease(bodyThrew: boolean, bodyError: unknown, releaseError: unknown): unknown {
  if (!bodyThrew) return releaseError
  if (bodyError instanceof Error && bodyError.cause === undefined && !Object.hasOwn(bodyError, "cause")) {
    try {
      Object.defineProperty(bodyError, "cause", {
        value: releaseError,
        writable: true,
        enumerable: false,
        configurable: true,
      })
    } catch {
      /* a failed attach must not mask the body error */
    }
  }
  return bodyError
}

export async function withProjectLock<T>(dir: string, fn: () => T | Promise<T>): Promise<T> {
  ensurePrivateDirectory(dir)
  const path = lockPath(dir)
  const deadline = performance.now() + LOCK_TIMEOUT_MS
  let lease: Lease | null
  let wait = 5
  let deleting = 0
  for (;;) {
    try {
      lease = acquire(path)
      if (lease) break
      deleting = 0
    } catch (error) {
      // Windows can report a delete-pending file as EPERM even for wx+.
      // Surface a persistent access error promptly and unchanged.
      const code = (error as NodeJS.ErrnoException).code
      if (process.platform !== "win32" || (code !== "EPERM" && code !== "EBUSY") || ++deleting > 3) throw error
    }
    if (performance.now() >= deadline)
      throw new ProjectLockTimeout("OpenComms timed out waiting for .state.lock. Check the active owner and retry.")
    await delay(wait)
    wait = Math.min(75, wait + 5)
  }
  let bodyThrew = false
  let bodyError: unknown = undefined
  try {
    // Await inside try so a pending asynchronous mutation retains the lease.
    return await context.run(lease, fn)
  } catch (error) {
    bodyThrew = true
    bodyError = error
    throw error
  } finally {
    try {
      release(lease)
    } catch (releaseError) {
      throw settleRelease(bodyThrew, bodyError, releaseError)
    }
  }
}

/** Synchronous CLI configuration or migration may run inside the current writer's lease.
 * Never block the event loop while a different writer is still making progress. */
export function withProjectLockSync<T>(dir: string, fn: () => T): T {
  const path = lockPath(dir)
  const active = context.getStore()
  if (active?.active && active.path === path) {
    assertLease(dir)
    return fn()
  }
  ensurePrivateDirectory(dir)
  const lease = acquire(path) ?? acquire(path)
  if (!lease) throw new Error("OpenComms project is busy. Retry after the active writer finishes.")
  let bodyThrew = false
  let bodyError: unknown = undefined
  try {
    return context.run(lease, fn)
  } catch (error) {
    bodyThrew = true
    bodyError = error
    throw error
  } finally {
    try {
      release(lease)
    } catch (releaseError) {
      throw settleRelease(bodyThrew, bodyError, releaseError)
    }
  }
}
