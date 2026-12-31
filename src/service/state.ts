/**
 * Where the per-user service keeps its identity, generation, discovery record and secret, and the checks that
 * decide whether that place can be trusted. Every refusal is a structured failure.
 *
 * Read paths (status, a client connecting) never create a folder, a backup or any other file. Only the elected
 * owner changes anything here.
 */
import { randomBytes, timingSafeEqual } from "node:crypto"
import {
  type BigIntStats,
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  unlinkSync,
} from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import { createPrivateFile, ensurePrivateDirectory, preserveDocument, writePrivateFile } from "../core/atomic-file.js"
import { workspaceConfigDir } from "../core/profile.js"
import { ServiceError } from "./protocol.js"
import { inspectWindows, type AclReport, type AclSession } from "./windows-acl.js"

export { inspectWindows, inspectWindowsAsync, InspectionUnavailable, type AclReport } from "./windows-acl.js"

export const serviceDir = (): string => join(workspaceConfigDir(), "service")
const file = (dir: string, name: string) => join(dir, name)
export const STATE_FILE = "state.json"
export const DISCOVERY_FILE = "discovery.json"
export const CREDENTIAL_FILE = "credential.key"
/** The election lease: the reviewed RuntimeLease keeps its lock under this name inside the service folder. */
export const LOCK_FILE = "runtime.lock"
/** The workspace registry and the two small records that say what was last committed to it (OC21-A44). */
export const WORKSPACES_FILE = "workspaces.json"
export const REGISTRY_MARK_FILE = "workspaces.mark"
export const REGISTRY_PENDING_FILE = "workspaces.pending"
/** The operator's credential for the secure (v2) channel of ONE incarnation. Present only while a secure service runs. */
export const SECURE_OPERATOR_FILE = "secure-operator.json"
/** Up to four exclusive, never-overwritten, never-auto-deleted evidence sets of a recovered registry store (OC21-A44-R). */
export const REGISTRY_EVIDENCE_PREFIX = "registry-evidence."
/** The bounded record of a recovery in progress, and of the last one that finished (OC21-A44-R). */
export const REGISTRY_JOURNAL_FILE = "registry-recovery.journal"
export const REGISTRY_RECEIPT_FILE = "registry-recovery.receipt"
export const REGISTRY_EVIDENCE_SETS = 4
/**
 * The agent catalog (OC21-A35): stable service-wide agent identities, with the two small records that say what was last committed to it
 * (the same intent -> file -> mark order as the workspace registry), and up to AGENTS_EVIDENCE_SLOTS exclusive, never-overwritten archives of
 * a catalog that a recovery replaced.
 */
export const AGENTS_FILE = "agents.json"
export const AGENTS_MARK_FILE = "agents.mark"
export const AGENTS_PENDING_FILE = "agents.pending"
export const AGENTS_EVIDENCE_PREFIX = "agents-evidence."
export const AGENTS_EVIDENCE_SLOTS = 4
export const AGENTS_LIMIT = 192 * 1024
/**
 * Explicit, modest size limits for every control record. A valid record is a few hundred bytes, so anything larger
 * is not a record of ours: it is never read, parsed, copied or replaced, and the start or connect fails closed.
 */
export const CONTROL_LIMITS: Readonly<Record<string, number>> = {
  [STATE_FILE]: 2048,
  [DISCOVERY_FILE]: 4096,
  [CREDENTIAL_FILE]: 512,
  [LOCK_FILE]: 4096,
  [WORKSPACES_FILE]: 1024 * 1024,
  [REGISTRY_MARK_FILE]: 1024,
  [REGISTRY_PENDING_FILE]: 1024,
  [SECURE_OPERATOR_FILE]: 512,
  [REGISTRY_JOURNAL_FILE]: 2048,
  [REGISTRY_RECEIPT_FILE]: 2048,
  [AGENTS_FILE]: AGENTS_LIMIT,
  [AGENTS_MARK_FILE]: 1024,
  [AGENTS_PENDING_FILE]: 1024,
}

/**
 * Safely read one control record: it must be a regular, unlinked, single-link file no larger than `limit`, the
 * descriptor opened must be that same file, nothing more than `limit` bytes are ever read, and the file must still
 * be the same one afterwards. Absent is `null`. Oversize is a refusal that leaves the file exactly as it is.
 * (A holder replacing the file at the instant between these checks is a limit that is documented in the report:
 * the service never trusts a record's content without the socket's proof, and writes are fenced separately.)
 */
export function readControl(path: string, limit: number): Buffer | null {
  const before = ordinaryFile(path)
  if (!before) return null
  if (before.size > BigInt(limit))
    throw new ServiceError(
      "malformed_state",
      "A service record is larger than any valid one. It was not read and nothing was changed.",
    )
  const fd = openSync(path, "r")
  try {
    const opened = fstatSync(fd, { bigint: true })
    // On Windows an open handle and a path lookup report different device numbers for the same file, so the file
    // index alone identifies it there; elsewhere the device must match as well.
    if ((process.platform !== "win32" && opened.dev !== before.dev) || opened.ino !== before.ino)
      throw new ServiceError("unavailable", "A service record changed while it was being read.")
    const buffer = Buffer.alloc(limit + 1)
    const length = readSync(fd, buffer, 0, limit + 1, 0)
    if (length > limit)
      throw new ServiceError(
        "malformed_state",
        "A service record is larger than any valid one. It was not read and nothing was changed.",
      )
    const after = lstatSync(path, { bigint: true, throwIfNoEntry: false })
    if (!after || after.dev !== before.dev || after.ino !== before.ino)
      throw new ServiceError("unavailable", "A service record changed while it was being read.")
    return buffer.subarray(0, length)
  } finally {
    closeSync(fd)
  }
}

/**
 * The stat of a control record that must be an ordinary single file, or `null` when absent. A record being replaced
 * by its owner can look odd for an instant, so an odd one is looked at again a few times; one that stays odd is a link
 * or a foreign object and is refused.
 */
