/**
 * OC21-A41-S1: an admitted message is durable first. A failed write refuses and changes nothing, a write that already
 * replaced the file is never turned into a refusal, and a restart finds exactly what was acknowledged.
 *
 * Inert fixtures: a private disposable project, an owned loopback destination that must receive nothing, no runner started.
 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import { RuntimeHost } from "../../../src/runtime/host.js"
import { handleRuntimeCommand } from "../../../src/runtime/operations.js"
import {
  MASTER_ID,
  NativeRuntime,
  RuntimeError,
  UnconfirmedWriteError,
  type RuntimeDeps,
} from "../../../src/runtime/runtime.js"
import type { Coordinator, Fields } from "../../../src/tui/backend.js"
import { TuiController } from "../../../src/tui/controller.js"
import type { ApiResult } from "../../../src/orchestrator/api.js"
import { defaultSettings, validSettings } from "../../../src/runtime/settings.js"
import { FakeProvider } from "./fake-provider.js"
import { ScriptedAdapter } from "./scripted-provider.js"

interface Rig {
  dir: string
  provider: FakeProvider
  open(emergency?: () => boolean): NativeRuntime
  /** The dependencies of a host over the same project, with the same inert adapter. */
  deps(): Omit<RuntimeDeps, "projectDir">
}

async function rig(t: TestContext): Promise<Rig> {
  const provider = await new FakeProvider().start()
  const root = mkdtempSync(join(tmpdir(), "oc-qd-"))
  const dir = join(root, "project")
  mkdirSync(dir)
  const s = defaultSettings()
  s.providers = [
    {
      id: "fake",
      kind: "openai-compatible",
      base_url: provider.base,
      credential: { source: "none" },
      default_model: "scripted-model",
    },
  ]
  s.master.provider = "fake"
  s.master.model = "scripted-model"
  const valid = validSettings(s)
  const adapter = new ScriptedAdapter(() => {
    throw new Error("a model call was made")
  })
  const opened: NativeRuntime[] = []
  t.after(async () => {
    try {
      for (const runtime of opened.reverse()) await runtime.close().catch(() => undefined)
    } finally {
      await provider.stop()
      rmSync(root, { recursive: true, force: true })
    }
    assert.equal(provider.requests.length, 0, "the owned destination received a request")
  })
  return {
    dir,
    provider,
    open(emergency?: () => boolean) {
      const runtime = new NativeRuntime({
        projectDir: dir,
        loadSettings: () => valid,
        saveSettings: (next) => next,
        credentials: new CredentialStore(new MemoryBackend(), {}),
        adapterFor: () => adapter,
        ...(emergency ? { isEmergencyStopped: emergency } : {}),
      })
      opened.push(runtime)
      return runtime
    },
    deps: () => ({
      loadSettings: () => valid,
      saveSettings: (next) => next,
      credentials: new CredentialStore(new MemoryBackend(), {}),
      adapterFor: () => adapter,
    }),
  }
}

const runtimeDir = (dir: string) => join(dir, ".opencomms", "runtime")
const statePath = (dir: string) => join(runtimeDir(dir), "state.json")
const digest = (dir: string) =>
  createHash("sha256")
    .update(readFileSync(statePath(dir)))
    .digest("hex")
const disk = (dir: string) =>
  JSON.parse(readFileSync(statePath(dir), "utf8")) as {
    messages: Array<{ id: string; status: string; content: string; from: string }>
    contexts?: Record<string, unknown>
    stats: { messages_sent: number }
  }
const blockMutex = (dir: string) => {
  const blocker = join(runtimeDir(dir), ".state.lock")
  writeFileSync(blocker, `${process.pid}@${Date.now()}@${"a".repeat(32)}`)
  return () => rmSync(blocker, { force: true })
}
const contextsOf = (runtime: NativeRuntime) => (runtime as unknown as { contexts: Map<string, unknown> }).contexts // supplement: no public view of the bindings

