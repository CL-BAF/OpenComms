/**
 * Durable, atomic, replay-safe native task creation (OC21-A04: T2, T8, X01, X03, X05, O5).
 *
 * Every fixture is inert: no provider is called and no agent runs. Child
 * processes exit for real, without a close, to prove what a crash keeps.
 */
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import { RuntimeHost } from "../../../src/runtime/host.js"
import { handleRuntimeCommand } from "../../../src/runtime/operations.js"
import { MASTER_ID, NativeRuntime, RuntimeError, type RuntimeDeps } from "../../../src/runtime/runtime.js"
import { defaultSettings, validSettings } from "../../../src/runtime/settings.js"

const HOST_URL = new URL("../../../src/runtime/host.js", import.meta.url).href
const OPERATIONS_URL = new URL("../../../src/runtime/operations.js", import.meta.url).href
const SETTINGS_URL = new URL("../../../src/runtime/settings.js", import.meta.url).href
const CREDENTIALS_URL = new URL("../../../src/runtime/credentials.js", import.meta.url).href

function project(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "oc-dur-"))
  const dir = join(root, "project")
  mkdirSync(dir)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return dir
}

const runtimeDir = (dir: string) => join(dir, ".opencomms", "runtime")
const statePath = (dir: string) => join(runtimeDir(dir), "state.json")
const lockPath = (dir: string) => join(runtimeDir(dir), "runtime.lock")

/** Settings with one provider that is never called, so a worker can be deployed inertly. */
function settings() {
  const s = defaultSettings()
  s.providers = [
    {
      id: "fake",
      kind: "openai-compatible",
      base_url: "http://127.0.0.1:9/v1",
      credential: { source: "none" },
      default_model: "scripted-model",
    },
  ]
  s.master.provider = "fake"
  s.master.model = "scripted-model"
  return validSettings(s)
}

const deps = (extra: Partial<RuntimeDeps> = {}): Partial<RuntimeDeps> => ({
  loadSettings: () => settings(),
  saveSettings: (next) => next,
  credentials: new CredentialStore(new MemoryBackend(), {}),
  now: () => 1_000_000,
  ...extra,
})

function open(dir: string, extra: Partial<RuntimeDeps> = {}): NativeRuntime {
  return new NativeRuntime({ projectDir: dir, ...deps(extra) })
}

const spec = (title: string, assign_to: string | null = null) => ({
  title,
  description: title,
  criteria: [] as string[],
  priority: "normal" as const,
  depends_on: [] as string[],
  assign_to,
})

const titles = (runtime: NativeRuntime) =>
  (runtime.snapshot().tasks as Array<{ title: string }>).map((task) => task.title).sort()
const diskDoc = (dir: string) =>
  JSON.parse(readFileSync(statePath(dir), "utf8")) as {
    tasks: Array<{ title: string; id: string }>
    messages: Array<{ task_id: string | null }>
    receipts?: Array<{ key: string }>
    notifications: Array<{ title: string }>
  }
const diskTitles = (dir: string) =>
  diskDoc(dir)
    .tasks.map((task) => task.title)
    .sort()
const messageCount = (runtime: NativeRuntime) => (runtime.snapshot().messages as unknown[]).length

/** Replace the lock with one owned by a process that has already exited, as after a crash. */
function forgeStaleLock(dir: string): void {
  const result = spawnSync(process.execPath, ["-e", "0"])
  assert.ok(result.pid)
  writeFileSync(lockPath(dir), JSON.stringify({ pid: result.pid, nonce: "stale-owner", at: 1 }))
}

const busy = (error: unknown) => error instanceof RuntimeError && error.code === "busy"
const limited = (error: unknown) => error instanceof RuntimeError && error.code === "limit"

const blockMutex = (dir: string) => {
  const blocker = join(runtimeDir(dir), ".state.lock")
  writeFileSync(blocker, `${process.pid}@${Date.now()}@${"a".repeat(32)}`)
  return () => rmSync(blocker)
}

