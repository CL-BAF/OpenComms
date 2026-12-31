/**
 * OC21-A41-T: atomic turn pickup. A queued message is never seen as delivered, by an event or by a save, before the turn intent that
 * names it is durable, and a pickup that fails before its commit leaves every row queued and announces nothing.
 *
 * Everything runs the real runner on a private, disposable project. The model is a scripted function in this file, the provider
 * destination is an owned loopback server that must receive nothing, and no credential, host or service is involved. Queues of
 * 255 and 256 are built with real admissions, never with a manual trigger array. Chat messages are IMPORTANT priority (they extend
 * a turn at its next step, they do not interrupt it); the interrupting cases use a real URGENT message from a worker to the master.
 */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import { MASTER_ID, NativeRuntime, RuntimeError } from "../../../src/runtime/runtime.js"
import { defaultSettings, validSettings } from "../../../src/runtime/settings.js"
import { FakeProvider } from "./fake-provider.js"
import type { InferenceRequest, StreamEvent } from "../../../src/runtime/providers/types.js"
import { ScriptedAdapter, type Script } from "./scripted-provider.js"

/**
 * A model whose FIRST request is in flight with its usage already reported (as the A30 interrupted request controls do), so that an
 * abort leaves a bounded, resolved attempt rather than an unresolved one. It waits until aborted. Every later request answers.
 * `onRequest` sees each request as it starts.
 */
class HoldingAdapter extends ScriptedAdapter {
  private open!: () => void
  private readonly gate = new Promise<void>((resolve) => {
    this.open = resolve
  })
  constructor(private readonly onRequest: (call: number) => void = () => undefined) {
    super(() => ({ text: "unused" }))
  }
  /** Lets the first request finish. It ignores an abort until then, as the A30 interrupted request controls' model does. */
  release(): void {
    this.open()
  }
  override async *stream(request: InferenceRequest): AsyncGenerator<StreamEvent> {
    this.requests.push(request)
    this.onRequest(this.requests.length)
    if (this.requests.length === 1) {
      yield { type: "text", delta: "first-part " }
      await this.gate
      yield { type: "text", delta: "second-part " }
      yield { type: "usage", usage: { input_tokens: 300, output_tokens: 150 } }
      yield { type: "done", stop_reason: "end_turn" }
      return
    }
    yield { type: "text", delta: "follow-up" }
    yield { type: "usage", usage: { input_tokens: 10, output_tokens: 5 } }
    yield { type: "done", stop_reason: "end_turn" }
  }
}

interface World {
  runtime: NativeRuntime
  adapter: ScriptedAdapter
  dir: string
  start(): void
  reopen(script?: Script): Promise<{ runtime: NativeRuntime; adapter: ScriptedAdapter }>
}

async function world(
  t: TestContext,
  script: Script,
  adapterOf: (run: Script) => ScriptedAdapter = (run) => new ScriptedAdapter(run),
  teardown: () => void = () => undefined,
): Promise<World> {
  const provider = await new FakeProvider().start()
  const root = mkdtempSync(join(tmpdir(), "oc-qt-"))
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
  const opened: NativeRuntime[] = []
  const make = (run: Script, factory: (run: Script) => ScriptedAdapter) => {
    const adapter = factory(run)
    const runtime = new NativeRuntime({
      projectDir: dir,
      loadSettings: () => valid,
      saveSettings: (next) => next,
      credentials: new CredentialStore(new MemoryBackend(), {}),
      adapterFor: () => adapter,
    })
    opened.push(runtime)
    held.push(adapter)
    return { runtime, adapter }
  }
  const held: ScriptedAdapter[] = []
  const first = make(script, adapterOf)
  t.after(async () => {
    // Every gate is opened first, so a failed or timed out test never leaves a request waiting through the teardown.
    teardown()
    for (const adapter of held) (adapter as { release?: () => void }).release?.()
    syncBuiltinESMExports()
    try {
      for (const runtime of opened.reverse()) await runtime.close().catch(() => undefined)
    } finally {
      await provider.stop()
      rmSync(root, { recursive: true, force: true })
    }
    assert.equal(provider.requests.length, 0, "the owned destination received a request")
  })
  return {
    ...first,
    dir,
    start: () => first.runtime.start(),
    async reopen(run = script) {
      await opened
        .at(-1)!
        .close()
        .catch(() => undefined)
      // After a restart the model is the plain completing one: a holding adapter's gate would never be released by anyone.
      return make(run, (given) => new ScriptedAdapter(given))
    },
  }
}

const runtimeDir = (dir: string) => join(dir, ".opencomms", "runtime")
const statePath = (dir: string) => join(runtimeDir(dir), "state.json")
const lockPath = (dir: string) => join(runtimeDir(dir), "runtime.lock")
interface Disk {
  agents: Array<{ id: string; status: string; status_detail: string | null }>
  messages: Array<{
    id: string
    to: string
    from: string
    status: string
    content: string
    priority: string
    created_at: number
  }>
  turns?: Array<{ id: string; agent_id: string; triggers: string[] }>
  interruptions?: Array<{ id: string; agent_id: string; cause: string; triggers: string[]; decision: unknown }>
}
const disk = (dir: string): Disk => JSON.parse(readFileSync(statePath(dir), "utf8")) as Disk
const bytes = (dir: string) => readFileSync(statePath(dir), "utf8")
const blockMutex = (dir: string) => {
  const blocker = join(runtimeDir(dir), ".state.lock")
  writeFileSync(blocker, `${process.pid}@${Date.now()}@${"a".repeat(32)}`)
  return () => rmSync(blocker, { force: true })
}
/** The project is taken over after a crash-like stale lock: the running instance is displaced and is never closed cleanly. */
function crashed(dir: string): void {
  const pid = spawnSync(process.execPath, ["-e", "0"]).pid
  assert.ok(pid)
  writeFileSync(lockPath(dir), JSON.stringify({ pid, nonce: "stale-owner", at: 1 }))
}
async function waitFor(check: () => boolean, what: string, ms = 8000): Promise<void> {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() > until) throw new Error("Timed out waiting for " + what)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
const settle = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms))
const answer: Script = () => ({ text: "Done." })
const hang: Script = () => ({ hang: true })
const masterView = (runtime: NativeRuntime) =>
  (runtime.snapshot()["agents"] as Array<{ id: string; status: string; status_detail: string | null }>).find(
    (a) => a.id === MASTER_ID,
  )!