function ordinaryFile(path: string): BigIntStats | null {
  let stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  // A record is created by linking it into place, so for an instant it can have two names. It is looked at again a
  // few times, with short waits that add up to about 100 ms at most, and only while it looks odd; a record that
  // stays odd is refused. (Nothing here runs while a service is answering requests.)
  const pause = new Int32Array(new SharedArrayBuffer(4))
  for (let attempt = 0; stat && attempt < 11; attempt++) {
    if (stat.isFile() && !stat.isSymbolicLink() && stat.nlink <= 1n) return stat
    if (attempt < 10) Atomics.wait(pause, 0, 0, 10)
    stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  }
  if (stat && stat.isFile() && !stat.isSymbolicLink() && stat.nlink <= 1n) return stat
  if (!stat) return null
  throw new ServiceError("untrusted_path", "A service record is not an ordinary single file.")
}

/** The size, type and link checks only, without reading anything, for every control record that exists. */
export function assertControlsBounded(dir: string): void {
  for (const [name, limit] of Object.entries(CONTROL_LIMITS)) {
    const stat = ordinaryFile(join(dir, name))
    if (!stat) continue
    if (stat.size > BigInt(limit))
      throw new ServiceError(
        "malformed_state",
        "A service record is larger than any valid one. It was not read and nothing was changed.",
      )
  }
}

/**
 * Fold a helper report together with what is true now. A path the helper could not find is a transient change only
 * after it is confirmed gone; a path that is still there (or the folder itself missing) is not a verdict either way,
 * so the check is refused as "changed while checked" rather than trusted. Everything that is left is judged in full.
 */
export function reconcileInspection(
  report: AclReport,
  asked: string[],
  exists: (path: string) => boolean,
): { report: AclReport; vanished: string[] } {
  if (report.entries.length !== asked.length) {
    throw new ServiceError("untrusted_path", "The permissions of every service file could not be inspected.")
  }
  const vanished: string[] = []
  const kept: AclReport["entries"] = []
  report.entries.forEach((entry, index) => {
    if (!entry.missing) return void kept.push(entry)
    const path = asked[index]!
    if (typeof entry.path !== "string" || !samePath(path, entry.path))
      throw new ServiceError("untrusted_path", "The inspection answered about a different path.")
    if (index === 0 || exists(path))
      throw new ServiceError("unavailable", "A service path changed while its permissions were being checked.")
    vanished.push(path)
  })
  return { report: { ...report, entries: kept }, vanished }
}

/** The only principals besides the user that may hold access: the operating system's own. */
const SYSTEM_SIDS = new Set([
  "S-1-5-18", // Local System
  "S-1-5-32-544", // Administrators
  "S-1-3-0", // Creator Owner (an inheritance placeholder)
  "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464", // TrustedInstaller
])
const SID = /^S-1-\d+(?:-\d+){1,15}$/
const samePath = (a: string, b: string) =>
  process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b

/**
 * Decide from typed identifiers whether the inspected paths are private to this user. The report must describe
 * exactly the paths asked about, in order. Owner and every allowed entry, inherited ones included, must be the
 * user or a trusted system principal. A link, an unexpected owner, a broad group, an unknown rule type, a
 * malformed identifier or an empty answer is a refusal, so an ambiguous inspection can never pass.
 */
export function evaluateWindowsAcl(report: AclReport, expectedPaths: string[]): void {
  const refuse = (message: string): never => {
    throw new ServiceError("untrusted_path", message)
  }
  if (!SID.test(report.user)) refuse("The current user could not be identified for a permissions check.")
  if (report.entries.length !== expectedPaths.length)
    refuse("The permissions of every service file could not be inspected.")
  const allowed = (sid: string) => sid === report.user || SYSTEM_SIDS.has(sid)
  report.entries.forEach((entry, index) => {
    if (typeof entry.path !== "string" || !samePath(entry.path, expectedPaths[index]!))
      refuse("The inspection answered about a different path than the one asked about.")
    if (entry.reparse) refuse("A service path is a link, not a real file.")
    if (!SID.test(entry.owner) || !(entry.owner === report.user || entry.owner === "S-1-5-32-544"))
      refuse("A service path is owned by another account.")
    if (!entry.rules.length) refuse("A service path has no readable permissions.")
    for (const rule of entry.rules) {
      if (!SID.test(rule.sid)) refuse("A service path has a malformed permission entry.")
      if (rule.type !== "Allow" && rule.type !== "Deny")
        refuse("A service path has an unknown kind of permission entry.")
      if (rule.type === "Allow" && !allowed(rule.sid))
        refuse(
          "A service path is open to another account. Set OPENCOMMS_CONFIG_DIR to a new folder directly inside your profile folder, or remove the extra access from this folder.",
        )
    }
  })
}

const verified = new Map<string, number>()
/** A positive answer is reused only briefly, only for the same identity of every path, and at most this many are kept. */
const VERIFIED_MS = 30_000
const VERIFIED_MAX = 32
const remember = (key: string, inspected?: number): void => {
  const now = Date.now()
  for (const [old, at] of verified) if (now < at || now - at >= VERIFIED_MS) verified.delete(old)
  while (verified.size >= VERIFIED_MAX) verified.delete(verified.keys().next().value as string)
  verified.set(key, inspected ?? now)
}

/** How many positive answers are kept (bounded). */
export const verifiedCacheSize = (): number => verified.size

/** No part of the path from the folder up to the root may be a link or a junction. */
export function assertNoRedirect(dir: string): void {
  let current = resolve(dir)
  for (;;) {
    const stat = lstatSync(current, { throwIfNoEntry: false })
    if (stat?.isSymbolicLink())
      throw new ServiceError("untrusted_path", "The service folder is reached through a link.")
    const parent = dirname(current)
    if (parent === current) return
    current = parent
  }
}
const identity = (path: string): string => {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (!stat) return path + "/gone"
  return [path, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.birthtimeNs].join("/")
}

/**
 * Prove that the service folder and the named files are private to this user, positively and for the actual
 * files, links and replacements included. With `create` false nothing is created: a missing folder is
 * `not_running`. A cached answer is reused for at most 30 seconds and only while every path keeps the same
 * identity, so a replaced folder or file is inspected again. Returns the named files that exist.
 */