/** A real child process: create one task through the operator command, then end it. */
const CHILD = `
  import { RuntimeHost } from ${JSON.stringify(HOST_URL)}
  import { handleRuntimeCommand } from ${JSON.stringify(OPERATIONS_URL)}
  import { defaultSettings } from ${JSON.stringify(SETTINGS_URL)}
  import { CredentialStore, MemoryBackend } from ${JSON.stringify(CREDENTIALS_URL)}
  const host = new RuntimeHost({
    deps: {
      loadSettings: () => defaultSettings(),
      saveSettings: (s) => s,
      credentials: new CredentialStore(new MemoryBackend(), {}),
    },
  })
  await host.select(process.env.OC_DIR)
  const result = await handleRuntimeCommand(host, "runtime_task", {
    action: "create",
    title: "child task",
    operation_id: "child-op",
  })
  console.log(JSON.stringify({ ok: result.ok, message: result.message }))
  const delay = Number(process.env.OC_DELAY)
  if (delay === -2) {
    await host.close()
    process.exit(0)
  }
  if (delay < 0) process.exit(0)
  setTimeout(() => process.exit(0), delay)
`

function runChild(dir: string, delay: number): Promise<{ ok: boolean; message: string }> {
  const config = mkdtempSync(join(tmpdir(), "oc-dur-cfg-"))
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", CHILD], {
      env: { ...process.env, OC_DIR: dir, OC_DELAY: String(delay), OPENCOMMS_CONFIG_DIR: config },
      stdio: ["ignore", "pipe", "inherit"],
    })
    let output = ""
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()))
    child.on("error", reject)
    child.on("exit", (code) => {
      rmSync(config, { recursive: true, force: true })
      try {
        const line = output.trim().split("\n").at(-1)
        if (!line) throw new Error(`The child produced no reply (exit ${code}).`)
        resolve(JSON.parse(line) as { ok: boolean; message: string })
      } catch (error) {
        reject(error)
      }
    })
  })
}

for (const [label, delay] of [
  ["immediately", -1],
  ["after 50 ms", 50],
  ["after 350 ms", 350],
  ["after a graceful close", -2],
] as const) {
  test(`an acknowledged task survives a child process that exits ${label}`, async (t) => {
    const dir = project(t)
    const reply = await runChild(dir, delay)
    assert.equal(reply.ok, true)
    assert.match(reply.message, /^Created task_[0-9a-f]+\.$/)
    const reopened = open(dir) // a crashed child leaves a stale lock; the reopen takes it over
    assert.deepEqual(titles(reopened), ["child task"])
    // The operator command sends an empty description, so the retry must carry the same request.
    const retry = { ...spec("child task"), description: "" }
    assert.equal(reopened.createTask("user", retry, { operation_id: "child-op" }), reply.message)
    assert.deepEqual(titles(reopened), ["child task"], "the retry after a lost reply made no second task")
    await reopened.close()
    assert.deepEqual(diskTitles(dir), ["child task"])
  })
}