const RANK: Record<string, number> = { info: 0, normal: 1, important: 2, urgent: 3, blocking: 4 }
/** The order a pickup takes queued rows in: highest priority first, oldest first, ties in saved order. */
const pickupOrder = (rows: Disk["messages"]) =>
  rows
    .map((row, index) => ({ row, index }))
    .sort(
      (a, b) =>
        RANK[b.row.priority]! - RANK[a.row.priority]! || a.row.created_at - b.row.created_at || a.index - b.index,
    )
    .map((entry) => entry.row.id)

/**
 * Real chat admissions until exactly `target` rows are queued for the master, counted from the rows already there (for example the
 * operator's deployment notice). The number of admissions is finite and known first, and each one must add exactly one queued row.
 */
function fillTo(runtime: NativeRuntime, target: number): void {
  const have = runtime.queuePressure().queued
  assert.ok(have <= target, `the queue already holds ${have}, over the target ${target}`)
  for (let i = 0; i < target - have; i++) {
    const before = runtime.queuePressure().queued
    runtime.chat(`m${before}`)
    assert.equal(runtime.queuePressure().queued, before + 1, `admission ${i + 1} made no progress`)
  }
  assert.equal(runtime.queuePressure().queued, target)
}

/** A model whose first call waits for a gate, then asks for a harmless tool so that a second step (and an extension) follows. */
function gated(options: { holdSecond?: boolean } = {}) {
  let open!: () => void
  const gate = new Promise<void>((resolve) => {
    open = resolve
  })
  let openSecond!: () => void
  const second = new Promise<void>((resolve) => {
    openSecond = resolve
  })
  if (!options.holdSecond) openSecond()
  let calls = 0
  const script: Script = async () => {
    calls++
    if (calls === 1) {
      await gate
      return { calls: [{ name: "list_agents", args: {} }] }
    }
    if (calls === 2) await second // a held second step: what happens "next" cannot have happened yet
    return { text: "Done." }
  }
  return {
    script,
    release: open,
    releaseSecond: openSecond,
    /** Releases every gate, so a failed test never leaves a request waiting through teardown. */
    releaseAll: () => {
      open()
      openSecond()
    },
  }
}

/** What a listener hears about a message's delivery, in order, and what a save at that very moment holds. */
function watch(runtime: NativeRuntime, dir: string) {
  const heard: Array<{ id: string; status: string; saved: { intent: boolean; delivered: boolean; turn: number } }> = []
  runtime.subscribe((event) => {
    if (event.type !== "message_status") return
    const id = String(event.data["id"])
    const status = String(event.data["status"])
    // A listener that saves the state at this moment must find the whole truth: the intent that names the row, and the row delivered.
    runtime.flush()
    const saved = disk(dir)
    const turn = (saved.turns ?? []).find((candidate) => candidate.triggers.includes(id))
    heard.push({
      id,
      status,
      saved: {
        intent: turn !== undefined,
        delivered: saved.messages.find((m) => m.id === id)?.status === "delivered",
        turn: turn?.triggers.length ?? 0,
      },
    })
  })
  return { heard, delivered: () => heard.filter((h) => h.status === "delivered") }
}

/**
 * Inert fault injection at the replacement of the state file. `times` faulted writes (the FIRST ones after installing it, or every one
 * with "always"), then it passes through. The bytes of each faulted write are kept, so a test proves WHICH write was hit.
 */
function lose(
  t: TestContext,
  mode: "before" | "exact" | "other_bytes",
  times: number | "always" = 1,
  /** Only a write whose bytes satisfy this is faulted: the budget and tool writes around a pickup pass through. */
  match: (document: string) => boolean = () => true,
) {
  const original = fs.renameSync
  let left = times === "always" ? Infinity : times
  const faulted: string[] = []
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (!String(to).endsWith("state.json") || left <= 0 || !match(readFileSync(String(from), "utf8")))
      return original(from, to)
    left--
    if (mode === "before") {
      faulted.push(readFileSync(String(from), "utf8"))
      throw new Error("the disk refused")
    }
    original(from, to)
    faulted.push(readFileSync(String(to), "utf8"))
    if (mode === "other_bytes") writeFileSync(String(to), '{"another":"writer"}\n')
    throw new Error("the acknowledgement was lost")
  })
  syncBuiltinESMExports()
  // Whatever happens next (a failed assertion, a throwing listener, a timeout), the real function is back before anything else runs.
  t.after(() => {
    try {
      t.mock.restoreAll()
    } finally {
      syncBuiltinESMExports()
    }
  })
  return { faulted }
}
const restoreFs = (t: TestContext) => {
  t.mock.restoreAll()
  syncBuiltinESMExports()
}
/** A document that opens a turn: the write of a first pickup. */
const opensTurn = (document: string) => ((JSON.parse(document) as Disk).turns?.length ?? 0) > 0
/** Whether a saved document is the pickup of `id`: it holds a turn that names it and the row delivered. */
const isPickupOf = (document: string, id: string) => {
  const parsed = JSON.parse(document) as Disk
  return (
    (parsed.turns ?? []).some((turn) => turn.triggers.includes(id)) &&
    parsed.messages.find((m) => m.id === id)?.status === "delivered"
  )
}

test("the delivered event is heard only once the intent that names the row is saved with the row delivered", async (t) => {
  const w = await world(t, answer)
  const { delivered } = watch(w.runtime, w.dir)
  w.start()
  const row = w.runtime.chat("hello")
  await waitFor(() => w.adapter.requests.length >= 1, "the first request")
  assert.deepEqual(
    delivered().map((h) => ({ id: h.id, intent: h.saved.intent, saved: h.saved.delivered })),
    [{ id: row.id, intent: true, saved: true }],
    "a listener that saved at the event saw the intent and the delivered row together",
  )
})