/**
 * Which objects a verdict is about: the folder as the same object (its contents change whenever anything is created
 * or removed in it, which says nothing about who may read it), and each record by its full identity.
 */
const subjectParts = (dir: string, files: string[]): string[] => [identityOfFolder(dir), ...files.map(identity)]
/**
 * After a record vanished mid-check: the folder and every record that is still there must be exactly the objects
 * that were present when the check began (index 0 is the folder, index i + 1 is present[i]).
 */
export function survivorsUnchanged(before: string[], after: string[], present: string[], survivors: string[]): boolean {
  if (before.length !== present.length + 1 || after.length !== before.length) return false
  return (
    after[0] === before[0] &&
    present.every((path, index) => !survivors.includes(path) || after[index + 1] === before[index + 1])
  )
}
const subject = (dir: string, files: string[]): string => subjectParts(dir, files).join("|")
/**
 * What a cheap, repeatable check can say about a published folder without launching anything: the folder and each
 * record by identity, size and times (a permission change moves the change time). Used by a running service to notice
 * that something it published was replaced, removed or altered.
 */
export const retainedSubject = (dir: string, names: string[]): string =>
  subject(
    dir,
    names.map((name) => file(dir, name)), // always inside the service folder, never relative to the working directory
  )

/** Windows can change only the folder's permissions. Ordinary writes can also
 * change these times, so use them to schedule a check, never as a verdict. */
export const folderStamp = (dir: string): string => identity(dir)

const identityOfFolder = (dir: string): string => {
  const stat = lstatSync(dir, { bigint: true, throwIfNoEntry: false })
  return stat ? [dir, stat.dev, stat.ino, stat.birthtimeNs].join("/") : dir + "/gone"
}

/** A check judges the files as they are at one moment; while their owner is publishing it is judged again. */
const VERIFY_ATTEMPTS = 6

export function verifyPrivate(dir: string, names: string[] = [], create = false): string[] {
  return inspectNow(privacyCheck(dir, names, create))
}

/** A check that asks for the permissions of real paths whenever it needs them. */
export type AclCheck<T> = Generator<string[], T, AclReport>
export function inspectNow<T>(check: AclCheck<T>): T {
  let step = check.next()
  while (!step.done) step = check.next(inspectWindows(step.value))
  return step.value
}
export async function inspectWith<T>(session: AclSession, check: AclCheck<T>): Promise<T> {
  let step = check.next()
  while (!step.done) step = check.next(await session.inspect(step.value))
  return step.value
}

/** Keep the environment entry for PowerShell bounded even with a long
 * profile path. A stable group prevents interleaved callers from repeatedly
 * checking the first files in the list. */
function inspectionGroup(dir: string, name: string, registered: string[]) {
  const index = registered.indexOf(name)
  if (index < 0) return []
  const budget = 30_000 - JSON.stringify(dir).length - 2
  const count = Math.max(1, Math.min(64, Math.floor(budget / (JSON.stringify(file(dir, name)).length + 1))))
  const start = Math.floor(index / count) * count
  return registered.slice(start, start + count)
}

/** A listener can accept a burst of connections for distinct credentials.
 * Share a Windows permissions query, never file contents or decisions. Each
 * file goes through its own privacyCheck. Only a name requested by a reader
 * can enter the process-wide cache. A prepared result is used at most once. */
export class PrivateFileChecks {
  readonly #ready = new Map<string, { key: string; at: number; elapsed: number }>()
  constructor(private readonly invalidate: (name: string) => void) {}
  clear() {
    this.#ready.clear()
  }