test("a write that fails before anything is replaced refuses the chat and leaves no trace of it", async (t) => {
  const { open, dir } = await rig(t)
  const first = open()
  first.flush() // the folder and the state exist
  await first.close()
  const runtime = open()
  // Supplement: an opened master is already bound, so the binding is removed to put it in the state of a context that is
  // empty and not yet bound, which is the only state a message can bind. The real sequence below is the chat itself.
  contextsOf(runtime).delete(MASTER_ID)
  const before = {
    file: digest(dir),
    bound: contextsOf(runtime).has(MASTER_ID),
    view: JSON.stringify(runtime.snapshot()),
  }
  assert.equal(before.bound, false, "the case is only meaningful while the master has no destination bound yet")
  let heard = 0
  const stop = runtime.subscribe(() => heard++)
  const original = fs.renameSync
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (String(to).endsWith("state.json")) throw new Error("the disk refused")
    return original(from, to)
  })
  syncBuiltinESMExports()
  try {
    assert.throws(
      () => runtime.chat("never saved"),
      (e) => e instanceof RuntimeError && /could not be written/.test(e.message),
    )
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
    stop()
  }
  assert.equal(heard, 0, "nothing was announced")
  assert.equal(digest(dir), before.file, "the file is the bytes it was")
  assert.equal(
    contextsOf(runtime).has(MASTER_ID),
    before.bound,
    "no destination was bound for a message that was never saved",
  )
  assert.equal(JSON.stringify(runtime.snapshot()), before.view, "memory is what it was")
  assert.equal(runtime.queuePressure().unresolved, 0)
  // The same chat, once the disk works, is accepted exactly once.
  const row = runtime.chat("saved now")
  assert.deepEqual(
    disk(dir).messages.map((m) => m.id),
    [row.id],
  )
  assert.equal(contextsOf(runtime).has(MASTER_ID), true)
})

test("a busy state is a typed refusal that queues nothing and a later chat is accepted once", async (t) => {
  const { open, dir } = await rig(t)
  const first = open()
  first.flush()
  await first.close()
  const runtime = open()
  const before = digest(dir)
  const unblock = blockMutex(dir)
  try {
    assert.throws(
      () => runtime.chat("hello"),
      (e) => e instanceof RuntimeError && e.code === "busy",
    )
  } finally {
    unblock()
  }
  assert.equal(digest(dir), before)
  assert.equal(runtime.queuePressure().unresolved, 0, "nothing was queued")
  const row = runtime.chat("hello again")
  assert.deepEqual(
    disk(dir).messages.map((m) => m.content),
    ["hello again"],
  )
  assert.equal(runtime.queuePressure().unresolved, 1)
  assert.equal(row.status, "queued")
})

test("a failure after the file was replaced is reported as saved, not refused, and no second row appears", async (t) => {
  const { open, dir } = await rig(t)
  const runtime = open()
  runtime.chat("first")
  const original = fs.renameSync
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    original(from, to)
    // Right after the state file is replaced the mutex file disappears, so releasing it fails.
    if (String(to).endsWith("state.json")) rmSync(join(runtimeDir(dir), ".state.lock"), { force: true })
  })
  syncBuiltinESMExports()
  let heard = 0
  const stop = runtime.subscribe((e) => {
    if (e.type === "message") heard++
  })
  let committed
  try {
    committed = runtime.chat("committed")
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
    stop()
  }
  assert.equal(committed.status, "queued", "a committed write is a success")
  assert.equal(heard, 1)
  const ids = disk(dir).messages.map((m) => m.id)
  assert.equal(ids.length, 2)
  assert.ok(ids.includes(committed.id))
  assert.equal(runtime.queuePressure().queued, 2, "memory matches the file")
  runtime.flush() // a later save does not duplicate or lose it
  assert.deepEqual(
    disk(dir).messages.map((m) => m.id),
    ids,
  )
  assert.equal(disk(dir).stats.messages_sent, 2)
})