test("a pickup that fails before its commit announces nothing and leaves every row queued, in memory and on disk", async (t) => {
  const w = await world(t, answer)
  const { heard } = watch(w.runtime, w.dir) // stays subscribed to the end, for the positive check too
  let unblock: (() => void) | null = null
  w.runtime.subscribe((event) => {
    if (event.type === "message" && !unblock) unblock = blockMutex(w.dir) // after the admission, before the runner wakes
  })
  w.start()
  const row = w.runtime.chat("hello")
  await waitFor(() => masterView(w.runtime).status === "blocked", "the master to be blocked", 15000)
  assert.equal(heard.length, 0, "no delivery was announced for a pickup that never committed")
  assert.match(masterView(w.runtime).status_detail ?? "", /could not be recorded before anything was sent/)
  assert.equal(w.adapter.requests.length, 0)
  assert.equal(disk(w.dir).messages.find((m) => m.id === row.id)?.status, "queued")
  assert.equal(w.runtime.queuePressure().queued, 1, "memory agrees")
  ;(unblock as unknown as () => void)()
  w.runtime.setPaused("user", MASTER_ID, false)
  await waitFor(() => w.adapter.requests.length >= 1, "the row to be processed once the write works", 15000)
  await settle(300)
  assert.equal(w.adapter.requests.length, 1)
  assert.deepEqual(
    heard.map((h) => [h.id, h.status, h.saved.intent]),
    [[row.id, "delivered", true]],
    "and it is announced once, after the commit, with its intent saved",
  )
})

test("a nested chat from the first delivered event neither starts a second turn nor replaces the open one", async (t) => {
  const w = await world(t, answer)
  let callbacks = 0
  let guard = false
  let nested = ""
  const { delivered } = watch(w.runtime, w.dir)
  w.runtime.subscribe((event) => {
    if (event.type !== "message_status" || guard) return
    guard = true // set BEFORE the nested call, which itself produces events
    callbacks++
    nested = w.runtime.chat("sent from the first delivered event").id
  })
  w.start()
  const first = w.runtime.chat("first")
  await waitFor(
    () => w.adapter.requests.length >= 1 && w.runtime.queuePressure().queued === 0,
    "both rows delivered",
    15000,
  )
  await settle(400)
  assert.equal(callbacks, 1, "the nested listener ran exactly once")
  const saved = disk(w.dir)
  assert.equal(saved.messages.length, 2, "exactly two rows")
  assert.deepEqual(
    delivered().map((h) => h.id),
    [first.id, nested],
    "each delivered once, first in first out",
  )
  assert.equal(saved.interruptions?.length ?? 0, 0, "no interruption was recorded: the open turn was never replaced")
  assert.equal(saved.turns?.length ?? 0, 0, "and no turn is left open")
  // The nested row is important, so the first step takes it into the SAME turn before the first request: one request carries both,
  // in queue order, once each, behind one intent and one completion.
  assert.equal(w.adapter.requests.length, 1, "exactly one provider request")
  const sent = JSON.stringify(w.adapter.requests[0]!.messages)
  const count = (text: string, needle: string) => text.split(needle).length - 1
  assert.equal(count(sent, '"first"'), 1, "the first input is in the request once")
  assert.equal(count(sent, "sent from the first delivered event"), 1, "and the nested one once")
  assert.ok(sent.indexOf('"first"') < sent.indexOf("sent from the first delivered event"), "in queue order")
  const items = w.runtime.transcript(MASTER_ID, 2000) as Array<{
    kind: string
    text: string
    message_id?: string | null
  }>
  assert.deepEqual(
    items.filter((item) => item.kind === "user").map((item) => [item.message_id, item.text]),
    [
      [first.id, "first"],
      [nested, "sent from the first delivered event"],
    ],
    "the history holds both inputs once each, in order, by id and text",
  )
  assert.equal(items.filter((item) => item.kind === "assistant" && item.text === "Done.").length, 1, "one completion")
  assert.deepEqual(
    saved.messages.map((m) => m.status),
    ["delivered", "delivered"],
  )
})

test("REAL 255 queued plus one IMPORTANT chat: an ordinary extension at the next step, the turn names 256 without loss or repeat", async (t) => {
  const g = gated()
  const w = await world(t, g.script, undefined, g.releaseAll)
  const ids: string[] = []
  for (let i = 0; i < 255; i++) ids.push(w.runtime.chat(`m${i}`).id)
  const { delivered } = watch(w.runtime, w.dir)
  w.start()
  await waitFor(() => w.adapter.requests.length >= 1, "the first request")
  assert.equal(disk(w.dir).turns?.[0]?.triggers.length, 255, "the first pickup named all 255 in one intent")
  const extra = w.runtime.chat("important, not urgent")
  g.release()
  await waitFor(() => w.adapter.requests.length >= 2, "the second request, after the extension")
  await settle(300)
  const heard = delivered()
  assert.deepEqual(
    heard.map((h) => h.id),
    [...ids, extra.id],
    "each row delivered exactly once, in the queue's order",
  )
  assert.equal(
    heard.at(-1)!.saved.turn,
    256,
    "the extension was saved: the turn names 256 when the last one is announced",
  )
  assert.equal(w.adapter.requests.length, 2)
})

test("REAL 256 queued plus one IMPORTANT chat: it does not fit, is held queued, and is delivered once in the next turn", async (t) => {
  const g = gated()
  const w = await world(t, g.script, undefined, g.releaseAll)
  const ids: string[] = []
  for (let i = 0; i < 256; i++) ids.push(w.runtime.chat(`m${i}`).id)
  const { delivered } = watch(w.runtime, w.dir)
  w.start()
  await waitFor(() => w.adapter.requests.length >= 1, "the first request")
  assert.equal(disk(w.dir).turns?.[0]?.triggers.length, 256, "a full turn")
  const extra = w.runtime.chat("important 257")
  g.release()
  await waitFor(() => w.adapter.requests.length >= 3, "the next turn for the held row")
  await settle(300)
  assert.deepEqual(
    delivered().map((h) => h.id),
    [...ids, extra.id],
    "the 257th is delivered after the 256, once",
  )
  assert.equal(delivered().at(-1)!.saved.turn, 1, "in a turn of its own")
})