for (const action of ["pause", "resume", "stop", "restart"] as const) {
  test(`acknowledged worker ${action} survives immediate process exit without close`, async (t) => {
    const dir = project(t)
    const first = open(dir)
    const id = first.deploy("user", { template: "general", name: "Reader" }).id
    if (action === "resume") first.emergencyStop()
    else first.setPaused("user", MASTER_ID, true) // keep the deployment notice queued without any inference
    if (action === "restart") first.setPaused("user", id, true)
    await first.close()
    const script = `
      import { RuntimeHost } from ${JSON.stringify(HOST_URL)}
      import { handleRuntimeCommand } from ${JSON.stringify(OPERATIONS_URL)}
      import { CredentialStore,MemoryBackend } from ${JSON.stringify(CREDENTIALS_URL)}
      const host = new RuntimeHost({deps:{
         loadSettings:()=> (${JSON.stringify(settings())}),
         credentials:new CredentialStore(new MemoryBackend(),{}),
      }})
      await host.select(process.env.OC_DIR)
      host.get() // explicit startup with the master paused
      const reply=await handleRuntimeCommand(host,"runtime_agent",${JSON.stringify({ action, agent_id: id })})
      if(!reply.ok) throw Error(reply.message)
      process.exit(0)
    `
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      env: { ...process.env, OC_DIR: dir, OPENCOMMS_CONFIG_DIR: join(dir, "fixture-config") },
      encoding: "utf8",
      timeout: 10000,
      windowsHide: true,
    })
    assert.equal(child.status, 0, child.stderr)
    const recovered = open(dir)
    try {
      const state = recovered.snapshot()
      const worker = (state.agents as Array<{ id: string; status: string; restart_count: number }>).find(
        (a) => a.id === id,
      )
      if (action === "stop") assert.equal(worker, undefined)
      else {
        assert.equal(worker?.status, action === "pause" ? "paused" : "idle")
        assert.equal(worker?.restart_count, action === "restart" ? 1 : 0)
      }
      if (action === "resume") assert.deepEqual((state.runtime_stop as { agent_ids: string[] }).agent_ids, ["master"])
    } finally {
      await recovered.close()
    }
  })
}

test("an unknown assignee is refused whole through the operator command: no task, message or receipt", async (t) => {
  const dir = project(t)
  const host = new RuntimeHost({ deps: deps() })
  await host.select(dir)
  const runtime = host.get()
  runtime.createTask("user", spec("keep"))
  const before = readFileSync(statePath(dir), "utf8")
  const result = await handleRuntimeCommand(host, "runtime_task", {
    action: "create",
    title: "ghost",
    assign_to: "agt_missing",
    operation_id: "op-ghost",
  })
  assert.equal(result.ok, false)
  assert.deepEqual(titles(runtime), ["keep"])
  assert.equal(messageCount(runtime), 0)
  assert.equal(readFileSync(statePath(dir), "utf8"), before, "the file was not touched")
  runtime.flush()
  assert.equal(readFileSync(statePath(dir), "utf8"), before, "a later flush has nothing extra to write")
  await host.close()
})

test("a create is on disk before it returns, with its dispatch and receipt as one document", async (t) => {
  const dir = project(t)
  const a = open(dir)
  const worker = a.deploy("user", { name: "W", template: "general" }).id
  const reply = a.createTask("user", spec("with owner", worker), { operation_id: "op-1" })
  assert.match(reply, new RegExp(`^Created task_[0-9a-f]+ and assigned it to ${worker}\\.$`))
  const doc = diskDoc(dir) // read without a flush or a wait
  const task = doc.tasks.find((x) => x.title === "with owner")!
  assert.ok(task)
  assert.equal(doc.messages.filter((m) => m.task_id === task.id).length, 1, "the dispatch is part of the commit")
  assert.equal(doc.receipts?.length, 1)
  assert.match(doc.receipts![0]!.key, /^[0-9a-f]{64}$/)
  await a.close()
})

test("a failed write leaves no partial task and recovers; earlier dirty state is kept and then saved", async (t) => {
  const dir = project(t)
  const a = open(dir)
  const worker = a.deploy("user", { name: "W", template: "general" }).id
  a.createTask("user", spec("first"))
  a.notify("info", "earlier change", "dirty before the failing create")
  const messagesBefore = messageCount(a)
  const original = readFileSync(statePath(dir), "utf8")
  rmSync(statePath(dir))
  mkdirSync(statePath(dir)) // every write now fails
  const objectiveBefore = (a.agent(worker) as { objective: string | null }).objective
  assert.throws(() => a.createTask("user", spec("lost", worker), { operation_id: "op-lost" }), RuntimeError)
  assert.deepEqual(titles(a), ["first"], "no in-memory phantom task")
  assert.equal(messageCount(a), messagesBefore, "no dispatch message")
  assert.equal((a.agent(worker) as { objective: string | null }).objective, objectiveBefore, "no reservation")
  rmSync(statePath(dir), { recursive: true })
  writeFileSync(statePath(dir), original)
  const reply = a.createTask("user", spec("lost", worker), { operation_id: "op-lost" })
  assert.match(reply, /^Created task_/)
  assert.deepEqual(diskTitles(dir), ["first", "lost"])
  assert.ok(
    diskDoc(dir).notifications.some((n) => n.title === "earlier change"),
    "the earlier dirty change was saved too",
  )
  await a.close()
})