test("a coordinator stop that is in force at a restart refuses a chat without a trace", async (t) => {
  const { open, dir } = await rig(t)
  const a = open()
  a.chat("before the stop")
  await a.close()
  const before = digest(dir)
  const b = open(() => true)
  assert.throws(
    () => b.chat("after the restart"),
    (e) => e instanceof RuntimeError && /stop/i.test(e.message),
  )
  assert.equal(digest(dir), before)
  assert.deepEqual(
    disk(dir).messages.map((m) => m.content),
    ["before the stop"],
  )
})

test("a restart finds exactly the messages that were acknowledged, once, in order, and nothing woke a model", async (t) => {
  const { open, dir } = await rig(t)
  const a = open()
  const sent = ["one", "two", "three"].map((text) => a.chat(text).id)
  // No close and no flush: the file is already what a crash would leave.
  const crashed = JSON.parse(readFileSync(statePath(dir), "utf8")) as { messages: Array<{ id: string }> }
  assert.deepEqual(
    crashed.messages.map((m) => m.id),
    sent,
  )
  await a.close()
  const b = open()
  assert.deepEqual(
    disk(dir).messages.map((m) => m.id),
    sent,
  )
  assert.equal(b.queuePressure().queued, 3)
  assert.equal(b.queuePressure().unresolved, 3)
})

const failAfterRename = (t: TestContext, dir: string) => {
  const original = fs.renameSync
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    original(from, to)
    // Right after the state file is replaced the mutex file disappears, so releasing it fails: committed, with a later error.
    if (String(to).endsWith("state.json")) rmSync(join(runtimeDir(dir), ".state.lock"), { force: true })
  })
  syncBuiltinESMExports()
}
const restoreFs = (t: TestContext) => {
  t.mock.restoreAll()
  syncBuiltinESMExports()
}

test("a post rename failure whose warning listener flushes and sends keeps every committed row, the totals and the receipts", async (t) => {
  const { open, dir } = await rig(t)
  const runtime = open()
  let nested: string | null = null
  let reentered = false
  const stop = runtime.subscribe((event) => {
    if (event.type !== "notification" || reentered) return
    reentered = true
    runtime.flush() // a listener that saves at the moment the warning is announced must save the COMMITTED state
    nested = runtime.chat("sent from the warning").id
  })
  failAfterRename(t, dir)
  let first
  try {
    first = runtime.chat("committed with a warning")
  } finally {
    restoreFs(t)
    stop()
  }
  assert.equal(first.status, "queued", "the receipt is the committed one")
  assert.ok(nested)
  const ids = disk(dir).messages.map((m) => m.id)
  assert.deepEqual(ids, [first.id, nested], "both rows, once, in order")
  assert.equal(disk(dir).stats.messages_sent, 2, "the totals of both admissions are saved")
  assert.equal(runtime.queuePressure().queued, 2)
  await runtime.close()
  const again = open()
  assert.deepEqual(
    disk(dir).messages.map((m) => m.id),
    ids,
  )
  assert.equal(again.queuePressure().queued, 2)
})

test("the first announcement of a broadcast already sees the whole batch in memory and in the saved totals", async (t) => {
  const { open, dir } = await rig(t)
  const runtime = open()
  for (const name of ["A", "B", "C"]) runtime.deploy("user", { name, template: "general" })
  runtime.flush() // a saved state exists to compare with
  const baseline = runtime.queuePressure().queued
  const seen: Array<{ queued: number; sent: number }> = []
  const stop = runtime.subscribe((event) => {
    if (event.type !== "message" || seen.length) return
    runtime.flush() // an early save by a listener must not lose any row or any total
    seen.push({ queued: runtime.queuePressure().queued, sent: disk(dir).stats.messages_sent })
  })
  const sentBefore = disk(dir).stats.messages_sent
  const results = runtime.broadcastOutcome(MASTER_ID, "all", "normal")
  stop()
  assert.equal(results.length, 3)
  assert.deepEqual(seen, [{ queued: baseline + 3, sent: sentBefore + 3 }])
  assert.equal(disk(dir).stats.messages_sent, sentBefore + 3, "and the totals persist")
})