test("REAL URGENT at 255 queued: the abort reaches the running call, the extension is recorded FIRST, and only then does the next request go", async (t) => {
  let urgentId = ""
  let recordedBeforeSecondRequest: boolean | null = null
  let dirOfWorld = ""
  const w = await world(
    t,
    answer,
    () =>
      new HoldingAdapter((call) => {
        if (call === 2) recordedBeforeSecondRequest = (disk(dirOfWorld).turns?.[0]?.triggers ?? []).includes(urgentId)
      }),
  )
  dirOfWorld = w.dir
  const worker = w.runtime.deploy("user", { name: "W", template: "general" }).id
  fillTo(w.runtime, 255)
  assert.equal(w.runtime.queuePressure().queued, 255, "the deployment notice is part of the 255")
  const expected = pickupOrder(disk(w.dir).messages.filter((m) => m.to === MASTER_ID && m.status === "queued"))
  const { delivered } = watch(w.runtime, w.dir)
  w.start()
  await waitFor(() => w.adapter.requests.length >= 1, "the first request, in flight")
  assert.deepEqual(disk(w.dir).turns?.[0]?.triggers, expected, "exact ids in the pickup order")
  const sent = w.runtime.sendMessageOutcome(worker, MASTER_ID, "urgent from the worker", "urgent", null, null)
  urgentId = sent.id
  assert.equal(disk(w.dir).messages.find((m) => m.id === urgentId)?.priority, "urgent", "received as urgent")
  assert.equal(w.adapter.requests[0]!.signal?.aborted, true, "the abort reached the call that was running")
  assert.equal(w.adapter.requests.length, 1, "and nothing was sent while the old call was still finishing")
  ;(w.adapter as HoldingAdapter).release() // the interrupted call ends and its reply is not used
  await waitFor(() => w.adapter.requests.length >= 2, "the request that carries the urgent row", 15000)
  await settle(200)
  assert.equal(recordedBeforeSecondRequest, true, "the urgent trigger was recorded before the second request was made")
  assert.deepEqual(
    delivered().map((h) => h.id),
    [...expected, urgentId],
    "exact ids and order, each once",
  )
  assert.equal(disk(w.dir).interruptions?.length ?? 0, 0, "the turn advanced, so nothing is held")
  assert.equal(w.adapter.requests.length, 2)
})

test("REAL URGENT at 256 queued: no inference on the old input, an explicit hold, one pending urgent, no retry, then a safe operator recovery after a restart", async (t) => {
  const w = await world(t, answer, () => new HoldingAdapter())
  const worker = w.runtime.deploy("user", { name: "W", template: "general" }).id
  fillTo(w.runtime, 256)
  assert.equal(w.runtime.queuePressure().queued, 256)
  const expected = pickupOrder(disk(w.dir).messages.filter((m) => m.to === MASTER_ID && m.status === "queued"))
  w.start()
  await waitFor(() => w.adapter.requests.length >= 1, "the first request, in flight")
  assert.deepEqual(disk(w.dir).turns?.[0]?.triggers, expected, "a full turn of exactly 256")
  const sent = w.runtime.sendMessageOutcome(worker, MASTER_ID, "urgent 257", "urgent", null, null)
  assert.equal(w.adapter.requests[0]!.signal?.aborted, true, "the abort reached the running call")
  ;(w.adapter as HoldingAdapter).release() // the interrupted call ends and its reply is not used
  await waitFor(() => masterView(w.runtime).status === "blocked", "the explicit hold", 15000)
  await settle(500) // a retry, if there were one, would show here
  assert.equal(
    w.adapter.requests.length,
    1,
    "no inference on the old input without a new committed trigger, and no automatic retry",
  )
  assert.match(masterView(w.runtime).status_detail ?? "", /interrupted and no new input was accepted/)
  const held = disk(w.dir)
  assert.equal(held.interruptions?.length, 1)
  assert.equal(held.interruptions?.[0]?.decision, null, "undecided")
  assert.deepEqual(held.interruptions?.[0]?.triggers, expected, "the 256 are pinned by the interruption")
  assert.equal(held.messages.find((m) => m.id === sent.id)?.status, "queued", "exactly one urgent row is pending")
  // Restart: nothing replays, the hold stays, and the urgent row is still queued once.
  const next = await w.reopen(answer)
  next.runtime.start()
  await settle(400)
  assert.equal(next.adapter.requests.length, 0, "nothing runs after the restart until it is decided")
  assert.equal(disk(w.dir).messages.find((m) => m.id === sent.id)?.status, "queued")
  // The operator's decision: a retry is accepted once, and the urgent row is delivered once, never twice.
  next.runtime.setPaused("user", MASTER_ID, false)
  const recordId = disk(w.dir).interruptions![0]!.id
  const decided = next.runtime.recoverInterruption(MASTER_ID, recordId, "retry")
  assert.equal(decided["replayed"], false, "the first decision is a new one")
  // Definite completion: the runtime is idle, nothing is queued, no turn is open, and the record carries the decision.
  await waitFor(() => next.adapter.requests.length >= 1, "the retried turn", 15000)
  await next.runtime.idle(30_000)
  // The end of the turn is saved by the runtime's own background save, not by this test.
  await waitFor(() => (disk(w.dir).turns?.length ?? 0) === 0, "the saved state to stop naming an open turn", 5000)
  const after = disk(w.dir)
  assert.equal(next.adapter.requests.length, 1, "one request for the retried turn")
  assert.equal(next.runtime.queuePressure().queued, 0, "nothing is left queued")
  assert.equal(after.turns?.length ?? 0, 0, "the current turn is cleared")
  assert.notEqual(
    after.interruptions?.find((record) => record.id === recordId)?.decision,
    null,
    "the decision is recorded",
  )
  assert.equal(after.messages.filter((m) => m.id === sent.id).length, 1)
  assert.notEqual(after.messages.find((m) => m.id === sent.id)?.status, "queued")
  // Every input is retained exactly once in the authorised history: the 256 original ones, the deployment notice among them, and the urgent one.
  const items = next.runtime.transcript(MASTER_ID, 2000) as Array<{
    kind: string
    text: string
    message_id?: string | null
  }>
  const inputs = items.filter((item) => item.kind === "user" || item.kind === "peer")
  const retained = new Map<string, number>()
  for (const item of inputs) retained.set(String(item.message_id), (retained.get(String(item.message_id)) ?? 0) + 1)
  for (const id of [...expected, sent.id])
    assert.equal(retained.get(id), 1, `input ${id} is in the history exactly once`)
  assert.ok(
    inputs.some((item) => /operator deployed/.test(item.text)),
    "the deployment notice is among them",
  )
  // And the request that carried the retry holds each of them once, or its truncation is stated exactly.
  const request = next.adapter.requests[0]!
  const carried = JSON.stringify(request.messages)
  const occurrences = (needle: string) => carried.split(needle).length - 1
  const missing = [...expected, sent.id].filter((id) => {
    const text = inputs.find((item) => item.message_id === id)?.text
    return text === undefined || occurrences(JSON.stringify(text).slice(1, -1)) < 1
  })
  assert.equal(
    missing.length,
    0,
    `${missing.length} input(s) were not in the retry request, and no truncation is documented`,
  )
  assert.equal(occurrences("urgent 257"), 1, "the urgent message is in the request exactly once")
  // A second submission of the same decision is a replay: it creates nothing and calls nothing.
  const again = (() => {
    try {
      return next.runtime.recoverInterruption(MASTER_ID, recordId, "retry")
    } catch (error) {
      return error
    }
  })()
  assert.ok(
    again instanceof RuntimeError || (again as Record<string, unknown>)["replayed"] === true,
    "the same decision again is refused or reported as a replay",
  )
  await settle(500)
  assert.equal(next.adapter.requests.length, 1, "and it caused no second call")
  assert.equal(next.runtime.queuePressure().queued, 0)
})

