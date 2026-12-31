/**
 * OC21-A41-S2B1-VD: a note (or an objective) that was admitted within its bound keeps fitting its bound when a value becomes
 * protected later.
 *
 * The ordinary projection writes [REDACTED] (10 characters) for a protected value of at least 8, so a field admitted at its bound can
 * grow past it, the shared codec check refuses the save, and then not even an emergency stop could be made durable. For fields that
 * have a codec bound, the projection now uses the ordinary style when it fits and otherwise the existing collision safe 3 character
 * block, for the exact spans of known values only. Nothing is clipped, nothing unprotected is touched, a truly impossible save is
 * still a typed refusal with the prior bytes intact, and a stop still takes effect in memory and says honestly if it is not durable.
 *
 * Isolated disposable projects, an inert scripted adapter that throws if a model is ever called, and an owned loopback destination
 * that must receive nothing. Every setup is finite.
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { communicationTools } from "../../../src/runtime/agent-tools.js"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import { RedactionConflict, Redactor } from "../../../src/runtime/redaction.js"
import { MASTER_ID, NativeRuntime, RuntimeError } from "../../../src/runtime/runtime.js"
import { defaultSettings, validSettings } from "../../../src/runtime/settings.js"
import { FakeProvider } from "./fake-provider.js"
import { ScriptedAdapter } from "./scripted-provider.js"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Doc = Record<string, any>

const SECRET = "rotatev1" // 8 characters, the shortest value that is protected
const BLOCK = "███"

interface World {
  runtime: NativeRuntime
  dir: string
  credentials: CredentialStore
  events: unknown[]
  mark: { at: number }
  reopen(): Promise<NativeRuntime>
  /** Opens a NEW disposable project that starts from exactly these saved bytes (the prior owner may be unable to close). */
  openCopy(saved: string): NativeRuntime
}

async function world(t: TestContext): Promise<World> {
  const provider = await new FakeProvider().start()
  const root = mkdtempSync(join(tmpdir(), "oc-tp-"))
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
  const credentials = new CredentialStore(new MemoryBackend(), {})
  const events: unknown[] = []
  const mark = { at: 0 }
  const setCredential = credentials.set.bind(credentials)
  credentials.set = async (...args: Parameters<CredentialStore["set"]>) => {
    const result = await setCredential(...args)
    mark.at = events.length // everything announced from here on is held to the protection
    return result
  }
  const opened: NativeRuntime[] = []
  const make = () => {
    const runtime = new NativeRuntime({
      projectDir: dir,
      loadSettings: () => valid,
      saveSettings: (next) => next,
      credentials,
      adapterFor: () => adapter,
    })
    runtime.subscribe((event) => events.push(event))
    opened.push(runtime)
    return runtime
  }
  const first = make()
  t.after(async () => {
    try {
      for (const runtime of [...opened].reverse()) await runtime.close().catch(() => undefined)
    } finally {
      await provider.stop()
      rmSync(root, { recursive: true, force: true })
    }
    assert.equal(provider.requests.length, 0, "the owned destination received a request")
  })
  return {
    runtime: first,
    dir,
    credentials,
    events,
    mark,
    openCopy(saved) {
      const copy = join(root, `copy-${opened.length}`)
      mkdirSync(join(copy, ".opencomms", "runtime"), { recursive: true })
      writeFileSync(statePath(copy), saved)
      const runtime = new NativeRuntime({
        projectDir: copy,
        loadSettings: () => valid,
        saveSettings: (next) => next,
        credentials,
        adapterFor: () => adapter,
      })
      runtime.subscribe((event) => events.push(event))
      opened.push(runtime)
      return runtime
    },
    async reopen() {
      await opened.at(-1)!.close()
      return make()
    },
  }
}

const statePath = (dir: string) => join(dir, ".opencomms", "runtime", "state.json")
const bytes = (dir: string) => readFileSync(statePath(dir), "utf8")
const disk = (dir: string): Doc => JSON.parse(bytes(dir)) as Doc
const worker = (runtime: NativeRuntime, name: string, objective?: string) =>
  runtime.deploy("user", { name, template: "general", ...(objective ? { objective } : {}) }).id