/**
 * Inert fault injection at the one moment of the replacement. The acknowledgement of the rename is lost in each case, and what the
 * file holds afterwards differs: the exact intended bytes, another writer's bytes, no file, or something that is not a file.
 */
type Loss = "exact" | "other_bytes" | "removed" | "not_a_file"
const lose = (t: TestContext, mode: Loss) => {
  const original = fs.renameSync
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (!String(to).endsWith("state.json")) return original(from, to)
    original(from, to)
    if (mode === "other_bytes") writeFileSync(String(to), '{"another":"writer"}\n')
    if (mode === "removed") rmSync(String(to), { force: true })
    if (mode === "not_a_file") {
      rmSync(String(to), { force: true })
      mkdirSync(String(to))
    }
    throw new Error("the acknowledgement was lost")
  })
  syncBuiltinESMExports()
}
const woken = (runtime: NativeRuntime, t: TestContext) => {
  const calls: string[] = []
  const wake = (runtime as unknown as { wake(m: { to: string }): void }).wake.bind(runtime)
  t.mock.method(runtime as unknown as { wake(m: { to: string }): void }, "wake", (m: { to: string }) => {
    calls.push(m.to)
    wake(m)
  })
  return calls
}

test("a lost acknowledgement after the EXACT bytes replaced the file is confirmed once as saved, with a warning, and the runtime carries on", async (t) => {
  const { open, dir } = await rig(t)
  const runtime = open()
  runtime.chat("known")
  const events = { message: 0, warning: 0 }
  const stop = runtime.subscribe((event) => {
    if (event.type === "message") events.message++
    if (event.type === "notification" && (event.data["notification"] as { level: string }).level === "warning")
      events.warning++
  })
  lose(t, "exact")
  let receipt
  try {
    receipt = runtime.chat("acknowledged late")
  } finally {
    restoreFs(t)
    stop()
  }
  assert.equal(receipt.status, "queued")
  assert.equal(receipt.content, "acknowledged late", "the receipt is the committed row")
  assert.equal(events.message, 1)
  assert.ok(events.warning >= 1, "it is reported as saved with a warning")
  assert.deepEqual(
    disk(dir).messages.map((m) => m.content),
    ["known", "acknowledged late"],
    "once",
  )
  assert.equal(runtime.queuePressure().queued, 2, "memory equals the file")
  assert.equal(disk(dir).stats.messages_sent, 2)
  runtime.chat("and then more") // not failed closed: the outcome was proven
  assert.equal(disk(dir).messages.length, 3)
  await runtime.close()
  const again = open()
  assert.equal(again.queuePressure().queued, 3)
})

for (const mode of ["other_bytes", "removed", "not_a_file"] as const) {
  test(`a lost acknowledgement with evidence that cannot be proven (${mode}) fails closed: explicit, no wake, no later write, no replay hint of success`, async (t) => {
    const { open, dir } = await rig(t)
    const runtime = open()
    runtime.chat("known")
    const wakes = woken(runtime, t)
    let heard = 0
    const stop = runtime.subscribe((event) => {
      if (event.type === "message") heard++
    })
    lose(t, mode)
    let failure: unknown = null
    try {
      runtime.chat("unconfirmed")
    } catch (error) {
      failure = error
    } finally {
      restoreFs(t)
      stop()
    }
    assert.ok(failure instanceof UnconfirmedWriteError, "an explicit unconfirmed outcome, not an arbitrary error")
    const sentence = (failure as Error).message
    assert.match(sentence, /may or may not have been saved/)
    assert.match(sentence, /Do not send it again/)
    assert.equal(heard, 0, "nobody was told it was sent")
    assert.deepEqual(wakes, [], "nothing woke")
    assert.equal(runtime.queuePressure().queued, 1, "memory did not take it")
    const stateFile = statePath(dir)
    const evidence = () =>
      existsSync(stateFile) ? (fs.statSync(stateFile).isFile() ? readFileSync(stateFile, "utf8") : "<dir>") : "<none>"
    const frozen = evidence()
    // Every later operation says the same thing and writes nothing: no stale flush, no wake, no claim that nothing was saved.
    const same = (e: unknown) => e instanceof RuntimeError && e.message === sentence
    assert.throws(() => runtime.chat("later"), same)
    assert.throws(() => runtime.flush(), same)
    assert.throws(() => runtime.broadcastOutcome(MASTER_ID, "later", "normal"), same)
    assert.equal(evidence(), frozen, "the file is exactly what it was after the failure")
    assert.deepEqual(wakes, [])
    await runtime.close().catch(() => undefined) // releases the lock, writes nothing
    assert.equal(evidence(), frozen, "a close does not repair or recreate it")
    if (mode === "removed") {
      const again = open() // the lock was given back, and the project opens on what is really there
      assert.equal(again.queuePressure().queued, 0)
    }
  })
}

