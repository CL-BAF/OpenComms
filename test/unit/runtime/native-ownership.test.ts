/**
 * Single-writer ownership of the native runtime (OC21-A01, X09).
 *
 * Several tests need an owner that is conclusively gone. A same-process
 * instance shares our PID and always looks alive, so a stale owner is made by
 * overwriting runtime.lock with the PID of a child that has already exited.
 */
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import { OwnershipError, RuntimeLease } from "../../../src/runtime/ownership.js"
import { MASTER_ID, NativeRuntime, RuntimeError } from "../../../src/runtime/runtime.js"
import { defaultSettings, validSettings } from "../../../src/runtime/settings.js"
import { isMaster, lastToolResult, lastUser, ScriptedAdapter, type Script } from "./scripted-provider.js"

const RUNTIME_URL = new URL("../../../src/runtime/runtime.js", import.meta.url).href
const SETTINGS_URL = new URL("../../../src/runtime/settings.js", import.meta.url).href
const CREDENTIALS_URL = new URL("../../../src/runtime/credentials.js", import.meta.url).href

function project(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "oc-own-"))
  const dir = join(root, "project")
  mkdirSync(dir)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return dir
}

const runtimeDir = (dir: string) => join(dir, ".opencomms", "runtime")
const lockPath = (dir: string) => join(runtimeDir(dir), "runtime.lock")
const statePath = (dir: string) => join(runtimeDir(dir), "state.json")

function open(dir: string): NativeRuntime {
  return new NativeRuntime({
    projectDir: dir,
    loadSettings: () => defaultSettings(),
    saveSettings: (settings) => settings,
    credentials: new CredentialStore(new MemoryBackend(), {}),
  })
}

function addTask(runtime: NativeRuntime, title: string): void {
  runtime.createTask("user", {
    title,
    description: title,
    criteria: [],
    priority: "normal",
    depends_on: [],
    assign_to: null,
  })
}

/** A change that is saved by the background timer, since a task create is now durable before it returns. */
const makeDirty = (runtime: NativeRuntime, label: string) => runtime.notify("info", label, label)
const diskNotes = (dir: string) =>
  (JSON.parse(readFileSync(statePath(dir), "utf8")) as { notifications: Array<{ title: string }> }).notifications.map(
    (n) => n.title,
  )

const titles = (runtime: NativeRuntime) =>
  (runtime.snapshot().tasks as Array<{ title: string }>).map((task) => task.title).sort()
const diskTitles = (dir: string) =>
  (JSON.parse(readFileSync(statePath(dir), "utf8")) as { tasks: Array<{ title: string }> }).tasks
    .map((task) => task.title)
    .sort()

/** The PID of a process that has already exited. */
function deadPid(): number {
  const result = spawnSync(process.execPath, ["-e", "0"])
  assert.ok(result.pid, "the helper process started")
  return result.pid
}

/** Replace the lock with one whose owner is gone, as after a crash. */
function forgeStaleLock(dir: string): void {
  writeFileSync(lockPath(dir), JSON.stringify({ pid: deadPid(), nonce: "stale-owner", at: 1 }))
}

const busy = (error: unknown) => error instanceof RuntimeError && error.code === "busy"

const blockMutex = (dir: string) => {
  const blocker = join(runtimeDir(dir), ".state.lock")
  writeFileSync(blocker, `${process.pid}@${Date.now()}@${"a".repeat(32)}`)
  return () => rmSync(blocker)
}

const worker = { id: "agt_one", name: "One", profile: "standard" as const, execution_mode: "autonomous" as const }
const descriptor = { operation: "write_file", resources: ["a.txt"], scope: "a.txt", summary: "Create a.txt" }

async function waitFor(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() > until) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function scripted(dir: string, script: Script): NativeRuntime {
  const settings = defaultSettings()
  settings.providers = [
    {
      id: "fake",
      kind: "openai-compatible",
      base_url: "http://127.0.0.1:9/v1",
      credential: { source: "none" },
      default_model: "scripted-model",
    },
  ]
  settings.master.provider = "fake"
  settings.master.model = "scripted-model"
  const valid = validSettings(settings)
  const adapter = new ScriptedAdapter(script)
  return new NativeRuntime({
    projectDir: dir,
    loadSettings: () => valid,
    saveSettings: (next) => next,
    credentials: new CredentialStore(new MemoryBackend(), {}),
    adapterFor: () => adapter,
  })
}