test("a create refused by a busy writer or a lost lease creates nothing", async (t) => {
  const dir = project(t)
  const a = open(dir)
  a.createTask("user", spec("first"))
  const before = readFileSync(statePath(dir), "utf8")
  const unblock = blockMutex(dir)
  assert.throws(() => a.createTask("user", spec("blocked")), busy)
  assert.deepEqual(titles(a), ["first"])
  unblock()
  assert.equal(readFileSync(statePath(dir), "utf8"), before)
  // Another process takes the project; this instance must not create anything.
  forgeStaleLock(dir)
  const b = open(dir)
  assert.throws(() => a.createTask("user", spec("late")), busy)
  assert.deepEqual(titles(a), ["first"])
  b.createTask("user", spec("by successor"))
  assert.deepEqual(diskTitles(dir), ["by successor", "first"])
  await b.close()
  await a.close()
})

test("a request repeated 100 times makes one task, one dispatch and one receipt", async (t) => {
  const dir = project(t)
  const a = open(dir)
  const worker = a.deploy("user", { name: "W", template: "general" }).id
  const messagesBefore = messageCount(a)
  const replies = new Set<string>()
  for (let i = 0; i < 100; i++) replies.add(a.createTask("user", spec("once", worker), { operation_id: "same" }))
  assert.equal(replies.size, 1)
  assert.deepEqual(titles(a), ["once"])
  assert.equal(messageCount(a), messagesBefore + 1, "one dispatch for 100 identical requests")
  assert.equal(diskDoc(dir).receipts?.length, 1)
  await a.close()
})

test("the same operation ID with a changed request is a conflict and creates nothing", async (t) => {
  const dir = project(t)
  const a = open(dir)
  a.createTask("user", spec("original"), { operation_id: "op" })
  for (const changed of [
    { ...spec("different title") },
    { ...spec("original"), description: "changed text" },
    { ...spec("original"), priority: "high" as const },
  ])
    assert.throws(
      () => a.createTask("user", changed, { operation_id: "op" }),
      (error: unknown) => error instanceof RuntimeError && error.code === "conflict",
    )
  assert.deepEqual(titles(a), ["original"])
  // Order and duplicates in dependencies are not a change of intent.
  const dep = a.createTask("user", spec("dep"))
  const depId = /task_[0-9a-f]+/.exec(dep)![0]
  const first = a.createTask("user", { ...spec("needs"), depends_on: [depId, depId] }, { operation_id: "op-dep" })
  assert.equal(a.createTask("user", { ...spec("needs"), depends_on: [depId] }, { operation_id: "op-dep" }), first)
  await a.close()
})

test("two roots keep their own tasks and receipts even with one operation ID", async (t) => {
  const first = project(t)
  const second = project(t)
  const a = open(first)
  const b = open(second)
  const replyA = a.createTask("user", spec("alpha"), { operation_id: "shared" })
  const replyB = b.createTask("user", spec("beta"), { operation_id: "shared" })
  assert.notEqual(replyA, replyB)
  assert.deepEqual(titles(a), ["alpha"])
  assert.deepEqual(titles(b), ["beta"])
  assert.notEqual(diskDoc(first).receipts![0]!.key, diskDoc(second).receipts![0]!.key, "the project is part of the key")
  await a.close()
  await b.close()
})

