/**
 * OC21-A06-E6: the lease's record is read bounded and checked at the moment of use. An oversized, linked, swapped,
 * corrupt, truncated or vanished record is refused or reported honestly and never taken over, removed or trusted.
 */
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { OWNER_RECORD_LIMIT, OwnershipError, RuntimeLease } from "../../../src/runtime/ownership.js"

function folder(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "oc-lease-read-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return { dir, lock: join(dir, "runtime.lock") }
}
const DEAD = 2 ** 22 + 1

test("an exact record is held, verified, and released only by its owner", (t) => {
  const { dir, lock } = folder(t)
  const lease = new RuntimeLease(dir)
  lease.acquire()
  assert.equal(lease.verify(), true)
  assert.ok(readFileSync(lock, "utf8").length < OWNER_RECORD_LIMIT)
  assert.equal(lease.release(), "released")
  assert.equal(existsSync(lock), false)
})

test("a dead owner's ordinary record is replaced; every ambiguous record is refused and left exactly as found", (t) => {
  const cases: Array<[string, string | Buffer]> = [
    [
      "oversized valid json with a dead pid",
      JSON.stringify({ pid: DEAD, nonce: "n", at: 1, pad: "x".repeat(OWNER_RECORD_LIMIT) }),
    ],
    ["corrupt", "{ not json"],
    ["truncated", JSON.stringify({ pid: DEAD, nonce: "n", at: 1 }).slice(0, 12)],
    ["empty", ""],
    ["wrong shape", JSON.stringify(["pid", DEAD])],
    ["no pid", JSON.stringify({ nonce: "n" })],
    ["binary", Buffer.from([0xff, 0xfe, 0x00, 0x7b])],
  ]
  for (const [label, content] of cases) {
    const { dir, lock } = folder(t)
    writeFileSync(lock, content)
    const before = readFileSync(lock)
    const lease = new RuntimeLease(dir)
    assert.throws(
      () => lease.acquire(),
      (error: unknown) => error instanceof OwnershipError && error.kind === "busy",
      label,
    )
    assert.deepEqual(readFileSync(lock), before, `${label}: left exactly as found`)
    assert.equal(lease.verify(), false)
    assert.equal(lease.release(), "not_owner")
    assert.deepEqual(readFileSync(lock), before, `${label}: never removed by a non-owner`)
  }
  // The ordinary dead-owner record is the one that is conclusively replaceable.
  const { dir, lock } = folder(t)
  writeFileSync(lock, JSON.stringify({ pid: DEAD, nonce: "old", at: 1 }))
  const lease = new RuntimeLease(dir)
  lease.acquire()
  assert.equal(lease.verify(), true)
  assert.match(readFileSync(lock, "utf8"), new RegExp(lease.nonce))
})

test("a live owner's record at the limit is read; one byte over is not", (t) => {
  const record = JSON.stringify({ pid: process.pid, nonce: "other", at: 1 })
  const exact = record + " ".repeat(OWNER_RECORD_LIMIT - Buffer.byteLength(record)) // whitespace is valid JSON
  assert.equal(Buffer.byteLength(exact), OWNER_RECORD_LIMIT)
  const at = folder(t)
  writeFileSync(at.lock, exact)
  assert.throws(
    () => new RuntimeLease(at.dir).acquire(),
    (error: unknown) => error instanceof OwnershipError && error.kind === "busy" && error.owner_pid === process.pid,
    "at the limit the live owner is recognised",
  )
  const over = folder(t)
  writeFileSync(over.lock, exact + " ")
  assert.throws(
    () => new RuntimeLease(over.dir).acquire(),
    (error: unknown) => error instanceof OwnershipError && error.kind === "busy" && error.owner_pid === undefined,
    "one byte over is unreadable, not a live owner and not a dead one",
  )
})