/** The master deploys a developer and gives it a task; the developer writes out.txt. */
function delegation(beforeWrite: () => void): Script {
  return (request) => {
    const last = lastToolResult(request)
    if (isMaster(request)) {
      if (last.startsWith("Deployed")) {
        const id = /as (agt_[0-9a-f]+)/.exec(last)![1]!
        return {
          calls: [
            {
              name: "create_task",
              args: { title: "Write out.txt", description: "Write hi", criteria: ["out.txt"], assign_to: id },
            },
          ],
        }
      }
      if (last.startsWith("Created")) return { text: "Assigned." }
      if (lastUser(request).includes("build it") && !last)
        return { calls: [{ name: "deploy_agent", args: { name: "Dev", template: "developer" } }] }
      return { text: "Noted." }
    }
    if (!last) {
      beforeWrite()
      return { calls: [{ name: "write_file", args: { path: "out.txt", content: "hi" } }] }
    }
    return { text: "Finished." }
  }
}

test("a late close with zero edits cannot overwrite the new owner's tasks", async (t) => {
  const dir = project(t)
  const a = open(dir)
  addTask(a, "A1")
  a.flush()
  forgeStaleLock(dir)
  const b = open(dir)
  addTask(b, "B1")
  b.flush()
  await b.close() // the new owner finishes first ...
  await a.close() // ... then the superseded instance closes late, with no edits since its last flush
  assert.deepEqual(diskTitles(dir), ["A1", "B1"])
  const c = open(dir)
  assert.deepEqual(titles(c), ["A1", "B1"])
  await c.close()
})

for (const order of ["superseded first", "new owner first"] as const) {
  test(`both instances close in either order (${order}) and no task is lost`, async (t) => {
    const dir = project(t)
    const a = open(dir)
    addTask(a, "A1")
    a.flush()
    forgeStaleLock(dir)
    const b = open(dir)
    addTask(b, "B1")
    b.flush()
    if (order === "superseded first") {
      await a.close()
      assert.ok(existsSync(lockPath(dir)), "the superseded instance leaves the successor's lock alone")
      await b.close()
    } else {
      await b.close()
      assert.equal(existsSync(lockPath(dir)), false, "the owner released its lock")
      await a.close()
      assert.equal(existsSync(lockPath(dir)), false, "a late close does not recreate or hold a lock")
    }
    assert.deepEqual(diskTitles(dir), ["A1", "B1"])
    const c = open(dir)
    assert.deepEqual(titles(c), ["A1", "B1"])
    await c.close()
  })
}

test("an active owner refuses a second instance and keeps its lock", async (t) => {
  const dir = project(t)
  const a = open(dir)
  const before = readFileSync(lockPath(dir), "utf8")
  assert.throws(
    () => open(dir),
    (error: unknown) => busy(error) && /already running/.test(String(error)),
  )
  assert.equal(readFileSync(lockPath(dir), "utf8"), before)
  addTask(a, "A1")
  a.flush()
  await a.close()
  assert.deepEqual(diskTitles(dir), ["A1"])
})

test("a stale owner is taken over and the lock keeps its payload shape", async (t) => {
  const dir = project(t)
  const a = open(dir)
  addTask(a, "A1")
  a.flush()
  forgeStaleLock(dir)
  const b = open(dir)
  const lock = JSON.parse(readFileSync(lockPath(dir), "utf8")) as Record<string, unknown>
  assert.deepEqual(Object.keys(lock).sort(), ["at", "nonce", "pid"])
  assert.equal(lock.pid, process.pid)
  assert.notEqual(lock.nonce, "stale-owner")
  assert.deepEqual(titles(b), ["A1"], "the successor starts from the last committed state")
  await b.close()
  await a.close()
})