test("equal bytes prove nothing: an intended document identical to the one already saved is never treated as a new commit", async (t) => {
  const { open, dir } = await rig(t)
  const runtime = open()
  runtime.chat("known")
  const file = statePath(dir)
  const payload = readFileSync(file, "utf8")
  // Supplement: the verdict is asked directly, because no real admission can produce a document equal to the saved one.
  const verdict = (text: string) =>
    (runtime as unknown as { confirmWrite(f: string, p: string): string }).confirmWrite(file, text)
  assert.equal(verdict(payload), "unknown", "the same bytes as before the write: no replacement is proven")
  assert.equal(verdict(payload + " "), "unchanged", "different intended bytes, the original still in place")
})

test("a late warning listener that changes a row, stops the project and sends cannot change the receipt, the bookkeeping or the wake", async (t) => {
  const { open, dir } = await rig(t)
  const runtime = open()
  const a = runtime.deploy("user", { name: "A", template: "general" }).id
  runtime.flush()
  const marks = runtime as unknown as { reportedThisTurn: Set<string>; messages: Array<{ status: string }> }
  const wakes = woken(runtime, t)
  let sawReported: boolean | null = null
  let nested: unknown = null
  const stop = runtime.subscribe((event) => {
    if (event.type !== "notification" || sawReported !== null) return
    sawReported = marks.reportedThisTurn.has(a) // the bookkeeping must already be done when a listener first runs
    marks.messages.at(-1)!.status = "delivered" // a listener that changes the row in memory
    runtime.stopProject()
    try {
      runtime.sendMessage(a, MASTER_ID, "from the listener", "normal", null, null)
    } catch (error) {
      nested = error
    }
  })
  lose(t, "exact")
  let outcome
  try {
    outcome = runtime.sendMessageOutcome(a, MASTER_ID, "report", "normal", null, null)
  } finally {
    restoreFs(t)
    stop()
  }
  assert.equal(sawReported, true, "the report mark was applied before any listener ran")
  assert.equal(outcome.status, "queued", "the receipt is the committed one, not the listener's version")
  assert.equal(outcome.message.status, "queued")
  assert.equal(outcome.message.content, "report")
  assert.ok(nested instanceof RuntimeError, "the stop the listener raised refused its own nested send")
  assert.deepEqual(wakes, [], "the stop stopped the wake")
  assert.deepEqual(
    disk(dir)
      .messages.filter((m) => m.from === a)
      .map((m) => m.content),
    ["report"],
    "the file holds the committed row once and nothing from the listener",
  )
  await runtime.close()
  const again = open()
  assert.equal(
    again.queuePressure().queued >= 1,
    true,
    "after a restart the row is queued, exactly as the receipt said",
  )
})