test("an extension refused before its commit announces nothing, the turn goes on, and the row is delivered once in the next turn", async (t) => {
  const g = gated({ holdSecond: true }) // the second step is held, so "not announced yet" is observed before anything can follow
  const w = await world(t, g.script, undefined, g.releaseAll)
  const first = w.runtime.chat("m0")
  const { delivered } = watch(w.runtime, w.dir)
  w.start()
  await waitFor(() => w.adapter.requests.length >= 1, "the first request")
  const urgent = w.runtime.chat("important")
  // The write that carries the extension is refused every time it is tried (the state writer falls back to another way of
  // replacing the file after one failed rename, so a single refusal would only be a retry). Other writes pass through.
  const fault = lose(t, "before", "always", (document) => isPickupOf(document, urgent.id))
  g.release()
  try {
    await waitFor(() => w.adapter.requests.length >= 2, "the turn to go on without it")
  } finally {
    restoreFs(t)
  }
  assert.ok(fault.faulted.length >= 1, "the fault was hit")
  assert.equal(
    fault.faulted.every((document) => isPickupOf(document, urgent.id)),
    true,
    "every refused write was the one that carried the extension, and nothing else",
  )
  assert.deepEqual(
    delivered().map((h) => h.id),
    [first.id],
    "the urgent row was not announced",
  )
  assert.equal(w.runtime.queuePressure().queued, 1, "it is still queued in memory while the second step is held")
  assert.equal(disk(w.dir).messages.find((m) => m.id === urgent.id)?.status, "queued", "and on disk")
  g.releaseSecond()
  await waitFor(() => w.adapter.requests.length >= 3, "the next turn for the row")
  await settle(300)
  assert.deepEqual(
    delivered().map((h) => h.id),
    [first.id, urgent.id],
    "delivered once, afterwards",
  )
})

test("an extension whose acknowledgement is lost after the exact bytes replaced the file is saved once, with a warning, and delivered", async (t) => {
  const g = gated()
  const w = await world(t, g.script, undefined, g.releaseAll)
  const first = w.runtime.chat("m0")
  const { delivered } = watch(w.runtime, w.dir)
  w.start()
  await waitFor(() => w.adapter.requests.length >= 1, "the first request")
  const urgent = w.runtime.chat("important")
  const fault = lose(t, "exact", 1, (document) => isPickupOf(document, urgent.id))
  g.release()
  try {
    await waitFor(() => w.adapter.requests.length >= 2, "the second request")
  } finally {
    restoreFs(t)
  }
  await settle(200)
  assert.equal(fault.faulted.length, 1)
  assert.equal(isPickupOf(fault.faulted[0]!, urgent.id), true, "the faulted write was the extension itself")
  assert.deepEqual(
    delivered().map((h) => h.id),
    [first.id, urgent.id],
  )
  assert.equal(delivered().at(-1)!.saved.turn, 2, "the saved turn names both")
  assert.equal(w.adapter.requests.length, 2)
})

test("an extension whose outcome cannot be proven ends the turn, blocks the agent with the unknown sentence, and writes nothing more", async (t) => {
  const g = gated()
  const w = await world(t, g.script, undefined, g.releaseAll)
  const first = w.runtime.chat("m0")
  const { delivered } = watch(w.runtime, w.dir)
  w.start()
  await waitFor(() => w.adapter.requests.length >= 1, "the first request")
  const urgent = w.runtime.chat("important")
  const fault = lose(t, "other_bytes", 1, (document) => isPickupOf(document, urgent.id))
  g.release()
  try {
    await waitFor(() => /may or may not/.test(masterView(w.runtime).status_detail ?? ""), "the unknown outcome", 15000)
  } finally {
    restoreFs(t)
  }
  assert.equal(fault.faulted.length, 1)
  assert.equal(isPickupOf(fault.faulted[0]!, urgent.id), true, "the unproven write was the extension")
  assert.equal(masterView(w.runtime).status, "blocked")
  assert.doesNotMatch(masterView(w.runtime).status_detail ?? "", /stays queued|retry|resend/i)
  assert.deepEqual(
    delivered().map((h) => h.id),
    [first.id],
    "the unproven extension was never announced",
  )
  assert.equal(w.adapter.requests.length, 1, "no request was made on the old input")
  const frozen = bytes(w.dir)
  assert.throws(
    () => w.runtime.flush(),
    (e) => e instanceof RuntimeError && /may or may not have been saved/.test(e.message),
  )
  await settle(300)
  assert.equal(bytes(w.dir), frozen, "no later write")
})