const spec = (over: Partial<{ title: string; assign_to: string | null }> = {}) => ({
  title: "a task",
  description: "do it",
  criteria: ["it is done"],
  priority: "normal" as const,
  depends_on: [] as string[],
  assign_to: null as string | null,
  ...over,
})
type Assign = (actor: string, task: string, agent: string, note: string, options?: { operation_id?: string }) => unknown
const assign = (runtime: NativeRuntime, task: string, agent: string, note = "", operation?: string) =>
  (runtime.assignTask as unknown as Assign).call(
    runtime,
    "user",
    task,
    agent,
    note,
    operation ? { operation_id: operation } : undefined,
  )
const taskId = (dir: string, title: string) =>
  (disk(dir).tasks as Doc[]).find((task) => task.title === title)!.id as string
const noteOf = (dir: string, task: string) =>
  (disk(dir).tasks as Doc[]).find((t) => t.id === task)!.assignment.note as string
const within = (redactor: Redactor, value: string, max: number) =>
  (redactor as unknown as { textWithin(value: string, max: number): string }).textWithin(value, max)
/** What an agent reads of a task, through the real tool, as the whole view. */
async function viewNote(runtime: NativeRuntime, agent: string, task: string): Promise<string> {
  const tool = communicationTools(runtime).find((candidate) => candidate.name === "get_task")!
  const chunks: string[] = []
  let cursor: string | null = null
  for (let read = 0; read < 12; read++) {
    const result = await tool.run(cursor ? { task_id: task, cursor } : { task_id: task }, { agentId: agent } as never)
    assert.notEqual(result.is_error, true, String(result.content).slice(0, 160))
    const page = JSON.parse(String(result.content)) as { cursor: string | null; chunk: string }
    chunks.push(page.chunk)
    if (page.cursor === null) return (JSON.parse(chunks.join("")) as { assignment: { note: string } }).assignment.note
    cursor = page.cursor
  }
  throw new Error("the read did not finish")
}
const rotate = (w: { credentials: CredentialStore }) => w.credentials.set("ROTATED", SECRET)
const clean = (w: { runtime: NativeRuntime; dir: string; events: unknown[] }, what: string) => {
  assert.equal(bytes(w.dir).includes(SECRET), false, `${what}: the value is not on disk`)
  assert.equal(JSON.stringify(w.runtime.snapshot()).includes(SECRET), false, `${what}: nor in the snapshot`)
  // Only what was announced AFTER the value became protected can be held to it (an event before that carried ordinary text).
  assert.equal(
    JSON.stringify(w.events.slice((w as { mark?: { at: number } }).mark?.at ?? 0)).includes(SECRET),
    false,
    `${what}: nor in an event`,
  )
}
const priv = (runtime: NativeRuntime) => runtime as unknown as { reserveAttempt(spec: Record<string, unknown>): string }
const attempt = () => ({
  agent_id: MASTER_ID,
  turn_id: null,
  purpose: "step",
  retry: 0,
  provider: "fake",
  model: "scripted-model",
  destination: "d".repeat(32),
  price: { input_per_mtok: 1, output_per_mtok: 5 },
  exposure: { input_tokens: 300, output_tokens: 150, cost: 0.00105 },
})

/** A project with an assigned task whose note is exactly 4,000 characters of a value that is NOT protected yet. */
async function noted(t: TestContext) {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  w.runtime.createTask("user", spec({ title: "noted" }))
  const id = taskId(w.dir, "noted")
  const note = SECRET.repeat(500)
  assert.equal(note.length, 4_000)
  assign(w.runtime, id, a, note, "op-noted")
  w.runtime.flush()
  assert.equal(noteOf(w.dir, id), note, "the note was saved as admitted")
  return { w, a, id }
}

// -------------------------------------------------------------------------------------------------------------------------
// The projection entry itself
// -------------------------------------------------------------------------------------------------------------------------

