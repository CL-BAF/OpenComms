/**
 * OC21-A41-S1: what a direct chat, an agent send and a broadcast do when they are admitted or refused.
 *
 * Every case runs the real runtime operations on a private, disposable project. No runner is started, so no model is ever called,
 * and the provider destination is an owned loopback server that must receive nothing. A few cases reach a private member through a
 * cast and say so: those are labelled as supplements to a real sequence, never the only evidence.
 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { communicationTools, masterTools } from "../../../src/runtime/agent-tools.js"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import { MASTER_ID, NativeRuntime, RuntimeError } from "../../../src/runtime/runtime.js"
import { defaultSettings, validSettings, type RuntimeSettings } from "../../../src/runtime/settings.js"
import { FakeProvider } from "./fake-provider.js"
import { ScriptedAdapter } from "./scripted-provider.js"

interface World {
  runtime: NativeRuntime
  dir: string
  credentials: CredentialStore
  provider: FakeProvider
}

async function world(t: TestContext, patch: (s: RuntimeSettings) => void = () => undefined): Promise<World> {
  const provider = await new FakeProvider().start()
  const root = mkdtempSync(join(tmpdir(), "oc-qa-"))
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
  patch(s)
  const valid = validSettings(s)
  const adapter = new ScriptedAdapter(() => {
    throw new Error("a model call was made")
  })
  const credentials = new CredentialStore(new MemoryBackend(), {})
  const runtime = new NativeRuntime({
    projectDir: dir,
    loadSettings: () => valid,
    saveSettings: (next) => next,
    credentials,
    adapterFor: () => adapter,
  })
  t.after(async () => {
    try {
      await runtime.close()
    } finally {
      await provider.stop()
      rmSync(root, { recursive: true, force: true })
    }
    assert.equal(provider.requests.length, 0, "the owned destination received a request")
  })
  return { runtime, dir, credentials, provider }
}

const statePath = (dir: string) => join(dir, ".opencomms", "runtime", "state.json")
const raw = (dir: string) => readFileSync(statePath(dir))
const digest = (dir: string) => createHash("sha256").update(raw(dir)).digest("hex")
const disk = (dir: string) =>
  JSON.parse(raw(dir).toString("utf8")) as { messages: Array<{ id: string; status: string; to: string; from: string }> }
const limit = (error: unknown) => error instanceof RuntimeError && error.code === "limit"
const worker = (runtime: NativeRuntime, name: string) => runtime.deploy("user", { name, template: "general" }).id

test("a chat is written and verified before anyone hears of it, and its row is what the caller gets", async (t) => {
  const { runtime, dir } = await world(t)
  const seen: Array<{ id: string; onDisk: boolean }> = []
  const stop = runtime.subscribe((event) => {
    if (event.type !== "message") return
    const id = (event.data["message"] as { id: string }).id
    seen.push({ id, onDisk: disk(dir).messages.some((m) => m.id === id) })
  })
  const row = runtime.chat("first")
  stop()
  assert.equal(row.status, "queued")
  assert.deepEqual(seen, [{ id: row.id, onDisk: true }], "the file already held the message when the event went out")
  assert.deepEqual(
    disk(dir).messages.map((m) => m.id),
    [row.id],
  )
  assert.equal(runtime.queuePressure().queued, 1)
})

test("a text over any limit is refused with a typed error and changes nothing anyone can see", async (t) => {
  const { runtime, dir } = await world(t)
  runtime.chat("an ordinary message first, so there is a saved state to compare")
  const before = { file: digest(dir), view: JSON.stringify(runtime.snapshot()), pressure: runtime.queuePressure() }
  let heard = 0
  const stop = runtime.subscribe(() => heard++)
  const refused: Array<[string, string]> = [
    ["20,001 characters", "a".repeat(20_001)],
    ["16,001 three byte characters (48,003 bytes)", "あ".repeat(16_001)],
    ["control characters whose saved row is over 96,000 bytes", "\u0001".repeat(16_100)],
    ["a visible message with over 96,000 escaped bytes", "test" + "\u0001".repeat(16_100)],
  ]
  for (const [what, text] of refused) assert.throws(() => runtime.chat(text), limit, what)
  stop()
  assert.equal(heard, 0, "no event for a refused input")
  assert.equal(digest(dir), before.file, "the saved state is the same bytes")
  assert.equal(JSON.stringify(runtime.snapshot()), before.view, "nothing visible changed")
  assert.deepEqual(
    { ...runtime.queuePressure(), oldest_unresolved_ms: 0 },
    { ...before.pressure, oldest_unresolved_ms: 0 },
  )
  // The exact edge is accepted: 20,000 characters, 16,000 three byte characters.
  assert.equal(runtime.chat("a".repeat(20_000)).status, "queued")
  assert.equal(runtime.chat("あ".repeat(16_000)).status, "queued")
})

test("a text that only exceeds a limit once protected values are projected is refused, never cut", async (t) => {
  const { runtime, dir, credentials } = await world(t)
  const secret = "k9Qz7Lm2"
  await credentials.set("SYNTH_KEY", secret)
  runtime.chat("first, so a state exists")
  const before = digest(dir)
  // 2,100 copies are 16,800 characters as sent and, with each replaced by the 10 character placeholder, 21,000 as saved.
  assert.throws(() => runtime.chat(secret.repeat(2_100)), limit)
  assert.equal(digest(dir), before)
  // Within the limit after projection it is accepted and no part of the value reaches the file.
  runtime.chat(secret.repeat(1_900))
  assert.ok(!raw(dir).toString("utf8").includes(secret))
})

test("a refused chat resets nothing: a failed master stays failed until a message is really saved", async (t) => {
  const { runtime } = await world(t)
  // Supplement: the status is set directly because no real sequence here fails a master without a provider call.
  const agents = (runtime as unknown as { agents: Map<string, { status: string }> }).agents
  agents.get(MASTER_ID)!.status = "failed"
  assert.throws(() => runtime.chat("a".repeat(20_001)), limit)
  assert.equal(agents.get(MASTER_ID)!.status, "failed")
  runtime.chat("fits")
  const status = (runtime.snapshot()["agents"] as Array<{ id: string; status: string }>).find(
    (a) => a.id === MASTER_ID,
  )!.status
  assert.equal(status, "idle")
})

test("send and broadcast say what really happened: queued, recorded as a drop, or refused", async (t) => {
  const { runtime } = await world(t, (s) => {
    s.runtime.max_message_hops = 1
  })
  const a = worker(runtime, "A")
  worker(runtime, "B")
  const [send] = communicationTools(runtime).filter((x) => x.name === "send_message")
  const ctx = { agentId: a } as never
  const first = await send!.run({ to: "master", content: "one" }, ctx)
  assert.match(String(first.content), /queued for/)
  const firstId = /(msg_[0-9a-f]+)/.exec(String(first.content))![1]!
  // Replies deepen the chain: hops 1 is allowed, hops 2 is past the limit and is recorded as a drop with its reason.
  const second = runtime.sendMessageOutcome(MASTER_ID, a, "two", "normal", firstId, null)
  assert.equal(second.status, "queued")
  const dropped = await send!.run({ to: "master", content: "three", reply_to: second.id }, ctx)
  assert.match(String(dropped.content), /was NOT queued/)
  assert.match(String(dropped.content), /Hop limit/)
  // Broadcast: one result per recipient and an exact queued count.
  const all = runtime.broadcastOutcome(MASTER_ID, "everyone", "normal")
  assert.equal(all.length, 2)
  assert.ok(all.every((r) => r.status === "queued"))
  // A refused batch queues no one.
  const before = runtime.queuePressure().queued
  assert.throws(() => runtime.broadcastOutcome(MASTER_ID, "x".repeat(20_001), "normal"), limit)
  assert.equal(runtime.queuePressure().queued, before)
})

test("the attempt is counted and the report mark follows the save: a refused send marks nothing", async (t) => {
  const { runtime } = await world(t, (s) => {
    s.runtime.max_messages_per_turn = 2
  })
  const a = worker(runtime, "A")
  const marks = (runtime as unknown as { reportedThisTurn: Set<string> }).reportedThisTurn // supplement: no public view of it
  assert.throws(() => runtime.sendMessage(a, MASTER_ID, "x".repeat(20_001), "normal", null, null), limit)
  assert.ok(!marks.has(a), "a refused report is not recorded as reported")
  assert.throws(() => runtime.sendMessage(a, MASTER_ID, "x".repeat(20_001), "normal", null, null), limit)
  // Two refused attempts used the whole allowance of this turn, so even a fitting message is now over the per turn limit.
  assert.throws(
    () => runtime.sendMessage(a, MASTER_ID, "fits", "normal", null, null),
    (error) => limit(error) && /sent 2 messages this turn/.test((error as Error).message),
  )
  assert.ok(!marks.has(a))
})

test("a listener may admit another message while one is being announced: both are saved once, in order", async (t) => {
  const { runtime, dir } = await world(t)
  let nested: string | null = null
  let started = false
  const stop = runtime.subscribe((event) => {
    if (event.type !== "message" || started) return
    started = true
    nested = runtime.chat("sent from a listener").id
  })
  const outer = runtime.chat("outer")
  stop()
  const ids = disk(dir).messages.map((m) => m.id)
  assert.deepEqual(ids, [outer.id, nested])
  assert.equal(new Set(ids).size, 2)
  assert.equal(runtime.queuePressure().queued, 2)
})

test("a stop that arrives while a batch is being announced leaves every row saved and queued and wakes nobody", async (t) => {
  const { runtime, dir } = await world(t)
  for (const name of ["A", "B", "C"]) worker(runtime, name)
  // Supplement: the wake of a recipient is observed through the method itself. It does nothing here (no runner is started),
  // and what is asserted is whether the admission asked for it.
  const baseline = runtime.queuePressure().queued // the three deployment notices are legacy rows
  const woken: string[] = []
  const wake = (runtime as unknown as { wake(m: { to: string }): void }).wake.bind(runtime)
  t.mock.method(runtime as unknown as { wake(m: { to: string }): void }, "wake", (m: { to: string }) => {
    woken.push(m.to)
    wake(m)
  })
  const control = runtime.broadcastOutcome(MASTER_ID, "control", "normal")
  assert.equal(woken.length, 3, "without a stop every recipient is woken")
  woken.length = 0
  let stopped = false
  const stop = runtime.subscribe((event) => {
    if (event.type !== "message" || stopped) return
    stopped = true
    runtime.stopProject()
  })
  const batch = runtime.broadcastOutcome(MASTER_ID, "raced", "normal")
  stop()
  assert.equal(batch.length, 3)
  assert.deepEqual(woken, [], "the stop that arrived during the announcement woke no one")
  const saved = disk(dir).messages.map((m) => m.id)
  for (const result of [...control, ...batch]) assert.ok(saved.includes(result.id), "every row of the batch was saved")
  assert.equal(runtime.queuePressure().queued, baseline + 6)
})

test("a project stop refuses before anything is written, and a stopped agent's recorded queue is untouched", async (t) => {
  const { runtime, dir } = await world(t)
  runtime.chat("first")
  const before = digest(dir)
  runtime.stopProject()
  const stopped = digest(dir)
  assert.throws(
    () => runtime.chat("while stopped"),
    (e) => e instanceof RuntimeError && /stop/i.test(e.message),
  )
  assert.equal(digest(dir), stopped)
  assert.notEqual(before, "")
  assert.equal(disk(dir).messages.length, 1)
})

test("a closing runtime and a closed one both refuse before anything is written", async (t) => {
  const { runtime, dir } = await world(t)
  runtime.chat("first")
  const closing = runtime.close()
  assert.throws(
    () => runtime.chat("while closing"),
    (e) => e instanceof RuntimeError && /shutting down|closed/.test(e.message),
  )
  await closing
  assert.throws(
    () => runtime.chat("after"),
    (e) => e instanceof RuntimeError && /closed/.test(e.message),
  )
  assert.equal(disk(dir).messages.length, 1)
})

test("the row bound applies to the text as sent too, even when a projection would shrink it, and nothing of it is repeated", async (t) => {
  const { runtime, dir, credentials } = await world(t)
  runtime.chat("a saved state first")
  // A protected value made of ten control characters: a run of 16,100 of them is masked down to 1,610 placeholders, so the SAVED
  // row is small while the row as sent is about 96,900 bytes, over the 96,000 byte bound.
  await credentials.set("CTRL_RUN", "\u0001".repeat(10))
  const before = digest(dir)
  let refusal: unknown = null
  try {
    runtime.chat("\u0001".repeat(16_100))
  } catch (error) {
    refusal = error
  }
  assert.ok(refusal instanceof RuntimeError && refusal.code === "limit", "refused as a typed limit")
  assert.match((refusal as Error).message, /as saved|bytes/)
  assert.ok(!(refusal as Error).message.includes("\u0001"), "the sentence repeats none of the text")
  assert.equal(digest(dir), before)
  assert.equal(runtime.queuePressure().queued, 1)
})

test("chat, direct messages and broadcasts refuse invisible input without adding queue rows", async (t) => {
  const { runtime, dir } = await world(t)
  const a = worker(runtime, "A")
  worker(runtime, "B")
  runtime.flush()
  const before = digest(dir)
  const queued = runtime.queuePressure().queued // Deployment already queued work for both agents.
  const invisible = "\u0001\u2060\u2800"
  assert.throws(() => runtime.chat(invisible), /message is empty/)
  assert.throws(() => runtime.sendMessage(a, MASTER_ID, invisible, "normal", null, null), /message is empty/)
  assert.throws(() => runtime.broadcastOutcome(MASTER_ID, invisible, "normal"), /message is empty/)
  assert.equal(digest(dir), before)
  assert.equal(runtime.queuePressure().queued, queued)
  const visible = "  👩\u200d🔧  "
  const sent = runtime.broadcastOutcome(MASTER_ID, visible, "normal")
  assert.deepEqual(
    sent.map((result) => result.message.content),
    [visible, visible],
  )
  assert.equal(runtime.queuePressure().queued, queued + 2)
})

test("a send and a whole broadcast enforce the current stop for the sender and every recipient, as chat does", async (t) => {
  const { runtime, dir } = await world(t)
  const a = worker(runtime, "A")
  const b = worker(runtime, "B")
  runtime.flush()
  const before = digest(dir)
  runtime.emergencyStop()
  // Everyone is stopped: nothing is sent by or to anyone.
  assert.throws(
    () => runtime.sendMessage(a, MASTER_ID, "stopped", "normal", null, null),
    (e) => e instanceof RuntimeError && /stop/i.test(e.message),
  )
  assert.throws(
    () => runtime.broadcastOutcome(MASTER_ID, "stopped", "normal"),
    (e) => e instanceof RuntimeError && /stop/i.test(e.message),
  )
  // Only the master and A are resumed: a broadcast still reaches B, so the WHOLE batch is refused, A included.
  runtime.setPaused("user", MASTER_ID, false)
  runtime.setPaused("user", a, false)
  const queued = runtime.queuePressure().queued
  assert.throws(
    () => runtime.broadcastOutcome(MASTER_ID, "partial", "normal"),
    (e) => e instanceof RuntimeError && /stop/i.test(e.message),
  )
  assert.equal(runtime.queuePressure().queued, queued, "no recipient got a copy")
  assert.equal(runtime.sendMessageOutcome(a, MASTER_ID, "resumed", "normal", null, null).status, "queued")
  runtime.setPaused("user", b, false)
  assert.equal(runtime.broadcastOutcome(MASTER_ID, "everyone", "normal").length, 2)
  assert.notEqual(digest(dir), before)
})

test("a stop and a resume caused by a listener leave a stale admission with no wake, and existing work only moves through the resume", async (t) => {
  const { runtime } = await world(t)
  const ids = ["A", "B"].map((name) => worker(runtime, name))
  const woken: string[] = []
  const wake = (runtime as unknown as { wake(m: { to: string }): void }).wake.bind(runtime)
  t.mock.method(runtime as unknown as { wake(m: { to: string }): void }, "wake", (m: { to: string }) => {
    woken.push(m.to)
    wake(m)
  })
  let done = false
  const stop = runtime.subscribe((event) => {
    if (event.type !== "message" || done) return
    done = true
    runtime.emergencyStop()
    runtime.setPaused("user", MASTER_ID, false)
    for (const id of ids) runtime.setPaused("user", id, false) // resumed again: a different stop generation
  })
  const results = runtime.broadcastOutcome(MASTER_ID, "raced", "normal")
  stop()
  assert.equal(results.length, 2)
  assert.deepEqual(woken, [], "the admission started before the stop does not wake anyone")
  assert.ok(results.every((r) => r.status === "queued"))
  // A new admission after the resume is current again and wakes its recipient.
  woken.length = 0
  runtime.sendMessageOutcome(ids[0]!, MASTER_ID, "now", "normal", null, null)
  assert.deepEqual(woken, [MASTER_ID])
})

test("a broadcast counts one send per recipient against the per turn allowance, whole or not at all", async (t) => {
  const { runtime } = await world(t, (s) => {
    s.runtime.max_messages_per_turn = 4
  })
  const workers = ["A", "B", "C"].map((name) => worker(runtime, name))
  const sent = () => (runtime as unknown as { sentThisTurn: Map<string, number> }).sentThisTurn.get(MASTER_ID) ?? 0
  // Supplement: the counter is read to show what was counted. 3 recipients fit in the allowance of 4.
  assert.equal(runtime.broadcastOutcome(MASTER_ID, "one", "normal").length, 3)
  assert.equal(sent(), 3)
  // 3 more would be 6 of 4: refused whole, nothing queued and the allowance is unchanged.
  const queued = runtime.queuePressure().queued
  assert.throws(
    () => runtime.broadcastOutcome(MASTER_ID, "two", "normal"),
    (e) => e instanceof RuntimeError && e.code === "limit" && /over the limit of 4/.test(e.message),
  )
  assert.equal(runtime.queuePressure().queued, queued)
  assert.equal(sent(), 3)
  // One more single send still fits, and the next is over.
  assert.equal(runtime.sendMessageOutcome(MASTER_ID, workers[0]!, "single", "normal", null, null).status, "queued")
  assert.throws(() => runtime.sendMessageOutcome(MASTER_ID, workers[1]!, "over", "normal", null, null), /this turn/)
  // A refusal after the attempt was counted keeps it counted.
  const next = (runtime as unknown as { sentThisTurn: Map<string, number> }).sentThisTurn
  next.set(MASTER_ID, 0)
  assert.equal(runtime.broadcastOutcome(MASTER_ID, "three", "normal").length, 3)
  assert.throws(() => runtime.broadcastOutcome(MASTER_ID, "x".repeat(20_001), "normal"), RuntimeError)
  assert.equal(sent(), 3, "a content refusal of a batch that did not fit the allowance is refused before it is counted")
})

test("the allowance is read from settings that were verified just now: stale settings send and count nothing", async (t) => {
  const { runtime } = await world(t)
  const a = worker(runtime, "A")
  const sentMap = (runtime as unknown as { sentThisTurn: Map<string, number> }).sentThisTurn
  t.mock.method(runtime as unknown as { policyFresh(): boolean }, "policyFresh", () => false)
  assert.throws(
    () => runtime.sendMessageOutcome(a, MASTER_ID, "stale", "normal", null, null),
    (e) => e instanceof RuntimeError && e.code === "busy",
  )
  assert.throws(
    () => runtime.broadcastOutcome(MASTER_ID, "stale", "normal"),
    (e) => e instanceof RuntimeError && e.code === "busy",
  )
  t.mock.restoreAll()
  assert.equal(sentMap.get(a) ?? 0, 0)
  assert.equal(sentMap.get(MASTER_ID) ?? 0, 0)
})

test("a drop for a loop is not a report: it is recorded apart so the turn finished forward does not loop again", async (t) => {
  const { runtime } = await world(t, (s) => {
    s.runtime.max_message_hops = 1
  })
  const a = worker(runtime, "A")
  const marks = runtime as unknown as { reportedThisTurn: Set<string>; loopSuppressedThisTurn: Set<string> }
  const first = runtime.sendMessageOutcome(a, MASTER_ID, "report", "normal", null, null)
  assert.ok(marks.reportedThisTurn.has(a), "a queued message to the master is a report")
  marks.reportedThisTurn.clear()
  const reply = runtime.sendMessageOutcome(MASTER_ID, a, "reply", "normal", first.id, null)
  const dropped = runtime.sendMessageOutcome(a, MASTER_ID, "again", "normal", reply.id, null)
  assert.equal(dropped.status, "dropped")
  assert.ok(!marks.reportedThisTurn.has(a), "a drop is not described or recorded as a report")
  assert.ok(marks.loopSuppressedThisTurn.has(a), "it is recorded apart, to suppress the second drop")
})

test("without an outcome the tool never says a message was queued", async () => {
  const fake = {
    sendMessage: () => "msg_unknown",
    broadcast: () => ["msg_a", "msg_b"],
  } as unknown as Parameters<typeof communicationTools>[0]
  const tools = communicationTools(fake)
  const send = tools.find((x) => x.name === "send_message")!
  const sent = await send.run({ to: "master", content: "hello" }, { agentId: "agt_a" } as never)
  assert.match(String(sent.content), /submitted/)
  assert.match(String(sent.content), /not known/)
  assert.ok(!/queued/i.test(String(sent.content)))
  const broadcast = masterTools(fake).find((x) => x.name === "broadcast")
  assert.ok(broadcast, "the master's broadcast tool exists")
  const fanOut = await broadcast.run({ content: "all" }, { agentId: "master" } as never)
  assert.match(String(fanOut.content), /not known/)
  assert.ok(!/queued|Sent to/i.test(String(fanOut.content)))
})