test("a binding made for a request that is not saved is taken back, even when the binding step fails part way", async (t) => {
  const { open, dir } = await rig(t)
  const runtime = open()
  const a = runtime.deploy("user", { name: "A", template: "general" }).id
  const b = runtime.deploy("user", { name: "B", template: "general" }).id
  runtime.flush()
  const before = digest(dir)
  const flushed = digest(dir)
  // Supplement: the two destinations are unbound, the state of a context that is empty and has never been bound.
  contextsOf(runtime).delete(a)
  contextsOf(runtime).delete(b)
  const real = (runtime as unknown as { contextHold(agent: unknown): unknown }).contextHold.bind(runtime)
  let calls = 0
  t.mock.method(runtime as unknown as { contextHold(agent: unknown): unknown }, "contextHold", (agent: unknown) => {
    calls++
    if (calls === 2) throw new Error("the second binding failed")
    return real(agent)
  })
  assert.throws(() => runtime.broadcastOutcome(MASTER_ID, "all", "normal"), /second binding failed/)
  t.mock.restoreAll()
  assert.equal(calls, 2)
  assert.equal(contextsOf(runtime).has(a), false, "the binding made first was taken back")
  assert.equal(contextsOf(runtime).has(b), false)
  assert.equal(digest(dir), flushed, "nothing was written")
  assert.notEqual(before, "")
})

test("a hold that was newly detected stays and stays unsaved when the write is refused, and stale settings authorize nothing", async (t) => {
  const { open, dir } = await rig(t)
  const runtime = open()
  runtime.flush()
  contextsOf(runtime).delete(MASTER_ID)
  const real = (runtime as unknown as { contextHold(agent: unknown): unknown }).contextHold.bind(runtime)
  t.mock.method(runtime as unknown as { contextHold(agent: unknown): unknown }, "contextHold", (agent: unknown) => {
    const result = real(agent)
    // The record is changed in place, as the real one is: an alias taken before would show the hold as it always was.
    const record = contextsOf(runtime).get(MASTER_ID) as { held?: { reason: string; at: number } }
    record.held = { reason: "legacy", at: 1 }
    return result
  })
  const original = fs.renameSync
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (String(to).endsWith("state.json")) throw new Error("the disk refused")
    return original(from, to)
  })
  syncBuiltinESMExports()
  try {
    assert.throws(() => runtime.chat("refused"), RuntimeError)
  } finally {
    restoreFs(t)
  }
  const record = contextsOf(runtime).get(MASTER_ID) as { held?: unknown } | undefined
  assert.ok(record?.held, "the protective hold stays")
  assert.equal((runtime as unknown as { contextsUnsaved: boolean }).contextsUnsaved, true, "and is still to be saved")
  // Settings that cannot be verified: nothing is bound, nothing is saved, nothing is queued.
  contextsOf(runtime).delete(MASTER_ID)
  const before = digest(dir)
  t.mock.method(runtime as unknown as { policyFresh(): boolean }, "policyFresh", () => false)
  assert.throws(
    () => runtime.chat("under stale settings"),
    (e) => e instanceof RuntimeError && e.code === "busy",
  )
  t.mock.restoreAll()
  assert.equal(contextsOf(runtime).has(MASTER_ID), false, "no binding under stale settings")
  assert.equal(digest(dir), before)
  assert.equal(runtime.queuePressure().unresolved, 0)
})

/** A host over the same inert project, closed after the test. */
async function hostFor(t: TestContext, r: Rig): Promise<{ host: RuntimeHost; runtime: NativeRuntime }> {
  const host = new RuntimeHost({ deps: r.deps() })
  await host.select(r.dir)
  t.after(async () => {
    await host.close().catch(() => undefined)
  })
  return { host, runtime: host.get() }
}