test("textWithin: the ordinary style when it fits, the exact spans in the block only past the bound, never anything else", () => {
  const redactor = new Redactor(() => [SECRET, "abcdefgh", "efghijkl"])
  assert.equal(
    within(redactor, `a ${SECRET} b`, 4_000),
    "a [REDACTED] b",
    "the ordinary style is kept whenever it fits",
  )
  assert.equal(within(redactor, SECRET.repeat(500), 4_000), BLOCK.repeat(500), "past the bound: 3 characters per span")
  assert.equal(
    within(redactor, "no known value here", 4),
    "no known value here",
    "no known value: unchanged, never clipped",
  )
  assert.equal(within(redactor, "x".repeat(5_000), 4_000).length, 5_000, "text with no value is never shortened")
  assert.equal(
    within(redactor, "x".repeat(5_000) + SECRET, 4_000),
    "x".repeat(5_000) + BLOCK,
    "only the span changes, nothing is cut",
  )
  assert.equal(
    within(redactor, "[REDACTED]" + SECRET.repeat(500), 4_000),
    "[REDACTED]" + BLOCK.repeat(500),
    "a literal placeholder in unprotected text stays",
  )
  assert.equal(within(redactor, "abcdefghijkl".repeat(100), 999), BLOCK.repeat(100), "overlapping values are one span")
  assert.equal(within(redactor, "abcdefghabcdefgh", 10), BLOCK + BLOCK, "adjacent values are two spans")
  assert.equal(
    within(redactor, `\u0001${SECRET}\n\t\u{1F600}${SECRET}`, 8),
    `\u0001${BLOCK}\n\t\u{1F600}${BLOCK}`,
    "controls and astral text are untouched and no pair is split",
  )
  assert.equal(within(redactor, "", 0), "")
})

test("textWithin: when no block character is free the existing typed conflict is raised, never an unsafe mask", () => {
  const candidates = ["█", ...Array.from({ length: 64 }, (_, i) => String.fromCharCode(0xe000 + i))]
  const known = [SECRET, ...candidates.map((c, i) => `value-${String(i).padStart(2, "0")}-${c}-tail`)]
  const redactor = new Redactor(() => known)
  assert.throws(() => within(redactor, SECRET.repeat(500), 4_000), RedactionConflict)
})

// -------------------------------------------------------------------------------------------------------------------------
// The runtime: ordinary writes, stop first, A30, restart
// -------------------------------------------------------------------------------------------------------------------------

test("a note admitted at its bound that a value later makes longer is saved in the block form: the ordinary write succeeds, the structure is kept, the value is nowhere, and a restart reads the same", async (t) => {
  const { w, a, id } = await noted(t)
  await rotate(w) // from now on the ordinary projection of this note would be 5,000 characters
  w.runtime.chat("an ordinary write after the rotation") // must succeed
  w.runtime.flush()
  const doc = disk(w.dir)
  const task = (doc.tasks as Doc[]).find((candidate) => candidate.id === id)!
  assert.equal(
    task.assignment.note,
    BLOCK.repeat(500),
    "the saved note is the exact spans in the block, 1,500 characters",
  )
  assert.equal(doc.schema_version, 3, "the floor is kept")
  assert.ok(
    task.assignment.dispatch && (doc.messages as Doc[]).some((m) => m.id === task.assignment.dispatch),
    "the dispatch is kept",
  )
  assert.equal((doc.assign_receipts as unknown[]).length, 1, "the receipt is kept")
  clean(w, "after the save")
  const immediate = await viewNote(w.runtime, a, id)
  assert.equal(immediate, BLOCK.repeat(500), "an immediate read shows the same projection as the file")
  const again = await w.reopen()
  assert.equal(await viewNote(again, a, id), immediate, "and so does a read after a restart")
  clean({ ...w, runtime: again }, "after a restart")
})

test("when the ordinary style fits it is kept, and an ordinary write is not changed by the new entry", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  w.runtime.createTask("user", spec({ title: "small" }))
  const id = taskId(w.dir, "small")
  assign(w.runtime, id, a, `keep ${SECRET} and ${SECRET} only`)
  w.runtime.flush()
  await w.credentials.set("ROTATED", SECRET)
  w.runtime.chat("write")
  w.runtime.flush()
  assert.equal(noteOf(w.dir, id), "keep [REDACTED] and [REDACTED] only")
})