test("an incomplete, mistyped or extended record is never replaced, taken over or removed, even with a dead owner", (t) => {
  const bad: Array<[string, unknown]> = [
    ["no at", { pid: DEAD, nonce: "n" }],
    ["no nonce", { pid: DEAD, at: 1 }],
    ["null nonce", { pid: DEAD, nonce: null, at: 1 }],
    ["only a dead pid", { pid: DEAD }],
    ["at of the wrong type", { pid: DEAD, nonce: "n", at: "1" }],
    ["a fractional pid", { pid: 1.5, nonce: "n", at: 1 }],
    ["a zero pid", { pid: 0, nonce: "n", at: 1 }],
    ["an extra field", { pid: DEAD, nonce: "n", at: 1, more: true }],
    ["a pid as text", { pid: String(DEAD), nonce: "n", at: 1 }],
  ]
  for (const [label, value] of bad) {
    const { dir, lock } = folder(t)
    writeFileSync(lock, JSON.stringify(value))
    const before = readFileSync(lock)
    assert.throws(
      () => new RuntimeLease(dir).acquire(),
      (e: unknown) => e instanceof OwnershipError && e.kind === "busy",
      label,
    )
    assert.deepEqual(readFileSync(lock), before, `${label}: left exactly as found`)
  }
})

test("a held lease whose record is rewritten in place keeping the nonce is no longer owned: verify, fence and release all refuse it", (t) => {
  type Original = { pid: number; nonce: string; at: number }
  // Every rewrite keeps the original's other fields, so each one differs from the original in exactly one respect.
  // `complete` says whether the rewritten record is a complete, valid lease record (checked independently below):
  // the shape cases are refused for their shape, the two complete ones only because the owner evidence differs.
  const rewrites: Array<[string, (o: Original) => unknown, boolean]> = [
    ["missing pid", ({ nonce, at }) => ({ nonce, at }), false],
    ["missing at", ({ pid, nonce }) => ({ pid, nonce }), false],
    ["at of the wrong type", ({ pid, nonce, at }) => ({ pid, nonce, at: String(at) }), false],
    ["an extra field", (o) => ({ ...o, extra: 1 }), false],
    ["null nonce", ({ pid, at }) => ({ pid, nonce: null, at }), false],
    ["pid changed to a dead one", ({ nonce, at }) => ({ pid: DEAD, nonce, at }), true],
    ["time changed by one unit", ({ pid, nonce, at }) => ({ pid, nonce, at: at + 1 }), true],
  ]
  const complete = (value: unknown): boolean => {
    const v = value as Record<string, unknown>
    return (
      !!v &&
      typeof v === "object" &&
      Object.keys(v).sort().join() === "at,nonce,pid" &&
      Number.isSafeInteger(v["pid"]) &&
      (v["pid"] as number) > 0 &&
      typeof v["nonce"] === "string" &&
      v["nonce"].length > 0 &&
      Number.isSafeInteger(v["at"]) &&
      (v["at"] as number) >= 0
    )
  }
  for (const [label, rewrite, shapeOk] of rewrites) {
    for (const first of ["verify", "fence", "release"] as const) {
      const { dir, lock } = folder(t)
      const lease = new RuntimeLease(dir)
      lease.acquire()
      const original = JSON.parse(readFileSync(lock, "utf8")) as Original
      assert.equal(complete(original), true, "the original is a complete record")
      const rewritten = rewrite(original)
      assert.equal(
        complete(rewritten),
        shapeOk,
        `${label}: its shape is ${shapeOk ? "complete" : "incomplete"} by itself`,
      )
      assert.notDeepEqual(rewritten, original, `${label}: it really differs`)
      writeFileSync(lock, JSON.stringify(rewritten))
      const bytes = readFileSync(lock)
      if (first === "verify") assert.equal(lease.verify(), false, label)
      if (first === "fence")
        assert.throws(
          () => lease.fenced(() => "wrote"),
          (e: unknown) => e instanceof OwnershipError && e.kind === "displaced",
          label,
        )
      // In the "release" order release is the very first thing done: without any earlier fence or verify.
      assert.equal(lease.release(), "not_owner", `${label} (${first})`)
      assert.deepEqual(readFileSync(lock), bytes, `${label} (${first}): the record was not removed`)
      // A fresh lease refuses to take over anything that is not a complete record of a gone owner. The complete
      // record with a dead pid is the valid stale case, covered by its own test below.
      if (label === "pid changed to a dead one") continue
      assert.throws(
        () => new RuntimeLease(dir).acquire(),
        (e: unknown) => e instanceof OwnershipError && e.kind === "busy",
        label,
      )
      assert.deepEqual(readFileSync(lock), bytes, `${label}: still left as found`)
    }
  }
})