test("a first pickup whose acknowledgement is lost after the exact bytes replaced the file is saved with a warning and the turn runs once", async (t) => {
  const w = await world(t, answer)
  const { delivered } = watch(w.runtime, w.dir)
  let fault: { faulted: string[] } | null = null
  w.runtime.subscribe((event) => {
    if (event.type === "message" && !fault) fault = lose(t, "exact", 1, opensTurn) // the write that opens the turn
  })
  w.start()
  const row = w.runtime.chat("hello")
  try {
    await waitFor(() => w.adapter.requests.length >= 1, "the first request")
  } finally {
    restoreFs(t)
  }
  await settle(200)
  assert.equal(fault!.faulted.length, 1, "the fault hit exactly one write")
  assert.equal(isPickupOf(fault!.faulted[0]!, row.id), true, "and it was the pickup itself")
  assert.deepEqual(
    delivered().map((h) => ({ id: h.id, intent: h.saved.intent })),
    [{ id: row.id, intent: true }],
  )
  assert.equal(w.adapter.requests.length, 1)
})

test("a first pickup whose outcome cannot be proven blocks the agent with its own sentence, announces nothing and never says it stays queued", async (t) => {
  const w = await world(t, answer)
  const { heard } = watch(w.runtime, w.dir)
  let fault: { faulted: string[] } | null = null
  w.runtime.subscribe((event) => {
    if (event.type === "message" && !fault) fault = lose(t, "other_bytes", 1, opensTurn)
  })
  w.start()
  const row = w.runtime.chat("hello")
  try {
    await waitFor(() => masterView(w.runtime).status === "blocked", "the agent to be blocked", 15000)
  } finally {
    restoreFs(t)
  }
  assert.equal(isPickupOf(fault!.faulted[0]!, row.id), true, "the unproven write was the pickup")
  const detail = masterView(w.runtime).status_detail ?? ""
  assert.match(detail, /may or may not have been saved/)
  assert.doesNotMatch(
    detail,
    /stays queued|stay queued|nothing was sent and/i,
    "no claim that it is definitely still queued",
  )
  assert.doesNotMatch(detail, /try again|retry|resend/i, "no replay hint")
  assert.deepEqual(heard, [], "nothing was announced")
  assert.equal(w.adapter.requests.length, 0)
  assert.throws(
    () => w.runtime.chat("again"),
    (e) => e instanceof RuntimeError && /may or may not/.test(e.message),
  )
})

test("PERSISTENT loss of acknowledgements: the pickup is saved once, the owner then fails closed, and the next owner finds it pinned and recoverable without a duplicate", async (t) => {
  const w = await world(t, answer)
  let announced = 0
  let installed = false
  w.runtime.subscribe((event) => {
    if (event.type === "message_status" && event.data["status"] === "delivered") announced++
    if (event.type === "message" && !installed) {
      installed = true
      lose(t, "exact", "always") // every state write from now on loses its acknowledgement
    }
  })
  w.start()
  const row = w.runtime.chat("hello")
  await waitFor(() => disk(w.dir).messages.find((m) => m.id === row.id)?.status === "delivered", "the saved delivery")
  await settle(500)
  restoreFs(t)
  assert.equal(announced, 1, "announced exactly once while the fault lasted")
  const saved = disk(w.dir)
  assert.equal(saved.turns?.[0]?.triggers.includes(row.id), true, "the intent is saved with it")
  assert.ok(w.adapter.requests.length <= 1, "no repeated request on the old input")
  await settle(400)
  assert.equal(announced, 1, "and a saved delivery is never repeated once the fault is over")
  // The owner that lost track of its own writes does not go on: the next owner finds the turn pinned and decides it.
  const next = await w.reopen()
  next.runtime.start()
  await settle(400)
  assert.equal(next.runtime.queuePressure().queued, 0, "the row is not queued again")
  const after = disk(w.dir)
  const named = [...(after.turns ?? []), ...(after.interruptions ?? [])].filter((entry) =>
    entry.triggers.includes(row.id),
  )
  assert.equal(named.length, 1, "pinned exactly once, by one record")
  assert.equal(after.messages.filter((m) => m.id === row.id).length, 1)
  assert.equal(next.adapter.requests.length, 0, "nothing is replayed before a decision")
  assert.equal(next.runtime.queuePressure().pinned, 1)
})

test("a stop and an immediate resume caused at the delivered event stops the old turn: no request from it, the input stays recorded", async (t) => {
  const w = await world(t, answer)
  let done = false
  w.runtime.subscribe((event) => {
    if (event.type !== "message_status" || done) return
    done = true
    w.runtime.emergencyStop()
    w.runtime.setPaused("user", MASTER_ID, false) // resumed at once: a different stop generation
  })
  w.start()
  const row = w.runtime.chat("hello")
  await waitFor(() => (disk(w.dir).interruptions ?? []).length >= 1, "the interruption to be recorded", 15000)
  await settle(300)
  assert.equal(w.adapter.requests.length, 0, "no provider call from the stale turn, even across the immediate resume")
  const saved = disk(w.dir)
  assert.deepEqual(saved.interruptions?.[0]?.triggers, [row.id], "the accepted input is pinned by the interruption")
  assert.notEqual(
    saved.messages.find((m) => m.id === row.id)?.status,
    "queued",
    "it is never put back to be sent again",
  )
})