test("STOP FIRST: with no earlier ordinary save the stop is durable, the agents are paused on disk, the note is compact, and a restart keeps the stop", async (t) => {
  const { w, a, id } = await noted(t)
  await w.credentials.set("ROTATED", SECRET)
  const stop = w.runtime.emergencyStop()
  assert.ok(stop.paused.length > 0)
  assert.equal(stop.durable, true, "the stop was made durable although the note needed the compact form")
  const doc = disk(w.dir)
  assert.ok(doc.runtime_stop, "the stop record is on disk")
  assert.equal(noteOf(w.dir, id), BLOCK.repeat(500))
  assert.ok((doc.agents as Doc[]).filter((agent) => agent.id !== MASTER_ID).every((agent) => agent.status === "paused"))
  clean(w, "after the stop")
  const again = await w.reopen()
  assert.throws(
    () => assign(again, id, a, ""),
    (error) => error instanceof RuntimeError && error.code === "busy",
    "the stop holds after a restart",
  )
  assert.equal(
    (again.snapshot()["agents"] as Array<{ id: string; status: string }>).find((agent) => agent.id === a)!.status,
    "paused",
  )
})

test("A30 cross proof: a real held reservation, a rotation and a stop: the stop is durable, the reservation is unresolved on disk, agents are paused, nothing is woken, and a restart makes it unknown once", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  w.runtime.createTask("user", spec({ title: "held" }))
  const id = taskId(w.dir, "held")
  priv(w.runtime).reserveAttempt(attempt())
  assign(w.runtime, id, a, SECRET.repeat(500), "op-held")
  w.runtime.flush()
  assert.equal(disk(w.dir).ledger_expected, true)
  await w.credentials.set("ROTATED", SECRET)
  const stop = w.runtime.emergencyStop()
  assert.equal(stop.durable, true)
  const doc = disk(w.dir)
  assert.equal(doc.ledger.records[0].state, "reserved", "the reservation is still unresolved on disk")
  assert.ok(doc.runtime_stop)
  assert.ok((doc.agents as Doc[]).filter((agent) => agent.id !== MASTER_ID).every((agent) => agent.status === "paused"))
  assert.equal(noteOf(w.dir, id), BLOCK.repeat(500))
  assert.equal(
    (doc.messages as Doc[]).filter((m) => m.status !== "queued" && m.to === a && m.task_id === id).length,
    0,
    "nothing was delivered to a paused agent",
  )
  const again = await w.reopen() // a clean close: nothing is left unsaved
  assert.ok(again)
  again.flush() // the restart's own classification of the attempt is written by the new owner
  const restarted = disk(w.dir)
  assert.equal(restarted.ledger.records[0].state, "unknown", "after a restart the attempt is unknown")
  assert.equal(restarted.ledger.records[0].unknown_cause, "restart")
  assert.ok(restarted.runtime_stop, "and the stop is still on disk")
  clean({ ...w, runtime: again }, "after the A30 restart")
})

test("a genuinely impossible save is still a typed refusal with the prior bytes, and a stop still applies in memory and says it is not durable", async (t) => {
  const { w, id } = await noted(t)
  const candidates = ["█", ...Array.from({ length: 64 }, (_, i) => String.fromCharCode(0xe000 + i))]
  for (const [i, c] of candidates.entries())
    await w.credentials.set(`BLOCKER_${i}`, `blocker-${String(i).padStart(2, "0")}-${c}-tail`)
  await w.credentials.set("ROTATED", SECRET)
  const before = bytes(w.dir)
  assert.throws(
    () => w.runtime.chat("an ordinary write"),
    (error) =>
      error instanceof RuntimeError &&
      /nothing was written|unchanged/i.test(error.message) &&
      !error.message.includes(SECRET),
  )
  assert.equal(bytes(w.dir), before, "the prior bytes are intact")
  const stop = w.runtime.emergencyStop()
  assert.ok(stop.paused.length > 0, "the stop still applies in memory")
  assert.equal(stop.durable, false, "and honestly says it is not durable")
  assert.equal(bytes(w.dir), before)
  assert.equal(noteOf(w.dir, id), SECRET.repeat(500), "nothing about the note was changed on disk")
})