test("receipts survive a reload, and the committed reply is replayed before prerequisites are checked again", async (t) => {
  const dir = project(t)
  const a = open(dir)
  const worker = a.deploy("user", { name: "W", template: "general" }).id
  const reply = a.createTask("user", spec("keep", worker), { operation_id: "op-keep" })
  await a.close()
  const b = open(dir)
  await b.terminate(worker, "removed before the retry") // the assignee is gone now
  assert.equal(b.createTask("user", spec("keep", worker), { operation_id: "op-keep" }), reply)
  assert.deepEqual(titles(b), ["keep"])
  assert.throws(() => b.createTask("user", spec("new", worker), { operation_id: "op-new" }), RuntimeError)
  await b.close()
})

test("receipt data in the state file is validated and a bad one keeps the original", async (t) => {
  const dir = project(t)
  const a = open(dir)
  a.createTask("user", spec("keep"), { operation_id: "op" })
  await a.close()
  const doc = JSON.parse(readFileSync(statePath(dir), "utf8")) as { receipts: Array<{ task_id: string }> }
  doc.receipts[0]!.task_id = "task_ffffffffffffffffffff"
  const tampered = JSON.stringify(doc) + "\n"
  writeFileSync(statePath(dir), tampered)
  assert.throws(
    () => open(dir),
    (error: unknown) => error instanceof RuntimeError && /damaged/.test(error.message),
  )
  assert.equal(readFileSync(statePath(dir), "utf8"), tampered, "the original bytes were left alone")
  assert.equal(existsSync(lockPath(dir)), false, "the failed open released the lock")
})

test("a state file that was already over the limit is diagnosed and left untouched", async (t) => {
  const dir = project(t)
  mkdirSync(runtimeDir(dir), { recursive: true })
  const oversize = "x".repeat(6000)
  writeFileSync(statePath(dir), oversize)
  assert.throws(
    () => open(dir, { stateLimitBytes: 5000 }),
    (error: unknown) =>
      limited(error) &&
      /6000 bytes/.test(String(error)) &&
      /5000-byte limit/.test(String(error)) &&
      /untouched/.test(String(error)),
  )
  assert.equal(readFileSync(statePath(dir), "utf8"), oversize)
  assert.equal(existsSync(lockPath(dir)), false)
})

test("the injected limit can only lower the production limit", async (t) => {
  const dir = project(t)
  const a = open(dir, { stateLimitBytes: Number.MAX_SAFE_INTEGER })
  assert.equal((a as unknown as { stateLimit: number }).stateLimit, 64 * 1024 * 1024)
  await a.close()
})

test("a save is refused by exact UTF-8 size, and the same character count fits only as ASCII", async (t) => {
  const small = 20_000
  const make = (text: string) => ({ ...spec("big"), description: text })
  // Measure the size of the accepted ASCII document, then use it as the exact limit elsewhere.
  const measured = project(t)
  const m = open(measured)
  m.createTask("user", make("a".repeat(small)))
  const exact = statSync(statePath(measured)).size
  await m.close()

  const ascii = project(t)
  const atLimit = open(ascii, { stateLimitBytes: exact })
  atLimit.createTask("user", make("a".repeat(small))) // exactly at the limit is accepted
  assert.equal(statSync(statePath(ascii)).size, exact)
  await atLimit.close()

  const under = project(t)
  const belowLimit = open(under, { stateLimitBytes: exact - 1 })
  assert.throws(() => belowLimit.createTask("user", make("a".repeat(small))), limited)
  assert.deepEqual(titles(belowLimit), [], "nothing was created")
  belowLimit.createTask("user", spec("small")) // and a smaller create still works afterwards
  assert.deepEqual(diskTitles(under), ["small"])
  await belowLimit.close()

  for (const [label, text] of [
    ["multibyte (3 bytes per character)", "€".repeat(small)],
    ["ASCII control characters (6 bytes each when escaped)", "\u0001".repeat(small)],
  ] as const) {
    const dir = project(t)
    const runtime = open(dir, { stateLimitBytes: exact })
    runtime.createTask("user", spec("seed"))
    const before = readFileSync(statePath(dir), "utf8")
    assert.throws(() => runtime.createTask("user", make(text)), limited, label)
    assert.equal(readFileSync(statePath(dir), "utf8"), before, `${label}: the prior file was kept`)
    assert.deepEqual(titles(runtime), ["seed"], `${label}: no phantom task`)
    runtime.createTask("user", spec("recovered")) // subsequent success
    assert.deepEqual(diskTitles(dir), ["recovered", "seed"])
    const reopened = (await runtime.close(), open(dir, { stateLimitBytes: exact }))
    assert.deepEqual(titles(reopened), ["recovered", "seed"], `${label}: the saved file reopens`)
    await reopened.close()
  }
})