test("through the shared operation, an unconfirmed save is outcome_uncertain with do-not-resend guidance, and a plain busy stays temporarily unavailable", async (t) => {
  const r = await rig(t)
  const { host, runtime } = await hostFor(t, r)
  runtime.flush()
  // A plain busy state is a definite refusal and keeps its own code.
  const unblock = blockMutex(r.dir)
  let plain: ApiResult
  try {
    plain = await handleRuntimeCommand(host, "runtime_chat", { content: "busy first" })
  } finally {
    unblock()
  }
  assert.equal(plain.ok, false)
  assert.equal(plain.code, "temporarily_unavailable", "an ordinary busy is not an unknown outcome")
  assert.equal(runtime.queuePressure().unresolved, 0)
  // A lost acknowledgement that cannot be proven either way is an unknown outcome, not a refusal.
  lose(t, "other_bytes")
  let result: ApiResult
  try {
    result = await handleRuntimeCommand(host, "runtime_chat", { content: "did this land?" })
  } finally {
    restoreFs(t)
  }
  assert.equal(result.ok, false)
  assert.equal(result.code, "outcome_uncertain")
  assert.match(result.message, /may or may not have been saved/)
  assert.match(result.message, /Do not send it again/)
  assert.doesNotMatch(result.message, /refused|not sent|nothing was (sent|saved)/i, "never described as refused")
  assert.doesNotMatch(result.message, /activat|resume/i, "no instruction to activate held work")
  assert.deepEqual(result.data, { unconfirmed: true })
})

test("the TUI chat controls keep the draft of an unconfirmed save, latch it, and never resend it on buffered Enter presses", async (t) => {
  const r = await rig(t)
  const { host, runtime } = await hostFor(t, r)
  runtime.flush()
  const calls: Fields[] = []
  const backend: Coordinator = {
    project: r.dir,
    async call(command, args) {
      if (command === "capabilities")
        return {
          ok: true,
          message: "ok",
          data: {
            contract_version: 1,
            instance_id: "test",
            project_epoch: "epoch",
            coordination_stopped: false,
            actions: Object.fromEntries(
              [
                "workspace_state",
                "workspace_select",
                "capabilities",
                "diagnostics",
                "runtime_state",
                "runtime_events",
                "runtime_transcript",
                "runtime_chat",
                "runtime_agent",
              ].map((name) => [name, { state: "supported" }]),
            ),
          },
        }
      if (command === "runtime_state")
        return {
          ok: true,
          message: "ok",
          data: {
            available: true,
            configured: true,
            agents: [{ id: MASTER_ID, name: "Master", role: "Master AI", is_master: true, status: "idle" }],
            permissions: { pending: [] },
            notifications: [],
          },
        }
      if (command === "runtime_transcript") return { ok: true, message: "ok", data: { items: [] } }
      if (command === "runtime_events") return { ok: true, message: "ok", data: { seq: 0, events: [] } }
      if (command === "workspace_select")
        return { ok: true, message: "Project selected.", data: { project_epoch: "epoch" } }
      if (command === "runtime_chat") {
        calls.push({ ...(args ?? {}) })
        return handleRuntimeCommand(host, "runtime_chat", args ?? {}) // the real shared operation
      }
      return { ok: false, message: "unsupported in this fixture" }
    },
    async close() {},
  }
  const model = new TuiController(backend)
  model.selection.view = "Chat"
  await model.refresh()
  await model.key({ paste: true, character: "did this land?" })
  lose(t, "other_bytes")
  try {
    await model.key({ name: "return" })
  } finally {
    restoreFs(t)
  }
  assert.equal(model.chat.sendState, "uncertain", "latched as unconfirmed")
  assert.equal(model.chat.input, "did this land?", "the draft is kept")
  assert.equal(model.error, true)
  assert.match(model.notice, /unconfirmed/i)
  assert.match(model.notice, /not be resent automatically/i)
  assert.equal(calls.length, 1)
  // Buffered Enter presses never reach the runtime again.
  await model.key({ name: "return" })
  await model.key({ name: "return" })
  assert.equal(calls.length, 1, "no automatic resend")
  assert.equal(runtime.queuePressure().unresolved, 0, "and the runtime queued nothing more")
})
