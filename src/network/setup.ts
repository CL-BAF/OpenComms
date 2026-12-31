/** First-run recovery is limited to the three empty records in this exact order. */
import {
  closeSync,
  fstatSync,
  linkSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
} from "node:fs"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { documentRevision } from "../core/atomic-file.js"
import { assertLease, emptyLockClaim } from "../core/project-lock.js"
import { assertNoRedirect, evaluateWindowsAcl, inspectWindows, readControl, verifyPrivate } from "../service/state.js"
import { requireThat } from "./contract.js"
import { assertState, type State } from "./model.js"
import { createProtected, readJson } from "./private.js"

export const SETUP = "setup.json"
export const ANCHOR = "identity.json"
export const STATE = "node.json"
const order = [SETUP, ANCHOR, STATE]
const staging = /^\.oc\.[1-9]\d{0,9}\.[0-9a-f]{24}\.tmp$/
const preserved = (name: string) => name.endsWith(".partial") && staging.test(name.slice(0, -8))
const issue = "Setup is inconsistent. Preserve the files for recovery."
const check = (valid: unknown) => requireThat(valid, "storage", issue)
const names = (dir: string) =>
  readdirSync(dir)
    .filter((n) => n !== ".state.lock" && !preserved(n) && !emptyLockClaim(dir, n))
    .sort()

/** An unpublished first write carries no identity. Only the confirmed init path may set its partial bytes aside. */
export function prepareNewDirectory(dir: string) {
  assertLease(dir)
  if (names(dir).length) {
    const interrupted = inspectSetup(dir)
    if (interrupted?.state === null) interrupted.finish()
  }
  requireThat(
    !names(dir).length,
    "storage",
    "The node folder is not empty. Preserve it and check setup before initializing.",
  )
}

/**
 * createPrivateFile may stop after linkSync and before dropping its temporary name. This is the only
 * reader that permits two names. Both must name exactly the same private object in this directory.
 * The service's normal state, credential and receipt readers always retain their single-link rule.
 */
function readPair(final: string, temp: string) {
  const a = lstatSync(final, { bigint: true }),
    b = lstatSync(temp, { bigint: true })
  check(
    a.isFile() &&
      b.isFile() &&
      !a.isSymbolicLink() &&
      !b.isSymbolicLink() &&
      a.nlink === 2n &&
      b.nlink === 2n &&
      a.dev === b.dev &&
      a.ino === b.ino &&
      a.ino !== 0n &&
      a.size > 0n &&
      a.size <= 4096n,
  )
  if (process.platform === "win32") {
    const paths = [realpathSync.native(final), realpathSync.native(temp)]
    evaluateWindowsAcl(inspectWindows(paths), paths)
  } else check(a.uid === BigInt(process.getuid!()) && (a.mode & 0o077n) === 0n)
  const fd = openSync(final, "r")
  try {
    const opened = fstatSync(fd, { bigint: true })
    check(
      opened.ino === a.ino &&
        (process.platform === "win32" || opened.dev === a.dev) &&
        opened.nlink === 2n &&
        opened.size === a.size,
    )
    const data = Buffer.alloc(Number(a.size) + 1)
    check(readSync(fd, data, 0, data.length, 0) === Number(a.size))
    return JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(data.subarray(0, -1))) as unknown
  } finally {
    closeSync(fd)
  }
}

function emptyJournal(state: unknown): asserts state is State {
  assertState(state)
  check(
    state.revision === 1 &&
      !state.listener &&
      !state.paused &&
      state.retired_audit === 0 &&
      [
        state.agents,
        state.channels,
        state.peers,
        state.messages,
        state.tasks,
        state.receipts,
        state.archives,
        state.invitations,
      ].every((rows) => !rows.length) &&
      state.audit.length === 1 &&
      state.audit[0]?.action === "node.init",
  )
}

export function inspectSetup(dir: string) {
  assertNoRedirect(dir)
  const published = lstatSync(join(dir, STATE), { throwIfNoEntry: false })
  if (published?.nlink === 1 || !lstatSync(dir, { throwIfNoEntry: false })) return null
  const files = names(dir)
  const extras = files.filter((f) => !order.includes(f))
  const tmp = extras[0]
  if (!files.includes(SETUP) && (!tmp || !staging.test(tmp) || files.includes(ANCHOR) || published)) return null
  check(extras.length <= 1 && (!tmp || staging.test(tmp)))
  const count = files.length - extras.length
  check(order.slice(0, count).every((f) => files.includes(f)))
  const temporary = tmp ? join(dir, tmp) : null
  const linked = temporary && lstatSync(temporary).nlink === 2
  const target = order[linked ? count - 1 : count]
  check(count <= 3 && (!tmp || target))
  const solo = files.filter((f) => !linked || (f !== target && f !== tmp))
  const revision = () => files.map((f) => documentRevision(join(dir, f), 4096))
  const before = revision()
  verifyPrivate(dir, solo)
  const contents = order
    .slice(0, count)
    .map((f) => (linked && f === target ? readPair(join(dir, f), temporary!) : readJson(join(dir, f))))
  const unchanged = () => check(isDeepStrictEqual(before, revision()) && isDeepStrictEqual(files, names(dir)))
  let partial = false
  if (temporary && !linked) {
    const bytes = readControl(temporary, 4096)
    requireThat(bytes, "storage", issue)
    try {
      contents.push(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes)))
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      if (!count) {
        // No published journal, anchor or node exists. Preserve the fragment for inspection.
        const start = Buffer.from('{"schema":1,"id":"')
        check(start.subarray(0, bytes.length).equals(bytes.subarray(0, start.length)))
        unchanged()
        return {
          state: null,
          finish() {
            assertLease(dir)
            unchanged()
            const to = temporary + ".partial"
            check(!lstatSync(to, { throwIfNoEntry: false }))
            renameSync(temporary, to)
          },
        }
      }
      // The confirmed journal supplies every byte. A different or unrelated file is never consumed.
      const journal = contents[0]
      emptyJournal(journal)
      const expected = Buffer.from(JSON.stringify(target === ANCHOR ? journal.id : journal) + "\n")
      check(bytes.length < expected.length && expected.subarray(0, bytes.length).equals(bytes))
      partial = true
    }
  }
  unchanged()
  const state = contents[0]
  emptyJournal(state)
  check(
    contents.length <= 3 &&
      (contents.length < 2 || contents[1] === state.id) &&
      (contents.length < 3 || isDeepStrictEqual(contents[2], state)),
  )
  return {
    state,
    finish() {
      assertLease(dir)
      unchanged()
      if (temporary) {
        if (!linked && !partial) linkSync(temporary, join(dir, target!))
        unlinkSync(temporary)
      }
      if (contents.length < 2) createProtected(join(dir, ANCHOR), state.id)
      if (contents.length < 3) createProtected(join(dir, STATE), state)
      check(isDeepStrictEqual(readJson(join(dir, STATE)), state) && readJson(join(dir, ANCHOR)) === state.id)
      unlinkSync(join(dir, SETUP))
    },
  }
}