test("admission is unchanged: an extra character is refused, and a note whose ordinary projection is already over the bound is refused at the door", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  w.runtime.createTask("user", spec({ title: "door" }))
  const id = taskId(w.dir, "door")
  w.runtime.flush()
  const before = bytes(w.dir)
  assert.throws(
    () => assign(w.runtime, id, a, SECRET.repeat(500) + "x"),
    (error) => error instanceof RuntimeError && error.code === "limit",
  )
  await w.credentials.set("ROTATED", SECRET) // now already protected
  assert.throws(
    () => assign(w.runtime, id, a, SECRET.repeat(500)),
    (error) => error instanceof RuntimeError && error.code === "limit" && /shorten/i.test(error.message),
    "4,000 raw characters that would project to 5,000 are still refused at admission",
  )
  assert.equal(bytes(w.dir), before, "nothing changed")
})

test("a deployment objective near 4,000 characters that a value later makes longer is restored as the previous objective, projected, with its guard working after a restart", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A", SECRET.repeat(500))
  const b = worker(w.runtime, "B")
  w.runtime.createTask("user", spec({ title: "carrier", assign_to: a }))
  const id = taskId(w.dir, "carrier")
  w.runtime.flush()
  await w.credentials.set("ROTATED", SECRET)
  w.runtime.chat("write after the rotation")
  w.runtime.flush()
  const saved = (disk(w.dir).agents as Doc[]).find((agent) => agent.id === a)!
  assert.equal(
    saved.objective_from.prior,
    BLOCK.repeat(500),
    "the previous objective is kept in the block form, at its bound",
  )
  const again = await w.reopen()
  assign(again, id, b)
  again.flush()
  const after = (disk(w.dir).agents as Doc[]).find((agent) => agent.id === a)!
  assert.equal(after.objective, BLOCK.repeat(500), "restored exactly as it was saved")
  assert.equal(after.objective_from, undefined, "the guard matched, so the provenance ended with it")
  clean({ ...w, runtime: again }, "after the restore")
})

test("retire before reopen: rotating and then transferring away at once restores the same objective and guard as transferring after a restart", async (t) => {
  const restored = async (restart: boolean) => {
    const w = await world(t)
    const a = worker(w.runtime, "A", SECRET.repeat(500))
    const b = worker(w.runtime, "B")
    w.runtime.createTask("user", spec({ title: "order", assign_to: a }))
    const id = taskId(w.dir, "order")
    w.runtime.flush()
    await w.credentials.set("ROTATED", SECRET)
    let runtime = w.runtime
    if (restart) runtime = await w.reopen()
    assign(runtime, id, b) // with no restart this is the direct case: no save has happened since the rotation
    runtime.flush()
    const saved = (disk(w.dir).agents as Doc[]).find((agent) => agent.id === a)!
    const live = (runtime.snapshot()["agents"] as Array<{ id: string; objective: string }>).find(
      (agent) => agent.id === a,
    )!
    clean({ ...w, runtime }, restart ? "after a restart first" : "directly")
    return { objective: saved.objective as string, provenance: saved.objective_from, live: live.objective }
  }
  const direct = await restored(false)
  const afterRestart = await restored(true)
  assert.equal(direct.objective, BLOCK.repeat(500), "restored in the compact form")
  assert.equal(direct.provenance, undefined, "and its guard matched")
  assert.deepEqual(direct, afterRestart, "the order of actions makes no difference, on disk or in the live view")
})

test("one client sees one note: the live snapshot, the file and a reopened snapshot agree on the compact note, and the view never carries a value", async (t) => {
  const { w, id } = await noted(t)
  await w.credentials.set("ROTATED", SECRET)
  w.runtime.chat("write after the rotation")
  w.runtime.flush()
  const live = ((w.runtime.snapshot()["tasks"] as Doc[]).find((task) => task.id === id)!.assignment as Doc)
    .note as string
  assert.equal(live, BLOCK.repeat(500), "not 5,000 units here")
  const again = await w.reopen()
  const reopened = ((again.snapshot()["tasks"] as Doc[]).find((task) => task.id === id)!.assignment as Doc)
    .note as string
  assert.equal(reopened, live, "and the same after a reopen")
  assert.equal(noteOf(w.dir, id), live, "and on disk")
  clean({ ...w, runtime: again }, "after the reopen")
})