test("a superseded instance cannot commit, and says so", async (t) => {
  const dir = project(t)
  const a = open(dir)
  addTask(a, "A1")
  a.flush()
  forgeStaleLock(dir)
  const b = open(dir)
  addTask(b, "B1")
  b.flush()
  assert.throws(() => addTask(a, "late"), busy)
  assert.throws(
    () => a.flush(),
    (error: unknown) => busy(error) && /no longer owns/i.test(String(error)),
  )
  assert.deepEqual(diskTitles(dir), ["A1", "B1"])
  await a.close() // the refused task was never acknowledged, so nothing durable is lost
  await b.close()
  assert.deepEqual(diskTitles(dir), ["A1", "B1"])
})

test("a zero-edit close of the current owner does not rewrite the state file", async (t) => {
  const dir = project(t)
  const a = open(dir)
  addTask(a, "A1")
  a.flush()
  const before = statSync(statePath(dir), { bigint: true })
  const bytes = readFileSync(statePath(dir), "utf8")
  await a.close()
  const after = statSync(statePath(dir), { bigint: true })
  assert.equal(after.ino, before.ino)
  assert.equal(readFileSync(statePath(dir), "utf8"), bytes)
})

test("permission and conversation writes are refused after displacement", async (t) => {
  const dir = project(t)
  const a = open(dir)
  a.conversations.append(MASTER_ID, { at: 1, message: { role: "user", content: "first" }, source: "user" })
  const worker = { id: "agt_one", name: "One", profile: "standard" as const, execution_mode: "autonomous" as const }
  const descriptor = { operation: "write_file", resources: ["a.txt"], scope: "a.txt", summary: "Create a.txt" }
  const pending = a.permissions.request(worker, "write_file", "write", descriptor, {}, "needed")
  a.flush()
  forgeStaleLock(dir)
  const b = open(dir)
  b.conversations.append(MASTER_ID, { at: 2, message: { role: "user", content: "second" }, source: "user" })
  const conversationFile = join(runtimeDir(dir), "agents", MASTER_ID, "conversation.jsonl")
  const permissionFile = join(runtimeDir(dir), "permissions.json")
  const auditFile = join(runtimeDir(dir), "permission-audit.jsonl")
  const snapshot = () => [conversationFile, permissionFile, auditFile].map((file) => readFileSync(file, "utf8"))
  const before = snapshot()
  const refused = /no longer owns/i
  assert.throws(
    () => a.conversations.append(MASTER_ID, { at: 3, message: { role: "user", content: "late" }, source: "user" }),
    refused,
  )
  assert.throws(() => a.conversations.replace(MASTER_ID, []), refused)
  assert.throws(
    () => a.permissions.addRule({ agent: "*", tool: "*", scope: "*", effect: "allow" }),
    refused,
    "a standing rule cannot be written by a superseded instance",
  )
  assert.throws(
    () => a.permissions.addRule({ agent: "*", tool: "write_file", scope: "a.txt", effect: "deny" }),
    refused,
  )
  assert.equal(a.permissions.view().unsaved_policy, undefined)
  assert.match(String(a.permissions.decide(pending.request.id, "persistent")), refused, "a late approval is refused")
  assert.deepEqual(snapshot(), before, "nothing was written to disk")
  assert.equal((await pending.decision).allowed, false, "the abandoned request never resolves as allowed")
  await b.close()
  await a.close().catch(() => undefined)
})

test("a blocked flush on close is reported and the dirty state stays recoverable", async (t) => {
  const dir = project(t)
  const a = open(dir)
  addTask(a, "A1")
  a.flush()
  makeDirty(a, "dirty")
  // A live writer holds the runtime mutex, so the flush cannot take it.
  const blocker = join(runtimeDir(dir), ".state.lock")
  writeFileSync(blocker, `${process.pid}@${Date.now()}@${"a".repeat(32)}`)
  await assert.rejects(a.close(), busy)
  assert.ok(!diskNotes(dir).includes("dirty"), "the dirty change was not silently dropped as clean")
  rmSync(blocker)
  await a.close()
  assert.ok(diskNotes(dir).includes("dirty"))
  assert.deepEqual(diskTitles(dir), ["A1"])
})

