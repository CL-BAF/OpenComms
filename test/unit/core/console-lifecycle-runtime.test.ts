/**
 * What a console stop relies on from the native runtime (OC21-A22-S): the typed distinction between a close failure a later close
 * can repair (a contended save or release) and one it cannot (a runtime displaced, or its folder removed, with unsaved state).
 * Every case here uses REAL runtimes, real files and a real second writer: nothing is injected. Disposable folders only.
 */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import { RuntimeHost } from "../../../src/runtime/host.js"
import { NativeRuntime, RuntimeError } from "../../../src/runtime/runtime.js"
import { defaultSettings } from "../../../src/runtime/settings.js"

function project(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "oc-lifecycle-rt-"))
  const dir = join(root, "project")
  mkdirSync(dir)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return dir
}
const runtimeDir = (dir: string) => join(dir, ".opencomms", "runtime")
const lockPath = (dir: string) => join(runtimeDir(dir), "runtime.lock")
const statePath = (dir: string) => join(runtimeDir(dir), "state.json")
const deps = () => ({
  loadSettings: () => defaultSettings(),
  saveSettings: (settings: ReturnType<typeof defaultSettings>) => settings,
  credentials: new CredentialStore(new MemoryBackend(), {}),
})
const open = (dir: string) => new NativeRuntime({ projectDir: dir, ...deps() })
const makeDirty = (runtime: NativeRuntime, label: string) => runtime.notify("info", label, label)
const diskNotes = (dir: string) =>
  (JSON.parse(readFileSync(statePath(dir), "utf8")) as { notifications: Array<{ title: string }> }).notifications.map(
    (n) => n.title,
  )
const blockMutex = (dir: string) => {
  const blocker = join(runtimeDir(dir), ".state.lock")
  writeFileSync(blocker, `${process.pid}@${Date.now()}@${"a".repeat(32)}`)
  return () => rmSync(blocker)
}
const retryable = (error: unknown) => (error as RuntimeError).detail?.retryable === true
const busy = (error: unknown) => error instanceof RuntimeError && error.code === "busy"
const task = (title: string) => ({
  title,
  description: title,
  criteria: [],
  priority: "normal" as const,
  depends_on: [],
  assign_to: null,
})
/** A lock whose owner has exited, as after a crash: the next open takes the project over and displaces the old owner. */
function forgeStaleLock(dir: string): void {
  const dead = spawnSync(process.execPath, ["-e", "0"]).pid
  assert.ok(dead)
  writeFileSync(lockPath(dir), JSON.stringify({ pid: dead, nonce: "stale-owner", at: 1 }))
}

test("a close blocked by a live writer while saving is typed retryable, keeps its dirty state, and a later close really saves it", async (t) => {
  const dir = project(t)
  const a = open(dir)
  a.createTask("user", task("A1"))
  makeDirty(a, "unsaved")
  const unblock = blockMutex(dir)
  const error = await a.close().then(
    () => null,
    (e) => e,
  )
  assert.ok(busy(error), "reported as busy")
  assert.equal(retryable(error), true, "the runtime says, in a typed field, that a retry can repair this")
  assert.ok(!diskNotes(dir).includes("unsaved"), "the change is not on disk yet and was not dropped as clean")
  unblock()
  await a.close()
  assert.ok(diskNotes(dir).includes("unsaved"), "the retry saved it for real")
  assert.equal(existsSync(lockPath(dir)), false)
})

test("a clean close blocked while releasing the lock is typed retryable, and the retry releases it", async (t) => {
  const dir = project(t)
  const a = open(dir)
  a.createTask("user", task("A1"))
  const unblock = blockMutex(dir)
  const error = await a.close().then(
    () => null,
    (e) => e,
  )
  assert.ok(busy(error))
  assert.equal(retryable(error), true)
  assert.equal(existsSync(lockPath(dir)), true, "the lock is still held by the failed close")
  unblock()
  await a.close()
  assert.equal(existsSync(lockPath(dir)), false)
})