test("a background save that would exceed the limit is refused and the prior file kept", async (t) => {
  const dir = project(t)
  const probe = project(t)
  const sizing = open(probe)
  sizing.createTask("user", spec("seed"))
  const base = statSync(statePath(probe)).size
  await sizing.close()
  const a = open(dir, { stateLimitBytes: base + 50 })
  a.createTask("user", spec("seed"))
  const before = readFileSync(statePath(dir), "utf8")
  a.notify("info", "grows", "n".repeat(900)) // dirty change that no longer fits
  assert.throws(() => a.flush(), limited)
  assert.equal(readFileSync(statePath(dir), "utf8"), before)
  await assert.rejects(a.close(), limited) // reported, not reported clean
})

test("public task changes are refused during and after shutdown, including while a close failed", async (t) => {
  const dir = project(t)
  const a = open(dir)
  const worker = a.deploy("user", { name: "W", template: "general" }).id
  const taskId = /task_[0-9a-f]+/.exec(a.createTask("user", spec("open")))![0]
  a.notify("info", "dirty", "dirty") // so the close has something it cannot save
  const unblock = blockMutex(dir)
  await assert.rejects(a.close(), busy)
  const refusedWhileClosing = (action: () => unknown) =>
    assert.throws(action, (error: unknown) => busy(error) && /shutting down/.test(String(error)))
  refusedWhileClosing(() => a.createTask("user", spec("during")))
  refusedWhileClosing(() => a.assignTask("user", taskId, worker, ""))
  refusedWhileClosing(() => a.updateTask("user", taskId, { priority: "high" }))
  assert.deepEqual(titles(a), ["open"])
  unblock()
  await a.close()
  const refusedAfter = (action: () => unknown) =>
    assert.throws(action, (error: unknown) => error instanceof RuntimeError && /is closed/.test(error.message))
  refusedAfter(() => a.createTask("user", spec("after")))
  refusedAfter(() => a.updateTask("user", taskId, { priority: "high" }))
  assert.deepEqual(diskTitles(dir), ["open"])
})

test("a failure after the atomic replacement is reported as saved, not refused, and memory is not allowed to undo it", async (t) => {
  const dir = project(t)
  const a = open(dir)
  a.createTask("user", spec("first"))
  const original = fs.renameSync
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    original(from, to)
    // Right after the state file is replaced, the mutex file disappears, so releasing the mutex fails.
    if (String(to).endsWith("state.json")) rmSync(join(runtimeDir(dir), ".state.lock"), { force: true })
  })
  syncBuiltinESMExports()
  let reply: string
  try {
    reply = a.createTask("user", spec("committed"), { operation_id: "op-post" })
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
  assert.match(reply, /^Created task_/)
  assert.deepEqual(titles(a), ["committed", "first"], "memory matches the file")
  assert.deepEqual(diskTitles(dir), ["committed", "first"])
  a.flush() // a later write cannot replace the committed task with an older copy
  assert.deepEqual(diskTitles(dir), ["committed", "first"])
  assert.equal(
    a.createTask("user", spec("committed"), { operation_id: "op-post" }),
    reply,
    "the receipt reconciles a retry",
  )
  await a.close()
})