test("a clean close blocked by a live writer is reported, stays retryable, then releases the lock", async (t) => {
  const dir = project(t)
  const a = open(dir)
  addTask(a, "A1")
  a.flush()
  const blocker = join(runtimeDir(dir), ".state.lock")
  writeFileSync(blocker, `${process.pid}@${Date.now()}@${"a".repeat(32)}`)
  await assert.rejects(a.close(), busy)
  assert.ok(existsSync(lockPath(dir)), "the lock is not stranded or dropped by the failed close")
  rmSync(blocker)
  assert.throws(() => open(dir), busy, "the instance still owns the project until a close succeeds")
  await a.close()
  assert.equal(existsSync(lockPath(dir)), false)
  const c = open(dir)
  assert.deepEqual(titles(c), ["A1"])
  await c.close()
})

test("changes after close are refused instead of silently dropped", async (t) => {
  const dir = project(t)
  const a = open(dir)
  addTask(a, "A1")
  await a.close()
  assert.throws(
    () => addTask(a, "late"),
    (error: unknown) => error instanceof RuntimeError && /closed/.test(error.message),
  )
  assert.deepEqual(diskTitles(dir), ["A1"])
})

test("a permanent background save error is bounded, reported once and recoverable", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const dir = project(t)
  const a = open(dir)
  addTask(a, "A1")
  a.flush()
  rmSync(statePath(dir))
  mkdirSync(statePath(dir)) // a directory where the file belongs: every write fails
  makeDirty(a, "B1")
  assert.throws(() => addTask(a, "refused"), RuntimeError, "a create is refused, not queued behind the failing save")
  assert.deepEqual(titles(a), ["A1"], "the refused task left no phantom in memory")
  for (let i = 0; i < 20; i++) t.mock.timers.tick(5000)
  const failures = () =>
    (a as unknown as { notifications: Array<{ title: string }> }).notifications.filter(
      (n) => n.title === "Saving failed",
    )
  assert.equal(failures().length, 1, "reported once, without a save per report")
  for (let i = 0; i < 20; i++) t.mock.timers.tick(5000)
  assert.equal(failures().length, 1, "the retry loop stopped")
  rmSync(statePath(dir), { recursive: true })
  a.flush()
  assert.ok(diskNotes(dir).includes("B1"), "the unsaved change was kept in memory and is saved once possible")
  assert.deepEqual(diskTitles(dir), ["A1"])
  addTask(a, "after recovery")
  assert.deepEqual(diskTitles(dir), ["A1", "after recovery"], "creating works again once the write path recovers")
  await a.close()
})

test("a pending background save of a superseded instance neither throws nor writes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const dir = project(t)
  const a = open(dir)
  addTask(a, "A1")
  a.flush()
  makeDirty(a, "X") // dirty, with a save timer pending
  forgeStaleLock(dir)
  const b = open(dir)
  addTask(b, "B1")
  b.flush()
  t.mock.timers.tick(1000) // the pending save runs inside a timer: it must not crash the process
  assert.deepEqual(diskTitles(dir), ["A1", "B1"])
  const titlesOf = () => (a as unknown as { notifications: Array<{ title: string }> }).notifications.map((n) => n.title)
  assert.ok(titlesOf().includes("Runtime displaced"))
  await assert.rejects(a.close(), busy) // X was never durable, and close says so
  await b.close()
  assert.deepEqual(diskTitles(dir), ["A1", "B1"])
})