  prepare(dir: string, name: string, registered: () => string[]): number {
    const started = performance.now()
    if (process.platform !== "win32") return started
    const now = Date.now()
    const previous = this.#ready.get(name)
    this.#ready.delete(name)
    const key = () => [dir, file(dir, name)].map(identity).join("|")
    // A prechecked file must have the same identity and the same directory.
    // Preserve the original expiry for both the permission and the key cache.
    if (
      previous &&
      now >= previous.at &&
      now - previous.at < VERIFIED_MS &&
      started >= previous.elapsed &&
      started - previous.elapsed < VERIFIED_MS &&
      key() === previous.key
    ) {
      remember(previous.key, previous.at)
      return previous.elapsed
    }
    // A sender and reader can take turns updating the profile directory. A
    // positive check for both must not evict a key the other just loaded.
    // Keep the original key expiry. Any file without an individual positive
    // result loses its key before this synchronous check returns or throws.
    const unconfirmed = new Set([name])
    try {
      const target = privacyCheck(dir, [name])
      const first = target.next()
      if (first.done) {
        if (first.value.length === 1) unconfirmed.delete(name)
        const checked = verified.get(key())
        const age = checked === undefined ? VERIFIED_MS : Date.now() - checked
        return started - (age < 0 ? VERIFIED_MS : age)
      }
      const paths = [...first.value]
      const checks: AclCheck<string[]>[] = []
      const group = paths.length === 2 ? inspectionGroup(dir, name, registered()) : []
      let length = JSON.stringify(paths).length
      for (const other of group) {
        if (other === name) continue
        // A newer inspection supersedes any unused earlier result, even on failure.
        this.#ready.delete(other)
        unconfirmed.add(other)
        try {
          const stat = lstatSync(file(dir, other), { throwIfNoEntry: false })
          if (!stat?.isFile() || stat.nlink !== 1) continue
          const check = privacyCheck(dir, [other], false, 1, (key) => {
            if (this.#ready.size >= 256) this.#ready.clear()
            this.#ready.set(other, { key, at: now, elapsed: started })
            unconfirmed.delete(other)
          })
          const item = check.next()
          if (item.done) {
            if (item.value.length === 1) unconfirmed.delete(other)
            continue
          }
          if (item.value.length !== 2 || item.value[0] !== paths[0]) continue
          length += JSON.stringify(item.value[1]).length + 1
          if (length > 30_000) break
          paths.push(item.value[1]!)
          checks.push(check)
        } catch {
          // An unreadable neighbor gets no prepared result.
        }
      }
      let answer: AclReport
      try {
        answer = inspectWindows(paths)
      } catch (error) {
        // A neighbor may be inaccessible to PowerShell. Require a fresh,
        // independent check of just the requested file before reading it.
        if (!checks.length) throw error
        answer = inspectWindows(first.value)
        checks.length = 0
      }
      if (answer.entries.length !== first.value.length + checks.length)
        throw new ServiceError("untrusted_path", "The permissions report is incomplete.")
      const { user, entries } = answer
      let step = target.next({ user, entries: entries.slice(0, first.value.length) })
      while (!step.done) step = target.next(inspectWindows(step.value))
      if (step.value.length === 1) unconfirmed.delete(name)
      for (const [i, check] of checks.entries()) {
        // The normal verifier checks both canonical paths in order. A retry
        // after file movement is left for the actual reader.
        try {
          check.next({ user, entries: [entries[0]!, entries[i + 2]!] })
        } catch {
          /* No prepared result for this file. */
        }
      }
      return started
    } finally {
      for (const file of unconfirmed) this.invalidate(file)
    }
  }
}

export function* privacyCheck(
  dir: string,
  names: string[] = [],
  create = false,
  attempt = 1,
  record: (key: string) => void = remember,
): AclCheck<string[]> {
  // Before anything is created: a link anywhere above the folder means a create would land somewhere else.
  assertNoRedirect(dir)
  if (create) ensurePrivateDirectory(dir)
  else if (!existsSync(dir))
    throw new ServiceError("not_running", "There is no service folder: the service is not running.")
  const folder = lstatSync(dir)
  if (!folder.isDirectory() || folder.isSymbolicLink())
    throw new ServiceError("untrusted_path", "The service folder must be a real directory, not a link.")
  assertNoRedirect(dir)
  const present = names.map((name) => file(dir, name)).filter((path) => lstatSync(path, { throwIfNoEntry: false }))
  const paths = [dir, ...present]
  const key = paths.map(identity).join("|")
  const before = subject(dir, present)
  const beforeParts = subjectParts(dir, present)
  const seen = verified.get(key)
  const now = Date.now()
  if (seen !== undefined && now >= seen && now - seen < VERIFIED_MS) return present
  verified.delete(key)
  const realDir = realpathSync.native(dir)
  for (const path of present) {
    const entry = ordinaryFile(path)
    if (!entry) continue // gone since it was listed: the inspection below reports it and the result is not cached
    if (!samePath(realpathSync.native(path), join(realDir, basename(path))))
      throw new ServiceError("untrusted_path", "A service path is redirected.")
  }
  if (process.platform === "win32") {
    const profile = realpathSync.native(process.env["USERPROFILE"] || homedir())
    const inside = relative(profile, realDir)
    if (inside.startsWith("..") || isAbsolute(inside))
      throw new ServiceError(
        "untrusted_path",
        "The service folder is outside the user's profile, so its permissions cannot be trusted.",
      )
    // A record that vanishes before it can be resolved is dropped here; the identity check after the inspection then
    // sees the change, the verdict is not cached, and the check is judged again.
    const resolved = present.flatMap((path) => {
      try {
        return [realpathSync.native(path)]
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
        throw error
      }
    })
    const real = [realDir, ...resolved]
    const { report, vanished } = reconcileInspection(yield real, real, (path) =>
      Boolean(lstatSync(path, { throwIfNoEntry: false })),
    )
    evaluateWindowsAcl(
      report,
      real.filter((path) => !vanished.includes(path)),
    )
    if (vanished.length) {
      // A file that disappeared mid-check: what is left was judged in full, but only if the folder and every survivor
      // are still the very objects that were judged. A survivor or the folder replaced during this same inspection is
      // not trusted under that verdict: it is judged again, a bounded number of times, then refused. Nothing is
      // remembered as verified either way, so a partial result is never reused.
      const survivors = present.filter(
        (path) => !vanished.some((gone) => basename(gone).toLowerCase() === basename(path).toLowerCase()),
      )
      if (!survivorsUnchanged(beforeParts, subjectParts(dir, present), present, survivors)) {
        if (attempt >= VERIFY_ATTEMPTS)
          throw new ServiceError(
            "unavailable",
            "A service path kept changing while its permissions were being checked.",
          )
        return yield* privacyCheck(dir, names, false, attempt + 1, record)
      }
      return survivors
    }
  } else {
    const uid = process.getuid?.()
    if (uid === undefined) throw new ServiceError("unsupported_platform", "The folder's owner cannot be checked here.")
    for (const path of paths) {
      const entry = lstatSync(path)
      if (entry.uid !== uid) throw new ServiceError("untrusted_path", "A service path belongs to another user.")
      if ((entry.mode & 0o077) !== 0)
        throw new ServiceError("untrusted_path", "A service path is accessible to other users.")
    }
  }
  // The verdict is only for the files that were inspected. If any of them is no longer the same record (replaced,
  // removed, or reappeared) it is not trusted under that verdict: it is judged again, a bounded number of times (an
  // owner publishing its records changes them for a moment), and then refused. Nothing is cached meanwhile.
  if (subject(dir, present) !== before) {
    if (attempt >= VERIFY_ATTEMPTS)
      throw new ServiceError("unavailable", "A service path kept changing while its permissions were being checked.")
    return yield* privacyCheck(dir, names, false, attempt + 1, record)
  }
  record(key)
  return present
}

/**
 * What a periodic re-check needs to inspect, worked out without launching anything: the same redirect, containment and
 * real-path checks the first check made, on the folder and the records that still exist. Nothing here waits or sleeps.
 */
export function prepareAccessCheck(dir: string, names: string[]): { real: string[]; present: string[] } {
  assertNoRedirect(dir)
  const folder = lstatSync(dir, { throwIfNoEntry: false })
  if (!folder?.isDirectory() || folder.isSymbolicLink())
    throw new ServiceError("untrusted_path", "The service folder must be a real directory, not a link.")
  const present = names.map((name) => file(dir, name))
  for (const path of present) {
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat) throw new ServiceError("unavailable", "A published service record is gone.")
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink > 1)
      throw new ServiceError("untrusted_path", "A service record is not an ordinary single file.")
  }
  const realDir = realpathSync.native(dir)
  for (const path of present)
    if (!samePath(realpathSync.native(path), join(realDir, basename(path))))
      throw new ServiceError("untrusted_path", "A service path is redirected.")
  const profile = realpathSync.native(process.env["USERPROFILE"] || homedir())
  const inside = relative(profile, realDir)
  if (inside.startsWith("..") || isAbsolute(inside))
    throw new ServiceError(
      "untrusted_path",
      "The service folder is outside the user's profile, so its permissions cannot be trusted.",
    )
  return { real: [realDir, ...present.map((path) => realpathSync.native(path))], present }
}