test("when the compact form is impossible the view is the ordinary projection, never empty and never a value", async (t) => {
  const { w, a, id } = await noted(t)
  const candidates = ["█", ...Array.from({ length: 64 }, (_, i) => String.fromCharCode(0xe000 + i))]
  for (const [i, c] of candidates.entries())
    await w.credentials.set(`BLOCKER_${i}`, `blocker-${String(i).padStart(2, "0")}-${c}-tail`)
  await w.credentials.set("ROTATED", SECRET)
  const note = await viewNote(w.runtime, a, id)
  assert.equal(note.includes(SECRET), false, "no known value")
  assert.equal(note, "[REDACTED]".repeat(500), "the ordinary projection, shown whole")
})

// ------------------------------------------------ VD-C2: the writes that never mark the owner clean

/** Supplement: the private seams of the attempt ledger tests (a real reservation, the size limit, the unsaved flag). */
const seams = (runtime: NativeRuntime) =>
  runtime as unknown as {
    reserveAttempt(spec: Record<string, unknown>): string
    stateLimit: number
    dirty: boolean
    addNotification(level: string, title: string, detail: string): void
  }
const liveNote = (runtime: NativeRuntime, id: string) =>
  ((runtime.snapshot()["tasks"] as Doc[]).find((task) => task.id === id)!.assignment as Doc).note as string

test("VD-C2 (1): a real reservation as the next write after a rotation, with no flush or read first: the live snapshot, get_task and the file show ONE compact note", async (t) => {
  const { w, a, id } = await noted(t)
  await w.credentials.set("ROTATED", SECRET)
  seams(w.runtime).reserveAttempt(attempt()) // the next write: the ledger write, which never marks the owner clean
  assert.equal(noteOf(w.dir, id), BLOCK.repeat(500), "the file holds the compact note")
  assert.equal(
    liveNote(w.runtime, id),
    BLOCK.repeat(500),
    "the live snapshot shows the same note, not 5,000 characters",
  )
  assert.equal(await viewNote(w.runtime, a, id), BLOCK.repeat(500), "and so does get_task")
  clean(w, "after the reservation")
})

test("VD-C2 (2): an open attempt, a rotation at capacity with newer unsaved notices, then a stop FIRST: the stop is durable, the note is compact on disk, live and in a reopened copy, the owner stays dirty and nothing new is acknowledged", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  w.runtime.createTask("user", spec({ title: "capacity" }))
  const id = taskId(w.dir, "capacity")
  seams(w.runtime).reserveAttempt(attempt())
  assign(w.runtime, id, a, SECRET.repeat(500), "op-capacity")
  w.runtime.flush()
  seams(w.runtime).stateLimit = bytes(w.dir).length + 30_000
  const saved = (disk(w.dir).notifications as unknown[]).length
  for (let n = 0; n < 150; n++) seams(w.runtime).addNotification("info", `n${n}`, "x".repeat(900))
  w.runtime.persist()
  assert.throws(() => w.runtime.flush(), /too little room|over the|nearly full/i, "ordinary data is past the ceiling")
  await w.credentials.set("ROTATED", SECRET)
  const stop = w.runtime.emergencyStop() // STOP FIRST: a partial, necessary write on top of the last saved state
  assert.equal(stop.durable, true)
  const doc = disk(w.dir)
  assert.ok(doc.runtime_stop, "the stop is on disk")
  assert.equal(noteOf(w.dir, id), BLOCK.repeat(500), "the note is compact on disk")
  assert.equal(bytes(w.dir).includes(SECRET), false, "and the value is not on disk")
  assert.equal(doc.notifications.length, saved, "no newer data was written")
  assert.equal(seams(w.runtime).dirty, true, "the newer unsaved data is not acknowledged as saved")
  assert.equal(liveNote(w.runtime, id), BLOCK.repeat(500), "the live snapshot shows the compact note")
  assert.equal(await viewNote(w.runtime, a, id), BLOCK.repeat(500), "and so does get_task")
  const copy = w.openCopy(bytes(w.dir))
  assert.equal(liveNote(copy, id), BLOCK.repeat(500), "an isolated reopened copy agrees")
  assert.equal(await viewNote(copy, a, id), BLOCK.repeat(500))
  assert.ok(
    (copy.snapshot()["notifications"] as unknown[]).length <= saved + 5,
    "the unsaved notices are not in the copy",
  )
  clean(w, "after the partial stop")
})
