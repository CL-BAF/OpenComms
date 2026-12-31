import { lstatSync, unlinkSync } from "node:fs"
import { isDeepStrictEqual } from "node:util"
import { isAbsolute, join, resolve } from "node:path"
import { documentRevision, writePrivateFile } from "../core/atomic-file.js"
import { workspaceConfigDir } from "../core/profile.js"
import { assertLease, LOCK_STALE_MS, ProjectLockTimeout, withProjectLock } from "../core/project-lock.js"
import { assertNoRedirect, inspectNow, inspectWith, privacyCheck, type AclCheck } from "../service/state.js"
import { openAclSession, type AclSession } from "../service/windows-acl.js"
import { NetworkError, requireThat } from "./contract.js"
import { assertState, id, logChange, type State } from "./model.js"
import { createProtected, provisionDirectory, readJson } from "./private.js"
import { beginReceipts, ReceiptHealth } from "./receipts.js"
import { retiredCredentials } from "./retirement.js"

import { STATE, ANCHOR, SETUP, inspectSetup, prepareNewDirectory } from "./setup.js"
const LIMIT = 24 * 1024 * 1024
type ProfileRevision = { state: string | null; folder: string; anchor: string | null }
type Inspection = { revision: ProfileRevision; at: number }
const MAX_INSPECTIONS = 3
function sameProfile(a: ProfileRevision, b: ProfileRevision) {
  requireThat(
    a.folder === b.folder && a.anchor === b.anchor,
    "storage",
    "Node directory or identity changed. Reopen the profile.",
  )
}
export function networkDirectory() {
  // Project tools historically accept a relative override. A persistent node must have the same
  // identity from every directory, including on another drive.
  const override = process.env["OPENCOMMS_CONFIG_DIR"]
  requireThat(
    !override ||
      (isAbsolute(override) &&
        (process.platform !== "win32" || /^[a-z]:[\\/]/i.test(override) || override.startsWith("\\\\"))),
    "invalid",
    "Set OPENCOMMS_CONFIG_DIR to an absolute user profile path.",
  )
  return join(workspaceConfigDir(), "network")
}

function storageError(e: unknown): never {
  if (e instanceof NetworkError) throw e
  if (e instanceof ProjectLockTimeout)
    throw new NetworkError(
      "storage",
      "Another process may be using this messaging profile. Wait for it to finish and retry. " +
        `After a crash, allow ${LOCK_STALE_MS / 1000} seconds for an incomplete lock.`,
    )
  throw new NetworkError(
    "storage",
    "Could not verify or update private messaging state. Check profile ownership, permissions and available disk space.",
  )
}
function checkFile(file: string) {
  const stat = lstatSync(file)
  requireThat(
    stat.isFile() &&
      !stat.isSymbolicLink() &&
      stat.nlink === 1 &&
      (process.platform === "win32" || (stat.uid === process.getuid?.() && !(stat.mode & 0o077))),
    "storage",
    "A messaging record is not a private regular file.",
  )
}

/**
 * One writer per profile, independent of any working directory. Credentials are separate, immutable
 * files. The committed selector in node.json is the only authority. An uncommitted file grants nothing.
 * Network I/O never takes place under this lease.
 */