/** Judge a report for exactly the paths asked about. A record that vanished is not a verdict: it is refused. */
export function judgeWindowsAccess(real: string[], report: AclReport): void {
  const { report: kept, vanished } = reconcileInspection(report, real, (path) =>
    Boolean(lstatSync(path, { throwIfNoEntry: false })),
  )
  if (vanished.length) throw new ServiceError("unavailable", "A published service record vanished during the check.")
  evaluateWindowsAcl(kept, real)
}

/** The few facts of a path a POSIX re-check needs. */
export interface StatFacts {
  uid: number
  mode: number
  link: boolean
  directory: boolean
  file: boolean
  nlink: number
}
const statFacts = (path: string): StatFacts | null => {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  return stat
    ? {
        uid: stat.uid,
        mode: stat.mode,
        link: stat.isSymbolicLink(),
        directory: stat.isDirectory(),
        file: stat.isFile(),
        nlink: stat.nlink,
      }
    : null
}

/** Metadata only, no child: the folder and every record belong to this user, are what they must be and are closed to everyone else. */
export function checkPosixAccess(
  dir: string,
  names: string[],
  uid: number | undefined,
  facts: (path: string) => StatFacts | null = statFacts,
): void {
  if (uid === undefined) throw new ServiceError("unsupported_platform", "The folder's owner cannot be checked here.")
  const folder = facts(dir)
  if (!folder) throw new ServiceError("unavailable", "The service folder is gone.")
  if (folder.link || !folder.directory)
    throw new ServiceError("untrusted_path", "The service folder must be a real directory, not a link.")
  for (const name of names) {
    const path = file(dir, name)
    const entry = facts(path)
    if (!entry) throw new ServiceError("unavailable", "A published service record is gone.")
    if (entry.link || !entry.file || entry.nlink > 1)
      throw new ServiceError("untrusted_path", "A service record is not an ordinary single file.")
    if (entry.uid !== uid) throw new ServiceError("untrusted_path", "A service path belongs to another user.")
    if ((entry.mode & 0o077) !== 0)
      throw new ServiceError("untrusted_path", "A service path is accessible to other users.")
  }
  if (folder.uid !== uid) throw new ServiceError("untrusted_path", "A service path belongs to another user.")
  if ((folder.mode & 0o077) !== 0)
    throw new ServiceError("untrusted_path", "A service path is accessible to other users.")
}

/**
 * What a stop that was asked for through the authenticated channel says about how it ended (OC21-A19-S). One small record,
 * written by the owner as the last fenced step before it gives the election back, and only for a stop that was requested
 * and while protection and ownership still held. It proves the work done up to that point and nothing after it: a reader
 * also needs positive evidence that the same owner is gone. It holds no path, secret or message.
 */
export const STOP_RESULT_FILE = "stop-result.json"
export const STOP_RESULT_LIMIT = 512
export type StopOutcome = "complete" | "unsettled" | "cleanup_failed"
export interface StopResult {
  schema_version: 1
  service_id: string
  generation: number
  incarnation: string
  outcome: StopOutcome
  unsettled: number
  helpers: number
}
const STOP_OUTCOMES = new Set<string>(["complete", "unsettled", "cleanup_failed"])

export function writeStopResult(dir: string, result: StopResult): void {
  // An earlier record is replaced only if it is a valid one. Anything else there (damaged, oversize, linked, a second name)
  // is evidence and is preserved: the new outcome is then simply not recorded, and a reader sees "unknown".
  if (readStopResult(dir) === "damaged")
    throw new ServiceError("untrusted_path", "An earlier stop record is not a valid one and was left as it is.")
  writePrivateFile(file(dir, STOP_RESULT_FILE), JSON.stringify(result) + "\n")
}

/** The record as stored, read bounded and strictly. Anything but a complete, well-formed record is `damaged`. */
export function readStopResult(dir: string): StopResult | null | "damaged" {
  try {
    const bytes = readControl(file(dir, STOP_RESULT_FILE), STOP_RESULT_LIMIT)
    if (bytes === null) return null
    const value = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>
    const keys = ["schema_version", "service_id", "generation", "incarnation", "outcome", "unsettled", "helpers"]
    if (
      typeof value !== "object" ||
      value === null ||
      Array.isArray(value) ||
      Object.keys(value).length !== keys.length ||
      !keys.every((key) => key in value) ||
      value["schema_version"] !== 1 ||
      typeof value["service_id"] !== "string" ||
      !HEX32.test(value["service_id"]) ||
      !Number.isSafeInteger(value["generation"]) ||
      (value["generation"] as number) < 0 ||
      typeof value["incarnation"] !== "string" ||
      !HEX32.test(value["incarnation"]) ||
      typeof value["outcome"] !== "string" ||
      !STOP_OUTCOMES.has(value["outcome"]) ||
      !Number.isSafeInteger(value["unsettled"]) ||
      (value["unsettled"] as number) < 0 ||
      (value["unsettled"] as number) > 1024 ||
      !Number.isSafeInteger(value["helpers"]) ||
      (value["helpers"] as number) < 0 ||
      (value["helpers"] as number) > 8
    )
      return "damaged"
    // The outcome and the counts must say the same thing. "complete" cannot have anything unsettled, and "unsettled" must
    // have something: a record that contradicts itself is not one this writer can produce, so it is not trusted.
    const unsettled = value["unsettled"] as number
    const helpers = value["helpers"] as number
    if (value["outcome"] === "complete" && (unsettled !== 0 || helpers !== 0)) return "damaged"
    if (value["outcome"] === "unsettled" && unsettled === 0 && helpers === 0) return "damaged"
    return value as unknown as StopResult
  } catch {
    return "damaged"
  }
}