test("a failed permission write confers no authority and a removed deny fails closed", async (t) => {
  const dir = project(t)
  const a = open(dir)
  const effect = () => a.permissions.check(worker, "write_file", "write", descriptor).effect
  assert.equal(effect(), "ask")

  let unblock = blockMutex(dir)
  assert.throws(() => a.permissions.addRule({ agent: "*", tool: "write_file", scope: "a.txt", effect: "allow" }))
  assert.equal(effect(), "ask", "an allow rule that was not saved is not in force")
  assert.equal(a.permissions.view().rules.length, 0)
  unblock()

  const deny = a.permissions.addRule({ agent: "*", tool: "write_file", scope: "a.txt", effect: "deny" })
  assert.equal(effect(), "deny")
  unblock = blockMutex(dir)
  assert.throws(() => a.permissions.revoke(deny.id))
  assert.equal(effect(), "deny", "a deny that could not be removed in the record stays in force")
  unblock()
  assert.equal(a.permissions.revoke(deny.id), true)

  const allow = a.permissions.addRule({ agent: "*", tool: "write_file", scope: "a.txt", effect: "allow" })
  assert.equal(effect(), "allow")
  unblock = blockMutex(dir)
  assert.throws(() => a.permissions.revoke(allow.id))
  assert.equal(effect(), "ask", "revoking an allow takes effect even when it cannot be saved")
  unblock()
  await a.close()
})

test("a decision that cannot be saved stays pending and retryable, and grants nothing meanwhile", async (t) => {
  const dir = project(t)
  const a = scripted(dir, () => ({ text: "ok" }))
  // A real, running worker: an approval is only meaningful for an agent that exists and holds the tool.
  const id = a.deploy("user", { name: "One", template: "general" }).id
  // This object bypasses the runner, so it carries the binding generation of the agent's authorized context itself: the
  // one the runner would supply, read from the disposable runtime.
  const binding = (a as unknown as { contexts: Map<string, { generation: string }> }).contexts.get(id)!.generation
  const real = { ...worker, id, binding }
  const pending = a.permissions.request(real, "write_file", "write", descriptor, {}, "needed")
  const unblock = blockMutex(dir)
  const refused = a.permissions.decide(pending.request.id, "persistent")
  assert.match(String(refused), /another writer is busy/)
  assert.equal(a.permissions.pendingRequests().length, 1, "the request did not vanish unresolved")
  assert.equal(a.permissions.check(real, "write_file", "write", descriptor).effect, "ask")
  assert.equal(a.permissions.view().rules.length, 0)
  unblock()
  assert.equal(a.permissions.decide(pending.request.id, "persistent"), null)
  assert.equal((await pending.decision).allowed, true)
  assert.equal(a.permissions.check(real, "write_file", "write", descriptor).effect, "allow")
  assert.equal(a.permissions.pendingRequests().length, 0)
  await a.close()
})

test("a runner displaced before its tool call does not run the tool", async (t) => {
  const dir = project(t)
  let successor: NativeRuntime | undefined
  const a = scripted(
    dir,
    delegation(() => {
      forgeStaleLock(dir) // another process takes the project while the developer is about to write
      successor = open(dir)
    }),
  )
  a.permissions.addRule({ agent: "*", tool: "write_file", scope: "out.txt", effect: "allow" })
  a.flush()
  a.start()
  a.chat("build it")
  await waitFor(() => successor !== undefined, "the takeover")
  await waitFor(
    () =>
      (a as unknown as { notifications: Array<{ title: string }> }).notifications.some(
        (n) => n.title === "Runtime displaced",
      ),
    "displacement to be noticed",
  )
  await a.close().catch(() => undefined)
  await successor!.close()
  assert.equal(existsSync(join(dir, "out.txt")), false, "the tool never ran")
  const audit = join(runtimeDir(dir), "permission-audit.jsonl")
  const writes = (text: string) =>
    text.split("\n").filter((line) => line.includes('"executed"') && line.includes('"write_file"'))
  assert.deepEqual(existsSync(audit) ? writes(readFileSync(audit, "utf8")) : [], [], "no write_file was ever executed")
})

test("an approval that arrives after displacement is refused and the tool never runs", async (t) => {
  const dir = project(t)
  const a = scripted(
    dir,
    delegation(() => undefined),
  )
  a.start()
  a.chat("build it")
  await waitFor(() => a.permissions.pendingRequests().length === 1, "the permission request")
  const [request] = a.permissions.pendingRequests()
  forgeStaleLock(dir)
  const successor = open(dir)
  assert.throws(
    () => a.decidePermission(request!.id, "once", {}),
    (error: unknown) => error instanceof RuntimeError && /no longer owns/i.test(error.message),
  )
  await a.close().catch(() => undefined)
  await successor.close()
  assert.equal(existsSync(join(dir, "out.txt")), false, "the late approval did not run the write")
})