export class NetworkStore {
  readonly dir: string
  readonly receipts: ReceiptHealth
  private readonly file: string
  private readonly anchor: string
  private readonly setup: string
  private verified: Inspection | null = null
  private pinned: string | undefined
  private helper: {
    session: AclSession
    users: number
    folder?: Promise<string[]>
    failed?: boolean
  } | null = null
  constructor(directory = networkDirectory()) {
    requireThat(isAbsolute(directory), "invalid", "A node needs an absolute user profile path.")
    this.dir = resolve(directory)
    this.receipts = new ReceiptHealth(this.dir)
    this.file = join(this.dir, STATE)
    this.anchor = join(this.dir, ANCHOR)
    this.setup = join(this.dir, SETUP)
  }
  /** Only a first-run journal is recoverable. A missing established store is never a blank project. */
  pendingSetup(): State | null {
    try {
      const pending = inspectSetup(this.dir)
      requireThat(!pending || !this.pinned, "storage", "An established profile cannot be initialized again.")
      return pending?.state ?? null
    } catch (e) {
      return storageError(e)
    }
  }
  async finishSetup(expected: string, now: number) {
    try {
      requireThat(!this.pinned, "conflict", "Reopen this profile before recovery.")
      await withProjectLock(this.dir, () => {
        const pending = inspectSetup(this.dir)
        requireThat(pending && pending.state?.id === expected, "conflict", "Setup changed. Check the node identity.")
        pending.finish()
      })
      return await this.transact((s) => {
        requireThat(s.id === expected, "storage", "The node identity changed during recovery.")
        logChange(s, now, "node.recover", "Completed interrupted setup")
        return s
      })
    } catch (e) {
      return storageError(e)
    }
  }
  exists() {
    try {
      assertNoRedirect(this.dir)
      const folder = lstatSync(this.dir, { throwIfNoEntry: false })
      if (!folder) return false
      requireThat(folder.isDirectory(), "storage", "Invalid messaging directory.")
      const present = !!lstatSync(this.file, { throwIfNoEntry: false })
      requireThat(
        present === !!lstatSync(this.anchor, { throwIfNoEntry: false }),
        "storage",
        "Incomplete node identity. Preserve the profile and restore a consistent backup.",
      )
      return present
    } catch (e) {
      return storageError(e)
    }
  }
  /** An idle listener can avoid parsing the entire message history until the record changes. */
  revision() {
    return documentRevision(this.file, LIMIT)
  }
  private subject() {
    const dir = lstatSync(this.dir, { bigint: true })
    return {
      folder: [dir.dev, dir.ino, dir.birthtimeNs].join("/"),
      state: documentRevision(this.file, LIMIT),
      anchor: documentRevision(this.anchor, 256),
    }
  }
  private profile() {
    requireThat(this.exists(), "not_found", "Initialize a messaging node first.")
    checkFile(this.file)
    checkFile(this.anchor)
    return this.subject()
  }
  private recentInspection(current: ProfileRevision) {
    const seen = this.verified
    const now = Date.now()
    if (
      seen &&
      process.platform === "win32" &&
      now >= seen.at &&
      now - seen.at < 30000 &&
      isDeepStrictEqual(seen.revision, current)
    )
      return seen
  }
  /**
   * Windows checks ACLs in a separate process that is slow to start, and slower still when several commands start one.
   * Start it before waiting for the lease, so that only the answer about the actual file is awaited while holding it.
   * Operations in this process share the helper. It ends with the last of them.
   */
  private async withHelper<T>(expected: ProfileRevision, finish: (inspection: Inspection) => T): Promise<T> {
    // A refused start still has a pending folder check. Let its waiters share the fallback too.
    if (!this.helper || (!this.helper.folder && !this.helper.session.open()))
      this.helper = { session: openAclSession(), users: 0 }
    const shared = this.helper
    shared.users++
    try {
      // Share only the in-flight check of the directory and its fixed identity file. The current
      // state file can change while we wait and still needs its own check under each caller's lease.
      shared.folder ??= shared.session.ready
        .then(() => inspectWith(shared.session, privacyCheck(this.dir, [ANCHOR])))
        .finally(() => {
          shared.folder = undefined
        })
      await shared.folder
      sameProfile(expected, this.subject())
      return await withProjectLock(this.dir, async () => {
        requireThat(!shared.failed, "storage", "Could not verify the private messaging state. Retry the request.")
        let checked: Inspection
        try {
          checked = await inspectWith(shared.session, this.checking(expected))
        } catch (error) {
          // Once the helper and its one-off inspection have both failed, the rest of this batch
          // must not each start another synchronous process. A fresh caller gets a new helper.
          if (!shared.session.open()) shared.failed = true
          throw error
        }
        return finish(checked)
      })
    } finally {
      shared.users--
      if (!shared.users) {
        if (this.helper === shared) this.helper = null
        shared.session.close()
      }
    }
  }
  private check(expected?: ProfileRevision): Inspection {
    return inspectNow(this.checking(expected))
  }
  private *checking(expected?: ProfileRevision, attempt = 1): AclCheck<Inspection> {
    const current = this.profile()
    if (expected) sameProfile(expected, current)
    const seen = this.recentInspection(current)
    if (seen) return seen
    yield* privacyCheck(this.dir, [STATE, ANCHOR])
    const after = this.subject()
    // A listener can publish node.json during a slow permission check.
    // Repeat only the inspection, never an operator callback.
    sameProfile(current, after)
    if (after.state !== current.state) {
      requireThat(attempt < MAX_INSPECTIONS, "storage", "The profile kept changing during inspection. Try again.")
      return yield* this.checking(current, attempt + 1)
    }
    this.verified = { revision: current, at: Date.now() }
    return this.verified
  }
  private load(): State {
    const identity = readJson(this.anchor, 256)
    const state = readJson(this.file, LIMIT)
    assertState(state)
    requireThat(
      id(identity) && state.id === identity && (!this.pinned || this.pinned === identity),
      "storage",
      "Node identity changed. Reopen the selected profile.",
    )
    return state
  }
  private checkedRead(before: ProfileRevision): State {
    const state = this.load()
    requireThat(isDeepStrictEqual(this.subject(), before), "storage", "The profile changed during the read. Try again.")
    this.pinned = state.id
    return state
  }
  async initialize(state: State) {
    try {
      assertState(state)
      requireThat(!this.exists() && !this.pinned, "conflict", "This node is already initialized.")
      provisionDirectory(this.dir)
      await withProjectLock(this.dir, () => {
        requireThat(!this.exists(), "conflict", "This node is already initialized.")
        assertLease(this.dir)
        prepareNewDirectory(this.dir)
        createProtected(this.setup, state)
        createProtected(this.anchor, state.id)
        createProtected(this.file, state)
        unlinkSync(this.setup)
      })
      this.check()
      this.pinned = state.id
      requireThat(this.load().id === state.id, "storage", "Could not confirm node initialization.")
    } catch (e) {
      storageError(e)
    }
  }
  /** Synchronous snapshot for the TLS credential selector. Authority is checked again under the writer lease. */
  snapshot() {
    try {
      let before = this.check().revision
      for (let attempt = 1; ; attempt++) {
        try {
          return this.checkedRead(before)
        } catch (e) {
          if (attempt >= MAX_INSPECTIONS) throw e
          const after = this.subject()
          sameProfile(before, after)
          if (after.state === before.state) throw e
          before = this.check(before).revision
        }
      }
    } catch (e) {
      return storageError(e)
    }
  }
  /** Operator reads must see a stable, verified file even while another process is publishing. */
  lockedSnapshot(): Promise<State> {
    return this.underLease((state) => state)
  }
  private async underLease<T>(use: (state: State, inspection: Inspection) => T): Promise<T> {
    try {
      const expected = process.platform === "win32" ? this.profile() : this.check().revision
      // Another process may have completed its publication while this
      // process waited. Check the actual version under the lease.
      const finish = (inspection: Inspection) => {
        // An asynchronous permission check can outlive its lease. Never enter an operator
        // callback if another writer has taken over, even for a read-only operation.
        assertLease(this.dir)
        requireThat(
          isDeepStrictEqual(this.subject(), inspection.revision),
          "storage",
          "The profile changed after inspection. Try again.",
        )
        const state = this.checkedRead(inspection.revision)
        assertLease(this.dir)
        return use(state, inspection)
      }
      if (process.platform !== "win32") return await withProjectLock(this.dir, () => finish(this.check(expected)))
      if (this.recentInspection(expected)) {
        const result = await withProjectLock(this.dir, () => {
          const current = this.profile()
          sameProfile(expected, current)
          const seen = this.recentInspection(current)
          return seen ? { value: finish(seen) } : null
        })
        if (result) return result.value
        // The file changed or the verdict expired while waiting. Nothing was read. Prepare
        // a helper outside the lock and check the new file before calling the operator once.
      }
      return await this.withHelper(expected, finish)
    } catch (e) {
      return storageError(e)
    }
  }
  transact<T>(apply: (state: State) => T): Promise<T> {
    return this.underLease((state, { revision: before, at }) => {
      const finishReceipts = beginReceipts(state, this.dir, this.receipts)
      let publishing = false
      try {
        const cleanup = retiredCredentials(state, this.dir)
        const original = JSON.stringify(state)
        const result = apply(state)
        if (result instanceof Promise)
          throw new NetworkError("invalid", "Asynchronous work cannot run inside a node write.")
        if (original === JSON.stringify(state)) return result
        state.revision++
        assertState(state)
        const payload = JSON.stringify(state) + "\n"
        requireThat(Buffer.byteLength(payload) <= LIMIT, "capacity", "Messaging store is full. No changes were made.")
        requireThat(
          isDeepStrictEqual(before, this.subject()),
          "conflict",
          "Messaging records changed. Reload and retry.",
        )
        assertLease(this.dir)
        publishing = true
        writePrivateFile(this.file, payload)
        this.verified = { revision: this.subject(), at }
        try {
          requireThat(
            isDeepStrictEqual(this.load(), state),
            "uncertain",
            "A write could not be confirmed. Check the current result before retrying.",
          )
        } catch {
          throw new NetworkError(
            "uncertain",
            "A write could not be confirmed. Check the current result before retrying.",
          )
        }
        finishReceipts(true)
        cleanup()
        return result
      } finally {
        if (!publishing) finishReceipts(false)
      }
    })
  }
}