test("the host keeps a runtime whose close failed, retries it, and never hands it to another project", async (t) => {
  const first = project(t)
  const second = project(t)
  const host = new RuntimeHost({ deps: deps() })
  await host.select(first)
  const runtime = host.get()
  runtime.notify("info", "dirty", "dirty")
  const unblock = blockMutex(first)
  await assert.rejects(host.close(), busy)
  assert.equal(host.open, null, "the runtime is no longer the open one")
  assert.throws(
    () => host.get(),
    (error: unknown) => busy(error) && /could not finish closing/.test(String(error)),
  )
  unblock()
  await host.close() // the retry reaches the retained runtime
  assert.equal(existsSync(lockPath(first)), false, "the lock was released by the retry")
  assert.ok(
    diskDoc(first).notifications.some((n) => n.title === "dirty"),
    "the dirty change was saved",
  )
  const reopened = host.get()
  assert.equal(reopened.projectDir, first)
  assert.notEqual(reopened, runtime)
  // A failed close during a project switch must not leak the old runtime under the new project.
  reopened.notify("info", "dirty again", "dirty")
  const release = blockMutex(first)
  await assert.rejects(host.select(second), busy)
  const next = host.get()
  assert.equal(next.projectDir, second)
  assert.notEqual(next, reopened)
  release()
  await host.close()
  assert.equal(existsSync(lockPath(first)), false)
  assert.equal(existsSync(lockPath(second)), false)
})

test("pending event waiters are released by a project switch and a close, and nothing stays subscribed", async (t) => {
  const first = project(t)
  const second = project(t)
  const host = new RuntimeHost({ deps: deps() })
  await host.select(first)
  const since = (host.get().snapshot().seq as number) + 1000
  const waiting = host.events(since, 25_000, 10)
  const settled = waiting.then(
    () => "resolved",
    (error: unknown) => (error instanceof RuntimeError ? error.message : "other"),
  )
  const started = Date.now()
  await host.select(second)
  assert.equal(await settled, "The workspace changed.")
  assert.ok(Date.now() - started < 5000, "the waiter did not wait out its timeout")
  assert.equal((host as unknown as { waiters: Set<unknown> }).waiters.size, 0)
  const events: unknown[] = []
  const observed = new RuntimeHost({ deps: deps(), onEvent: (event) => events.push(event) })
  await observed.select(first)
  observed.get().notify("info", "seen", "seen")
  const seen = events.length
  assert.ok(seen > 0)
  const pending = observed.events(observed.get().snapshot().seq as number, 25_000, 10)
  const rejected = assert.rejects(
    pending,
    (error: unknown) => error instanceof RuntimeError && error.detail?.reason === "runtime_closed",
  )
  await observed.close()
  await rejected
  assert.equal(events.length, seen, "no event arrives after close")
  await host.close()
})

test("concurrent close and select calls close each runtime once without overlap", async (t) => {
  const first = project(t)
  const second = project(t)
  const host = new RuntimeHost({ deps: deps() })
  await host.select(first)
  const runtime = host.get()
  let closes = 0
  const close = runtime.close.bind(runtime)
  runtime.close = async () => {
    closes++
    await close()
  }
  await Promise.all([host.close(), host.close(), host.select(second)])
  assert.equal(closes, 1)
  assert.equal(existsSync(lockPath(first)), false)
  assert.equal(host.get().projectDir, second)
  await host.close()
})

test("the master's direct create_task path is atomic and durable too", async (t) => {
  const dir = project(t)
  const a = open(dir)
  const worker = a.deploy("user", { name: "W", template: "general" }).id
  const reply = a.createTask(MASTER_ID, spec("by master", worker))
  assert.match(reply, /^Created task_/)
  assert.deepEqual(diskTitles(dir), ["by master"], "durable before the call returned")
  assert.throws(() => a.createTask(MASTER_ID, spec("by master 2", "agt_missing")), RuntimeError)
  assert.deepEqual(diskTitles(dir), ["by master"])
  assert.throws(
    () => a.createTask("agt_other", spec("forged")),
    (e: unknown) => e instanceof RuntimeError && e.code === "forbidden",
  )
  await a.close()
})