test("a previous owner never takes a missing lock back, even after the successor has exited", async (t) => {
  const dir = project(t)
  const a = open(dir)
  addTask(a, "A1")
  a.flush()
  forgeStaleLock(dir)
  const b = open(dir)
  b.conversations.append(MASTER_ID, { at: 2, message: { role: "user", content: "from b" }, source: "user" })
  b.permissions.addRule({ agent: "*", tool: "write_file", scope: "b.txt", effect: "deny" })
  await b.close()
  assert.equal(existsSync(lockPath(dir)), false, "the successor has exited and removed its lock")
  const files = [
    join(runtimeDir(dir), "agents", MASTER_ID, "conversation.jsonl"),
    join(runtimeDir(dir), "permissions.json"),
    join(runtimeDir(dir), "permission-audit.jsonl"),
    statePath(dir),
  ]
  const snapshot = () => files.map((file) => readFileSync(file, "utf8"))
  const before = snapshot()
  const refused = /no longer owns/i
  assert.throws(
    () => a.conversations.append(MASTER_ID, { at: 3, message: { role: "user", content: "stale" }, source: "user" }),
    refused,
  )
  assert.throws(() => a.permissions.addRule({ agent: "*", tool: "*", scope: "*", effect: "allow" }), refused)
  assert.throws(() => addTask(a, "late"), busy)
  assert.deepEqual(snapshot(), before, "no rule, transcript, audit or state write by the previous owner")
  assert.equal(existsSync(lockPath(dir)), false, "no lease was recreated")
  await a.close() // nothing of A's was pending, so closing is clean and still leaves the lock alone
  assert.equal(existsSync(lockPath(dir)), false)
  const c = open(dir) // a fresh open is the only way back
  assert.deepEqual(titles(c), ["A1"])
  assert.equal(c.permissions.view().rules.length, 1, "the successor's rule survived")
  await c.close()
})

test("a dirty owner whose lock vanished refuses to save even though the state file is unchanged", async (t) => {
  const dir = project(t)
  const a = open(dir)
  addTask(a, "A1")
  a.flush()
  makeDirty(a, "dirty")
  rmSync(lockPath(dir)) // a successor came and went without touching state.json
  const bytes = readFileSync(statePath(dir), "utf8")
  assert.throws(
    () => a.flush(),
    (error: unknown) => busy(error) && /no longer owns/i.test(String(error)),
  )
  assert.equal(readFileSync(statePath(dir), "utf8"), bytes)
  assert.equal(existsSync(lockPath(dir)), false)
  await assert.rejects(a.close(), busy)
  assert.equal(existsSync(lockPath(dir)), false)
})

test("a clean runtime whose folder was deleted closes without recreating it", async (t) => {
  const dir = project(t)
  const a = open(dir)
  addTask(a, "A1")
  a.flush()
  rmSync(join(dir, ".opencomms"), { recursive: true, force: true })
  await a.close()
  assert.equal(existsSync(join(dir, ".opencomms")), false, "nothing was resurrected")
})

test("a dirty runtime whose folder was deleted rejects the close visibly and never recreates it", async (t) => {
  const dir = project(t)
  const a = open(dir)
  addTask(a, "A1")
  a.flush()
  makeDirty(a, "unsaved")
  rmSync(join(dir, ".opencomms"), { recursive: true, force: true })
  await assert.rejects(a.close(), (error: unknown) => busy(error) && /folder was removed/.test(String(error)))
  assert.equal(existsSync(join(dir, ".opencomms")), false, "nothing was resurrected")
  await a.close() // the instance finished closing; a second call is a no-op
})