test("a displaced runtime with unsaved state fails TERMINALLY: no retryable mark, the successor is untouched, and a second close is only a no-op", async (t) => {
  const dir = project(t)
  const a = open(dir)
  a.createTask("user", task("A1"))
  makeDirty(a, "X-never-durable")
  forgeStaleLock(dir)
  const b = open(dir) // takes the project over: a is displaced
  b.createTask("user", task("B1"))
  const successorBefore = readFileSync(statePath(dir), "utf8")
  const error = await a.close().then(
    () => null,
    (e) => e,
  )
  assert.ok(busy(error), "a displaced close with unsaved state is reported")
  assert.equal(retryable(error), false, "and it is NOT marked retryable: nothing a retry does can save it")
  assert.equal(readFileSync(statePath(dir), "utf8"), successorBefore, "the successor's state was never touched")
  assert.ok(!diskNotes(dir).includes("X-never-durable"))
  // This is the hazard the console must not trip over: after the failed close the runtime is marked closed, so another
  // close() returns at once and would look like success. The console therefore never asks again for a failure not typed retryable.
  await a.close()
  assert.ok(!diskNotes(dir).includes("X-never-durable"), "the second close saved nothing: the write is still lost")
  await b.close()
})

test("a removed runtime folder with unsaved state is terminal, and the folder is never recreated", async (t) => {
  const dir = project(t)
  const a = open(dir)
  a.createTask("user", task("A1"))
  makeDirty(a, "lost")
  rmSync(runtimeDir(dir), { recursive: true, force: true })
  const error = await a.close().then(
    () => null,
    (e) => e,
  )
  assert.ok(busy(error))
  assert.equal(retryable(error), false)
  assert.equal(existsSync(runtimeDir(dir)), false)
})

test("the host reports a terminal failure even when a retryable one came first, and keeps the retryable runtime for a retry", async (t) => {
  const first = project(t)
  const second = project(t)
  const host = new RuntimeHost({ deps: deps() })
  await host.select(first)
  makeDirty(host.get(), "dirty-retryable")
  const unblock = blockMutex(first)
  // The first runtime fails to close for a retryable reason and stays retiring.
  const early = await host.select(second).then(
    () => null,
    (e) => e,
  )
  assert.equal(retryable(early), true)
  // The second runtime is then displaced with unsaved state: a terminal loss.
  makeDirty(host.get(), "lost-terminal")
  forgeStaleLock(second)
  const successor = open(second)
  successor.createTask("user", task("successor"))
  const successorBefore = readFileSync(statePath(second), "utf8")
  // One drain now sees BOTH: the retryable one (earlier in the set) and the terminal one. The terminal one is what is reported.
  const both = await host.select(null).then(
    () => null,
    (e) => e,
  )
  assert.ok(both)
  assert.equal(retryable(both), false, "a terminal loss is never hidden behind an earlier retryable failure")
  assert.equal(readFileSync(statePath(second), "utf8"), successorBefore, "the successor's state is untouched")
  // The retryable runtime is still held, still retryable, and a retry really saves it once the writer is gone.
  const again = await host.close().then(
    () => null,
    (e) => e,
  )
  assert.equal(retryable(again), true)
  unblock()
  await host.close()
  assert.ok(diskNotes(first).includes("dirty-retryable"))
  await successor.close()
})

test("a terminal failure is reported by the drain that first sees it; the host does not remember it for a later drain", async (t) => {
  // Documents the host's existing behaviour that the console cannot see past: a displaced runtime marks itself closed, so a
  // second drain finds nothing to close. The console records its own first sighting in the step state instead.
  const dir = project(t)
  const other = project(t)
  const host = new RuntimeHost({ deps: deps() })
  await host.select(dir)
  makeDirty(host.get(), "lost")
  forgeStaleLock(dir)
  const successor = open(dir)
  successor.createTask("user", task("successor"))
  const first = await host.select(other).then(
    () => null,
    (e) => e,
  )
  assert.ok(first)
  assert.equal(retryable(first), false)
  await host.close() // the second drain succeeds: the loss is no longer visible from here
  await successor.close()
})