for (const boundary of ["agent_status", "turn_started"] as const) {
  test(`a stop and an immediate resume at the ${boundary} announcement ends the turn before any request`, async (t) => {
    const w = await world(t, answer)
    let reached = 0
    w.runtime.subscribe((event) => {
      if (event.type !== boundary) return
      if (boundary === "agent_status" && (event.data["status"] as string) !== "running") return
      reached++
      if (reached > 1) return
      w.runtime.emergencyStop()
      w.runtime.setPaused("user", MASTER_ID, false)
    })
    w.start()
    const row = w.runtime.chat("hello")
    await waitFor(() => (disk(w.dir).interruptions ?? []).length >= 1, "the interruption", 15000)
    await settle(300)
    assert.equal(reached, 1, "the listener at this boundary was reached")
    assert.equal(w.adapter.requests.length, 0, "no new model request from the original work")
    assert.deepEqual(disk(w.dir).interruptions?.[0]?.triggers, [row.id])
  })
}

test("a pause made by the delivery listener keeps its paused status, records the pause, and makes no request", async (t) => {
  const w = await world(t, answer)
  let done = false
  w.runtime.subscribe((event) => {
    if (event.type !== "message_status" || done) return
    done = true
    w.runtime.setPaused("user", MASTER_ID, true)
  })
  w.start()
  const row = w.runtime.chat("hello")
  await waitFor(() => (disk(w.dir).interruptions ?? []).length >= 1, "the pause to be recorded", 15000)
  await settle(300)
  assert.equal(masterView(w.runtime).status, "paused", "the pause was not overwritten by running or blocked")
  assert.equal(w.adapter.requests.length, 0)
  assert.equal(disk(w.dir).interruptions?.[0]?.cause, "pause")
  assert.deepEqual(disk(w.dir).interruptions?.[0]?.triggers, [row.id])
})

test("a real pause and an immediate resume inside the same callback: no request on the old work, a durable pause record with the original id, and no spontaneous replay", async (t) => {
  const w = await world(t, answer)
  let reached = 0
  w.runtime.subscribe((event) => {
    if (event.type !== "message_status" || reached) return
    reached++
    w.runtime.setPaused("user", MASTER_ID, true)
    w.runtime.setPaused("user", MASTER_ID, false) // resumed in the very same synchronous callback
  })
  w.start()
  const row = w.runtime.chat("hello")
  await waitFor(() => (disk(w.dir).interruptions ?? []).length >= 1, "the pause to be recorded", 15000)
  await settle(500)
  assert.equal(reached, 1, "the callback was reached")
  assert.equal(w.adapter.requests.length, 0, "no request on the old work")
  const saved = disk(w.dir)
  assert.equal(saved.interruptions?.length, 1, "one record, not two")
  assert.equal(saved.interruptions?.[0]?.cause, "pause", "the real cause is kept")
  assert.deepEqual(saved.interruptions?.[0]?.triggers, [row.id], "it names the original input")
  assert.equal(saved.interruptions?.[0]?.decision, null, "undecided: an operator decides")
  assert.notEqual(
    saved.messages.find((m) => m.id === row.id)?.status,
    "queued",
    "the input is never put back to be sent again",
  )
  // Nothing replays by itself, and a new input does not start a turn on top of the undecided one.
  const later = w.runtime.chat("later")
  await settle(800)
  assert.equal(w.adapter.requests.length, 0, "no spontaneous replay and no new turn behind an undecided interruption")
  assert.equal(disk(w.dir).messages.find((m) => m.id === later.id)?.status, "queued")
})

test("a runtime closed at the delivered event makes no request from the old turn, and a restart pins the input without replaying it", async (t) => {
  const w = await world(t, answer)
  let done = false
  w.runtime.subscribe((event) => {
    if (event.type !== "message_status" || done) return
    done = true
    void w.runtime.close().catch(() => undefined)
  })
  w.start()
  const row = w.runtime.chat("hello")
  await waitFor(() => (disk(w.dir).interruptions ?? []).length >= 1, "the interruption to be recorded", 15000)
  assert.equal(w.adapter.requests.length, 0)
  const next = await w.reopen()
  next.runtime.start()
  await settle(300)
  assert.equal(next.adapter.requests.length, 0, "nothing is replayed after the restart")
  const saved = disk(w.dir)
  assert.equal(saved.interruptions?.length, 1)
  assert.deepEqual(saved.interruptions?.[0]?.triggers, [row.id])
  assert.equal(next.runtime.queuePressure().queued, 0)
  assert.equal(next.runtime.queuePressure().pinned, 1)
})

test("a lost project lease at the delivered event is contained: no request, no write, no unhandled rejection, and the next owner recovers", async (t) => {
  const w = await world(t, answer)
  const rejections: unknown[] = []
  const record = (reason: unknown) => rejections.push(reason)
  process.on("unhandledRejection", record)
  t.after(() => void process.off("unhandledRejection", record))
  let done = false
  let heard = 0
  w.runtime.subscribe((event) => {
    if (event.type !== "message_status" || done) return
    done = true
    heard++
    crashed(w.dir) // another owner takes the project at the moment of delivery
  })
  w.start()
  const row = w.runtime.chat("hello")
  await waitFor(() => heard === 1, "the listener at delivery")
  await settle(500)
  assert.deepEqual(rejections, [], "no unhandled rejection")
  assert.equal(w.adapter.requests.length, 0, "an owner that no longer holds the project sends nothing")
  assert.equal(masterView(w.runtime).status, "blocked", "the stale owner says it stopped")
  const frozen = bytes(w.dir)
  await settle(500)
  assert.equal(bytes(w.dir), frozen, "and writes nothing")
  // The next owner takes the project, sees the committed turn as an interruption and can decide it.
  const next = await w.reopen()
  next.runtime.start()
  await settle(300)
  assert.equal(next.adapter.requests.length, 0)
  const interruption = disk(w.dir).interruptions?.[0]
  assert.deepEqual(interruption?.triggers, [row.id])
  next.runtime.setPaused("user", MASTER_ID, false)
  next.runtime.recoverInterruption(MASTER_ID, interruption!.id, "retry")
  await waitFor(() => next.adapter.requests.length >= 1, "the retried turn", 15000)
  await settle(300)
  assert.equal(next.adapter.requests.length, 1)
})