/**
 * The record, for a reader that is about to rely on it: the folder and the file are first shown to be private to this user
 * (the same check every other service record gets), and only then is it read. Where that cannot be shown, the record is not
 * trusted. The residual assumption is the one every control record has: another process of the same user could write one.
 */
export function readStopResultPrivately(
  dir: string,
  verify: (dir: string, names: string[]) => string[] = verifyPrivate,
): StopResult | null | "damaged" {
  let checked: string[]
  try {
    checked = verify(dir, [STOP_RESULT_FILE])
  } catch {
    return "damaged"
  }
  const result = readStopResult(dir)
  if (result === null) return null // nothing there
  // A record that is there is relied on only if the check POSITIVELY covered it: a check that quietly left out a file that
  // vanished (and came back) says nothing about this one.
  const covered = checked.some((path) => basename(path).toLowerCase() === STOP_RESULT_FILE)
  return covered ? result : "damaged"
}

export interface ServiceState {
  schema_version: 1
  service_id: string
  generation: number
}

const HEX32 = /^[0-9a-f]{32}$/

function readStateDocument(bytes: Buffer): ServiceState | "malformed" {
  try {
    const value = JSON.parse(bytes.toString("utf8")) as Partial<ServiceState>
    if (
      value.schema_version === 1 &&
      typeof value.service_id === "string" &&
      HEX32.test(value.service_id) &&
      Number.isSafeInteger(value.generation) &&
      (value.generation as number) >= 0
    )
      return { schema_version: 1, service_id: value.service_id, generation: value.generation as number }
  } catch {
    /* malformed */
  }
  return "malformed"
}

/**
 * Names are compared the way the filesystem resolves them: without regard to case where it does not distinguish case,
 * exactly elsewhere. Every check of a service record's or an evidence slot's name uses this one fold.
 */
export function foldName(name: string): string {
  return process.platform === "win32" || process.platform === "darwin" ? name.toLowerCase() : name
}

export const EVIDENCE_PARTS = ["registry", "mark", "pending", "done"] as const
export type EvidencePart = (typeof EVIDENCE_PARTS)[number]

/**
 * What is in the service folder as evidence of earlier registry stores: slots 1..REGISTRY_EVIDENCE_SETS, each made of the
 * parts above (the last, "done", is written only when a slot is complete). A slot with a part missing is partial, and
 * a name that is not exactly one of these (an out-of-range slot, a stray part, a spelling that is not canonical) makes the
 * archive unrecognised. The same fold as the missing-identity guard is used, so the two always agree.
 */
export function evidenceInventory(dir: string): {
  slots: Map<number, Map<EvidencePart, string>>
  unrecognised: string[]
} {
  const slots = new Map<number, Map<EvidencePart, string>>()
  const unrecognised: string[] = []
  for (const name of readdirSync(dir)) {
    const folded = foldName(name)
    const prefix = foldName(REGISTRY_EVIDENCE_PREFIX)
    if (!folded.startsWith(prefix)) continue
    const match = /^([1-9]\d*)\.(registry|mark|pending|done)$/.exec(folded.slice(prefix.length))
    const slot = match ? Number(match[1]) : 0
    if (!match || slot > REGISTRY_EVIDENCE_SETS) {
      unrecognised.push(name)
      continue
    }
    const parts = slots.get(slot) ?? new Map<EvidencePart, string>()
    parts.set(match[2] as EvidencePart, name)
    slots.set(slot, parts)
  }
  return { slots, unrecognised }
}

/** Records other than the identity itself: if any exist while the identity does not, something was removed. */
function otherRecords(dir: string): string[] {
  // Where the filesystem resolves names without regard to case, a backup that spelled a record differently is still that
  // record: the listing is compared the way the filesystem would resolve it. Elsewhere names are exact.
  const fold = foldName
  const known = new Set(
    [
      DISCOVERY_FILE,
      CREDENTIAL_FILE,
      WORKSPACES_FILE,
      REGISTRY_MARK_FILE,
      REGISTRY_PENDING_FILE,
      REGISTRY_JOURNAL_FILE,
      REGISTRY_RECEIPT_FILE,
      SECURE_OPERATOR_FILE,
      AGENTS_FILE,
      AGENTS_MARK_FILE,
      AGENTS_PENDING_FILE,
    ].map(fold),
  )
  return readdirSync(dir).filter(
    (name) =>
      known.has(fold(name)) ||
      fold(name).startsWith("state.malformed.") ||
      // Preserved evidence of a registry store beside a missing identity is kept, and holds, exactly like the store itself.
      fold(name).startsWith(fold(REGISTRY_EVIDENCE_PREFIX)) ||
      fold(name).startsWith(fold(AGENTS_EVIDENCE_PREFIX)),
  )
}

/**
 * Read the stable identity and move to the next generation. Only the elected owner calls this, and it is the
 * only place that creates or preserves anything. The identity is created once, on a folder with no other
 * records. A missing identity beside other records, a malformed one, or a generation that cannot advance is
 * refused and left exactly as it is (a malformed original is copied aside once).
 */
export function nextGeneration(dir: string): ServiceState {
  // The folder and every controlling file already there are verified before any of them is read or replaced.
  verifyPrivate(dir, [STATE_FILE, LOCK_FILE, DISCOVERY_FILE, CREDENTIAL_FILE], true)
  assertControlsBounded(dir)
  const path = file(dir, STATE_FILE)
  let state: ServiceState
  const stored = readControl(path, CONTROL_LIMITS[STATE_FILE]!)
  if (stored === null) {
    const others = otherRecords(dir)
    if (others.length)
      throw new ServiceError(
        "malformed_state",
        "The service identity is missing but other service records exist. Nothing was created; inspect the folder.",
        { records: others },
      )
    state = { schema_version: 1, service_id: randomBytes(16).toString("hex"), generation: 0 }
  } else {
    const read = readStateDocument(stored)
    if (read === "malformed") {
      // The bytes already read (within the limit) are what is preserved; the file is not read a second time.
      const backup = preserveDocument(dir, "state.malformed", Buffer.from(stored))
      throw new ServiceError(
        "malformed_state",
        "The service state is damaged. The original was preserved and nothing was changed.",
        { preserved: backup },
      )
    }
    state = read
  }
  if (state.generation >= Number.MAX_SAFE_INTEGER)
    throw new ServiceError("malformed_state", "The service generation cannot advance any further.")
  const next: ServiceState = { ...state, generation: state.generation + 1 }
  writePrivateFile(path, JSON.stringify(next) + "\n")
  return next
}