test("the owner's pid changed to a dead process with the same nonce is not owned, and a complete dead-owner record is then replaced once by a successor", (t) => {
  const { dir, lock } = folder(t)
  const lease = new RuntimeLease(dir)
  lease.acquire()
  const record = JSON.parse(readFileSync(lock, "utf8")) as { pid: number; nonce: string; at: number }
  writeFileSync(lock, JSON.stringify({ ...record, pid: DEAD }))
  assert.equal(lease.owns(), false)
  assert.throws(
    () => lease.fenced(() => "wrote"),
    (e: unknown) => e instanceof OwnershipError,
  )
  // A complete record of a conclusively dead owner is the one valid stale case: a new instance replaces it, once.
  const successor = new RuntimeLease(dir)
  successor.acquire()
  assert.equal(successor.verify(), true)
  assert.equal(lease.verify(), false, "the first instance does not get it back")
  assert.equal(lease.release(), "not_owner")
  assert.equal(successor.verify(), true, "and its release did not remove the successor's lease")
})

test("held, then the record is swapped, made huge, truncated, corrupted, linked or removed: verify and fenced refuse, release never removes it", (t) => {
  const mutations: Array<[string, (lock: string, dir: string) => void]> = [
    [
      "swapped to another owner",
      (lock) => writeFileSync(lock, JSON.stringify({ pid: process.pid, nonce: "successor", at: 2 })),
    ],
    [
      "made huge",
      (lock) => writeFileSync(lock, JSON.stringify({ nonce: "x", pad: "x".repeat(OWNER_RECORD_LIMIT * 4) })),
    ],
    ["truncated", (lock) => writeFileSync(lock, readFileSync(lock, "utf8").slice(0, 9))],
    ["corrupted", (lock) => writeFileSync(lock, "garbage")],
    ["removed", (lock) => rmSync(lock)],
  ]
  for (const [label, change] of mutations) {
    const { dir, lock } = folder(t)
    const lease = new RuntimeLease(dir)
    lease.acquire()
    change(lock, dir)
    assert.equal(lease.verify(), false, label)
    assert.equal(lease.owns(), false, label)
    assert.throws(
      () => lease.fenced(() => "wrote"),
      (error: unknown) => error instanceof OwnershipError,
      label,
    )
    const survives = existsSync(lock)
    const bytes = survives ? readFileSync(lock) : null
    lease.release()
    assert.equal(existsSync(lock), survives, `${label}: release did not remove what it does not own`)
    if (bytes) assert.deepEqual(readFileSync(lock), bytes)
  }
})

test("a link carrying the right nonce is still not the held file, and its target is never touched", (t) => {
  const { dir, lock } = folder(t)
  const lease = new RuntimeLease(dir)
  lease.acquire()
  const target = join(dir, "elsewhere.lock")
  writeFileSync(target, JSON.stringify({ pid: process.pid, nonce: lease.nonce, at: 1 }))
  rmSync(lock)
  try {
    symlinkSync(target, lock)
  } catch {
    return t.skip("links cannot be created here (the swap, size and removal cases ran)")
  }
  assert.equal(lease.verify(), false, "a link carrying the right nonce is still not the held file")
  lease.release()
  assert.ok(existsSync(target), "the link target was never touched")
})