test("two processes racing for a stale lock: exactly one wins", async (t) => {
  const script = `
    import { NativeRuntime } from ${JSON.stringify(RUNTIME_URL)}
    import { defaultSettings } from ${JSON.stringify(SETTINGS_URL)}
    import { CredentialStore, MemoryBackend } from ${JSON.stringify(CREDENTIALS_URL)}
    try {
      const runtime = new NativeRuntime({
        projectDir: process.env.OC_DIR,
        loadSettings: () => defaultSettings(),
        saveSettings: (settings) => settings,
        credentials: new CredentialStore(new MemoryBackend(), {}),
      })
      process.stdout.write("OPEN\\n")
      process.stdin.on("end", async () => { await runtime.close(); process.exit(0) })
      process.stdin.resume()
    } catch (error) {
      process.stdout.write("REFUSED " + (error && error.code) + "\\n")
      process.exit(0)
    }
  `
  const config = mkdtempSync(join(tmpdir(), "oc-own-cfg-"))
  t.after(() => rmSync(config, { recursive: true, force: true }))
  for (let round = 0; round < 3; round++) {
    const dir = project(t)
    const seed = open(dir)
    addTask(seed, "seed")
    seed.flush()
    forgeStaleLock(dir)
    const runners = [0, 1].map(() => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
        env: { ...process.env, OC_DIR: dir, OPENCOMMS_CONFIG_DIR: config },
        stdio: ["pipe", "pipe", "inherit"],
      })
      const line = new Promise<string>((resolve, reject) => {
        let output = ""
        child.stdout.on("data", (chunk: Buffer) => {
          output += chunk.toString()
          if (output.includes("\n")) resolve(output.trim())
        })
        child.on("error", reject)
        child.on("exit", () => resolve(output.trim() || "EXITED"))
      })
      const done = new Promise<void>((resolve) => child.on("exit", () => resolve()))
      return { child, line, done }
    })
    const results = await Promise.all(runners.map((runner) => runner.line))
    assert.deepEqual(results.sort(), ["OPEN", "REFUSED busy"], `round ${round}`)
    for (const runner of runners) runner.child.stdin.end()
    await Promise.all(runners.map((runner) => runner.done))
    assert.equal(existsSync(lockPath(dir)), false, "the winner released its lock")
    await seed.close()
    assert.deepEqual(diskTitles(dir), ["seed"])
  }
})

test("a failure inside the protected write runs it exactly once, and a contended acquire stays bounded", async (t) => {
  const dir = project(t)
  mkdirSync(runtimeDir(dir), { recursive: true })
  const lease = new RuntimeLease(runtimeDir(dir))
  lease.acquire()
  // A body failure that looks like Windows lock contention is the caller's error, never a reason to run it again.
  let runs = 0
  const failure = Object.assign(new Error("denied by the file system"), { code: "EPERM" })
  assert.throws(
    () =>
      lease.fenced(() => {
        runs++
        throw failure
      }),
    (error: unknown) => error === failure,
  )
  assert.equal(runs, 1, "the body ran once and its error was not retried")

  // The mutex is held by a live writer: acquiring gives up after a bounded wait and never starts the body.
  const unblock = blockMutex(dir)
  let started = 0
  const before = Date.now()
  assert.throws(
    () => lease.fenced(() => started++, 3),
    (error: unknown) => error instanceof OwnershipError && error.kind === "contended",
  )
  assert.equal(started, 0)
  assert.ok(Date.now() - before < 1000, "bounded wait")
  unblock()
  lease.release()
})

test("when only releasing the mutex fails the write is kept, run once, and the failure is reported", async (t) => {
  const dir = project(t)
  mkdirSync(runtimeDir(dir), { recursive: true })
  const warnings: string[] = []
  const lease = new RuntimeLease(runtimeDir(dir), Date.now, (message) => warnings.push(message))
  lease.acquire()
  let runs = 0
  const result = lease.fenced(() => {
    runs++
    rmSync(join(runtimeDir(dir), ".state.lock"), { force: true }) // the mutex disappears, so releasing it fails
    return "written"
  })
  assert.equal(result, "written")
  assert.equal(runs, 1)
  assert.equal(warnings.length, 1, "the release failure was reported, not swallowed")
  assert.match(warnings[0]!, /could not be released/)
  lease.release()
})