/** The durable identity as stored, read without creating, preserving or repairing anything. */
export function readState(dir: string): ServiceState | "missing" | "malformed" {
  try {
    const stored = readControl(file(dir, STATE_FILE), CONTROL_LIMITS[STATE_FILE]!)
    return stored === null ? "missing" : readStateDocument(stored)
  } catch {
    return "malformed"
  }
}

export interface Discovery {
  schema_version: 1
  service_id: string
  generation: number
  incarnation: string
  protocol: { min: number; max: number }
  version: string
  endpoint: { host: "127.0.0.1"; port: number }
  /** Optional: where this incarnation's secure (v2) channel listens. Never present for a service that is not secure. */
  secure_endpoint?: { host: "127.0.0.1"; port: number; protocol: 2; incarnation: string }
  pid: number
  started_at: number
}

/** The public facts a client needs to find the service. No credential is ever written here. */
export function writeDiscovery(dir: string, discovery: Discovery): void {
  writePrivateFile(file(dir, DISCOVERY_FILE), JSON.stringify(discovery) + "\n")
}

/** The discovery record as a hint only. A missing or damaged one is `null`; it never creates or repairs anything. */
export function readDiscovery(dir: string): Discovery | null {
  const path = file(dir, DISCOVERY_FILE)
  try {
    const stored = readControl(path, CONTROL_LIMITS[DISCOVERY_FILE]!)
    if (stored === null) return null
    const value = JSON.parse(stored.toString("utf8")) as Partial<Discovery>
    if (
      value.schema_version === 1 &&
      typeof value.service_id === "string" &&
      HEX32.test(value.service_id) &&
      Number.isSafeInteger(value.generation) &&
      typeof value.incarnation === "string" &&
      HEX32.test(value.incarnation) &&
      value.endpoint?.host === "127.0.0.1" &&
      Number.isInteger(value.endpoint.port) &&
      value.endpoint.port > 0 &&
      value.endpoint.port < 65536 &&
      value.protocol &&
      Number.isInteger(value.protocol.min) &&
      Number.isInteger(value.protocol.max)
    ) {
      // The secure endpoint is checked as strictly as the rest, and a bad one is only a missing one: a v1 reader keeps
      // working, and a secure caller finds nothing to connect to rather than something wrong.
      const secure = value.secure_endpoint as Partial<NonNullable<Discovery["secure_endpoint"]>> | undefined
      const good =
        secure !== undefined &&
        typeof secure === "object" &&
        secure !== null &&
        secure.host === "127.0.0.1" &&
        Number.isInteger(secure.port) &&
        (secure.port as number) > 0 &&
        (secure.port as number) < 65536 &&
        secure.protocol === 2 &&
        secure.incarnation === value.incarnation
      const { secure_endpoint: _drop, ...plain } = value as Discovery
      void _drop
      return (good ? value : plain) as Discovery
    }
  } catch (error) {
    // Too large, linked or changing is refused outright; a small damaged record is only a missing hint (the
    // socket proves identity).
    if (error instanceof ServiceError && error.code !== "unavailable") throw error
  }
  return null
}

/** Remove the discovery record only if it still describes this incarnation. */
export function removeDiscovery(dir: string, incarnation: string): void {
  try {
    if (readDiscovery(dir)?.incarnation !== incarnation) return
  } catch {
    return // unreadable or too large: not ours to judge, and left exactly as it is
  }
  try {
    unlinkSync(file(dir, DISCOVERY_FILE))
  } catch {
    /* already gone */
  }
}

/** The credential file is `oc1.<incarnation>.<secret>`, so a reader and a remover can tell whose it is. */
const parseCredential = (text: string): { incarnation: string; secret: string } | null => {
  const match = /^oc1\.([0-9a-f]{32})\.([A-Za-z0-9_-]{43})$/.exec(text.trim())
  return match ? { incarnation: match[1]!, secret: match[2]! } : null
}

const credentialText = (incarnation: string, secret: string) => `oc1.${incarnation}.${secret}\n`

/** For the running owner's watchdog only, under its current access proof.
 * Compare the exact record it published without returning a credential or
 * starting another permission inspection on the event loop. */
export function matchesPublishedCredential(dir: string, incarnation: string, secret: string): boolean {
  const stored = readControl(file(dir, CREDENTIAL_FILE), CONTROL_LIMITS[CREDENTIAL_FILE]!)
  const expected = Buffer.from(credentialText(incarnation, secret))
  return stored !== null && stored.length === expected.length && timingSafeEqual(stored, expected)
}

/** A new secret for this incarnation, readable only by this user. Returns it for the server's own use. */
export function writeCredential(dir: string, incarnation: string): string {
  const secret = randomBytes(32).toString("base64url")
  writePrivateFile(file(dir, CREDENTIAL_FILE), credentialText(incarnation, secret))
  return secret
}

/**
 * The credential of the running service, after the folder and the files in it were verified. An unusable key
 * (wrong shape) is `unavailable`, never trusted and never repaired. Nothing is created.
 */