test("a turn that was committed and then crashed is pinned on restart: never delivered again, never lost, never replayed", async (t) => {
  const w = await world(t, hang)
  w.start()
  const row = w.runtime.chat("long work")
  await waitFor(() => w.adapter.requests.length >= 1, "the request")
  crashed(w.dir)
  const next = await w.reopen(answer)
  next.runtime.start()
  await settle(300)
  const saved = disk(w.dir)
  assert.equal(saved.interruptions?.length, 1)
  assert.deepEqual(saved.interruptions?.[0]?.triggers, [row.id])
  assert.equal(saved.interruptions?.[0]?.decision, null, "undecided: an operator decides")
  assert.equal(next.adapter.requests.length, 0, "no new request until it is decided")
  assert.equal(next.runtime.queuePressure().pinned, 1)
})

test("a legacy duplicate id holds only the recipient it concerns: the agent is blocked without spinning, rows stay queued, and no other agent stalls", async (t) => {
  const w = await world(t, answer)
  const worker = w.runtime.deploy("user", { name: "W", template: "general" }).id
  const kept = w.runtime.chat("will be duplicated")
  w.runtime.sendMessage(MASTER_ID, worker, "for the worker", "normal", null, null)
  w.runtime.flush()
  await w.runtime.close()
  // Supplement: a legacy document that repeats an id cannot be produced by any operation now, so the file is edited.
  const doc = JSON.parse(readFileSync(statePath(w.dir), "utf8")) as { messages: Array<{ id: string }> }
  doc.messages.push({ ...(doc.messages.find((m) => m.id === kept.id) as { id: string }) })
  writeFileSync(statePath(w.dir), JSON.stringify(doc) + "\n")
  const next = await w.reopen()
  next.runtime.start()
  await waitFor(() => masterView(next.runtime).status === "blocked", "the master to be held", 15000)
  await waitFor(
    () => disk(w.dir).messages.some((m) => m.to === worker && m.status !== "queued"),
    "the worker's turn",
    15000,
  )
  await settle(300)
  const before = bytes(w.dir)
  await settle(400)
  assert.equal(bytes(w.dir), before, "the held agent does not spin: nothing is rewritten")
  const saved = disk(w.dir)
  assert.equal(
    saved.messages.filter((m) => m.id === kept.id).every((m) => m.status === "queued"),
    true,
    "every copy is still queued",
  )
  assert.match(masterView(next.runtime).status_detail ?? "", /more than once/)
})

test("an open turn is never replaced by a fresh pickup: it is recorded as interrupted and the pickup is held for the decision", async (t) => {
  const w = await world(t, hang)
  w.start()
  const first = w.runtime.chat("first")
  await waitFor(() => w.adapter.requests.length >= 1, "the first request")
  // Supplement: a second pickup while the first turn is still open can only be reached by calling the step directly.
  const agents = (w.runtime as unknown as { agents: Map<string, unknown> }).agents
  const pickup = (
    w.runtime as unknown as { pickup(a: unknown, m: "start", min: undefined, n: number): unknown[] }
  ).pickup.bind(w.runtime)
  const second = w.runtime.chat("second") // queued while the first turn is open (an extension at its next step would take it)
  assert.equal(second.status, "queued")
  assert.throws(
    () => pickup(agents.get(MASTER_ID), "start", undefined, 256),
    (e) => e instanceof RuntimeError && e.code === "conflict" && /decide on it first/.test(e.message),
  )
  w.runtime.flush() // the record is made in memory and saved with the next write
  const saved = disk(w.dir)
  assert.equal(saved.interruptions?.length, 1, "the open turn was recorded, not replaced")
  assert.deepEqual(saved.interruptions?.[0]?.triggers, [first.id])
  const row = saved.messages.find((m) => m.id === second.id)
  assert.ok(row, "the second row is in the saved state, found by its id")
  assert.equal(row.status, "queued", "and it was not delivered by the held pickup")
  assert.equal(saved.messages.filter((m) => m.id === second.id).length, 1)
})

test("a listener at the first announcements sees the runner as busy: its idle wait stays pending until the gated request ends, and a stop leaves no live call", async (t) => {
  const g = gated()
  const w = await world(t, g.script, undefined, g.releaseAll)
  const observed: Array<{ boundary: string; busy: boolean }> = []
  let idleSettled = false
  let idleWait: Promise<void> | null = null
  w.runtime.subscribe((event) => {
    if (idleWait) return
    if (event.type === "message_status") {
      const runner = (w.runtime as unknown as { runners: Map<string, { busy: boolean }> }).runners.get(MASTER_ID)!
      observed.push({ boundary: "delivered", busy: runner.busy })
      idleWait = w.runtime.idle().then(() => {
        idleSettled = true
      })
    }
  })
  w.start()
  w.runtime.chat("hello")
  await waitFor(() => w.adapter.requests.length >= 1, "the first request, held at its gate")
  await settle(300)
  assert.deepEqual(observed, [{ boundary: "delivered", busy: true }], "busy at the very first announcement")
  assert.equal(idleSettled, false, "the idle wait is still pending while a request is held")
  g.release()
  await waitFor(() => idleSettled, "the idle wait to settle with the turn", 15000)
  assert.equal(w.adapter.requests.length, 2, "the turn ran to its end before idle settled")
})

test("a stop requested from the first announcement waits for the real end of the turn, and no request is made after it", async (t) => {
  const w = await world(t, answer)
  let stopped: Promise<void> | null = null
  let reached = 0
  w.runtime.subscribe((event) => {
    if (event.type !== "message_status" || stopped) return
    reached++
    const runner = (w.runtime as unknown as { runners: Map<string, { stop(): Promise<void> }> }).runners.get(MASTER_ID)!
    stopped = runner.stop() // called synchronously from the announcement, before the loop's promise is returned
  })
  w.start()
  const row = w.runtime.chat("hello")
  await waitFor(() => (disk(w.dir).interruptions ?? []).length >= 1, "the interruption", 15000)
  await stopped
  assert.equal(reached, 1, "the listener at the first announcement was reached")
  assert.equal(w.adapter.requests.length, 0, "no live call after the stop")
  assert.deepEqual(disk(w.dir).interruptions?.[0]?.triggers, [row.id], "the real interruption is kept, once")
  assert.equal(disk(w.dir).interruptions?.length, 1)
})