export function readCredential(dir: string): { incarnation: string; secret: string } {
  const present = verifyPrivate(dir, [CREDENTIAL_FILE, DISCOVERY_FILE, STATE_FILE, LOCK_FILE])
  if (!present.includes(file(dir, CREDENTIAL_FILE)))
    throw new ServiceError("not_running", "There is no service credential: the service is not running.")
  let text: string
  try {
    const stored = readControl(file(dir, CREDENTIAL_FILE), CONTROL_LIMITS[CREDENTIAL_FILE]!)
    if (stored === null)
      throw new ServiceError("not_running", "There is no service credential: the service is not running.")
    text = stored.toString("utf8")
  } catch (error) {
    if (error instanceof ServiceError) throw error
    throw new ServiceError("unavailable", "The service credential is not usable.")
  }
  const parsed = parseCredential(text)
  if (!parsed) throw new ServiceError("unavailable", "The service credential is not usable.")
  return parsed
}

/** Remove the credential only if it is this incarnation's: a successor's key is never touched. */
export function removeCredential(dir: string, incarnation: string): void {
  const path = file(dir, CREDENTIAL_FILE)
  try {
    const stored = readControl(path, CONTROL_LIMITS[CREDENTIAL_FILE]!)
    if (stored === null) return
    if (parseCredential(stored.toString("utf8"))?.incarnation !== incarnation) return
    unlinkSync(path)
  } catch {
    /* already gone, or not ours to judge */
  }
}

/**
 * The operator's credential for the secure channel of one incarnation: an opaque random public selector and a random 32-byte
 * key, bound to the service id, generation and incarnation. It is created by the elected owner only, exclusively, private
 * from its first byte, and read by the operator's own tools from this folder only. It is never sent, printed, passed in an
 * argument or environment variable, or written under a project.
 */
export interface SecureOperatorRecord {
  schema_version: 1
  service_id: string
  generation: number
  incarnation: string
  selector: string
  key: string
}
const B64URL32 = /^[A-Za-z0-9_-]{43}$/

export function readSecureOperator(dir: string): SecureOperatorRecord | null | "damaged" {
  try {
    const stored = readControl(file(dir, SECURE_OPERATOR_FILE), CONTROL_LIMITS[SECURE_OPERATOR_FILE]!)
    if (stored === null) return null
    const value = JSON.parse(stored.toString("utf8")) as Record<string, unknown>
    const keys = ["schema_version", "service_id", "generation", "incarnation", "selector", "key"]
    if (
      typeof value !== "object" ||
      value === null ||
      Array.isArray(value) ||
      Object.keys(value).length !== keys.length ||
      !keys.every((key) => key in value) ||
      value["schema_version"] !== 1 ||
      typeof value["service_id"] !== "string" ||
      !HEX32.test(value["service_id"]) ||
      !Number.isSafeInteger(value["generation"]) ||
      typeof value["incarnation"] !== "string" ||
      !HEX32.test(value["incarnation"]) ||
      typeof value["selector"] !== "string" ||
      !HEX32.test(value["selector"]) ||
      typeof value["key"] !== "string" ||
      !B64URL32.test(value["key"])
    )
      return "damaged"
    return value as unknown as SecureOperatorRecord
  } catch {
    return "damaged"
  }
}

/**
 * Whether an operator credential record already in the folder may be retired by the owner that is about to hold `generation`
 * of `serviceId` (null: the identity does not exist yet). Only a record that is POSITIVELY older and from the SAME service is:
 * valid shape, same service id, a strictly lower generation inside the safe range, and shown to be a private ordinary file.
 * A foreign service, an equal or later generation, a damaged or oversize record, or a privacy state that cannot be shown
 * all keep the record exactly as it is and refuse the secure start.
 */
function assertOperatorSlot(dir: string, serviceId: string | null, generation: number): SecureOperatorRecord | null {
  if (!Number.isSafeInteger(generation) || generation < 0 || generation >= Number.MAX_SAFE_INTEGER)
    throw new ServiceError("secure_unavailable", "The service generation is outside the range this channel can use.")
  const refuse = (message: string): never => {
    throw new ServiceError("secure_unavailable", message)
  }
  let existing: SecureOperatorRecord | null | "damaged"
  try {
    const covered = verifyPrivate(dir, [SECURE_OPERATOR_FILE]).some(
      (path) => basename(path).toLowerCase() === SECURE_OPERATOR_FILE,
    )
    existing = readSecureOperator(dir)
    if (existing !== null && !covered) existing = "damaged" // present, but not shown to be private: not judged, not touched
  } catch {
    return refuse("The operator credential record could not be shown to be private. It was kept.")
  }
  if (existing === null) return null
  if (existing === "damaged")
    return refuse("An operator credential record that is not valid is in the way. It was kept.")
  if (serviceId === null || existing.service_id !== serviceId)
    return refuse("An operator credential record of another service is in the way. It was kept.")
  if (existing.generation >= generation)
    return refuse("An operator credential record of an equal or later generation is in the way. It was kept.")
  return existing
}

/** Before the generation advances: refuse a secure start that cannot own the credential slot, without moving anything. */
export function secureOperatorPreflight(dir: string): void {
  const identity = readState(dir)
  if (identity === "malformed") return // the identity itself is refused where it is read, and preserved
  assertOperatorSlot(
    dir,
    identity === "missing" ? null : identity.service_id,
    identity === "missing" ? 1 : identity.generation + 1,
  )
}

/**
 * Create this incarnation's operator credential. Under the election's fence only. A positively older record of this same
 * service is retired; anything else already there is kept and the secure start is refused.
 */
export function writeSecureOperator(dir: string, record: SecureOperatorRecord): void {
  const path = file(dir, SECURE_OPERATOR_FILE)
  const older = assertOperatorSlot(dir, record.service_id, record.generation)
  if (older !== null) unlinkSync(path)
  if (!createPrivateFile(path, JSON.stringify(record) + "\n"))
    throw new ServiceError("secure_unavailable", "The operator credential could not be created exclusively.")
}

/** Remove the operator credential only if it names this incarnation: a successor's is never touched. */
export function removeSecureOperator(dir: string, incarnation: string): void {
  try {
    const existing = readSecureOperator(dir)
    if (existing === null || existing === "damaged" || existing.incarnation !== incarnation) return
    unlinkSync(file(dir, SECURE_OPERATOR_FILE))
  } catch {
    /* already gone, or not ours to judge */
  }
}
