/**
 * OC21-A26-C1 (pickup half): the exclusive claim is created by the pickup that proves the delivery, and by nothing else.
 *
 * One claim at most per task: {actor, generation, revision, dispatch, turn, at}. It is written in the SAME document that delivers the
 * dispatch row and records the turn (the initial pickup and the urgent extension alike), it is in memory only after that document is
 * proven and when the delivery is first announced, and it is evidence of a pickup, never a permission that outlives its turn. What
 * cannot be proven before the effect is HELD (the row stays queued, nothing is claimed, and the rest of the agent's legal work and
 * every other agent still run). Titles carry RED (fails on production without the claim) or CONTROL (passes today and must stay).
 *
 * Every case runs a real runtime through real pickups with an inert scripted worker held by an abortable gate that is released and
 * cleared at teardown, against an owned loopback destination that must receive nothing. Older shapes are seeded from a real saved
 * file by name, never by faking a delivery in a positive case. The claim's spelling is read in one place (claimOf).
 */
import assert from "node:assert/strict"
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import { MASTER_ID, NativeRuntime, RuntimeError, UnconfirmedWriteError } from "../../../src/runtime/runtime.js"
import { defaultSettings, validSettings } from "../../../src/runtime/settings.js"
import { FakeProvider } from "./fake-provider.js"
import { seedSteps } from "./task-report-fixture.js"
import { isMaster, ScriptedAdapter, type Reply } from "./scripted-provider.js"

/** A saved document or a view, read loosely. */
type Doc = Record<string, any>

const NOW = 1_800_000_000_000
const statePath = (dir: string) => join(dir, ".opencomms", "runtime", "state.json")
const bytes = (dir: string) => readFileSync(statePath(dir), "utf8")
const disk = (dir: string): Doc => JSON.parse(bytes(dir)) as Doc
const taskOf = (dir: string, id: string): Doc => (disk(dir).tasks as Doc[]).find((task) => task.id === id)!
const rowOf = (dir: string, id: string): Doc | undefined => (disk(dir).messages as Doc[]).find((m) => m.id === id)
const idOf = (dir: string, title: string) =>
  (disk(dir).tasks as Doc[]).find((task) => task.title === title)!.id as string
const dispatchOf = (dir: string, id: string) => taskOf(dir, id).assignment.dispatch as string
const claimOf = (task: Doc): Doc | undefined => task["claim"] as Doc | undefined
const claims = (dir: string): Doc[] =>
  (disk(dir).tasks as Doc[]).flatMap((task) => (task["claim"] ? [{ task: task["id"], ...task["claim"] }] : []))
const settle = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const waitFor = async (check: () => boolean, what: string, ms = 12_000) => {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() > until) throw new Error("Timed out waiting for " + what)
    await settle(10)
  }
}
const within = async <T>(promise: Promise<T>, ms: number): Promise<T | undefined> => {
  let guard: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        guard = setTimeout(() => resolve(undefined), ms)
      }),
    ])
  } finally {
    clearTimeout(guard)
  }
}
function gate(t: TestContext) {
  let release: () => void = () => undefined
  const opened = new Promise<void>((resolve) => (release = resolve))
  t.after(() => release())
  return { opened, release }
}
const abortable = (wait: Promise<void>, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    void wait.then(resolve)
    if (signal?.aborted) resolve()
    else signal?.addEventListener("abort", () => resolve(), { once: true })
  })

type Gates = Record<string, ReturnType<typeof gate>>
/** What was true at an announcement of a delivery: the saved file as it was, and what memory showed for each task's claim. */
interface Heard {
  id: string
  status: string
  file: string
  memory: Record<string, unknown>
}
interface Seams {
  stateLimit: number
}

async function world(t: TestContext, gates: Gates = {}) {
  const provider = await new FakeProvider().start()
  const root = mkdtempSync(join(tmpdir(), "oc-claim-pick-"))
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
  // The newest HOLD marker in what the worker was sent decides what holds it, and the gate is always released at teardown.
  const adapter = new ScriptedAdapter(async (request): Promise<Reply> => {
    if (isMaster(request)) return { text: "Noted." }
    const users = request.messages
      .filter((m) => m.role === "user")
      .map((m) => m.content)
      .join("\n")
    const hold = [...users.matchAll(/HOLD-[A-Z0-9]+/g)].at(-1)?.[0]
    if (hold && gates[hold]) await abortable(gates[hold].opened, request.signal)
    return { text: "Done." }
  })
  const heard: Heard[] = []
  const opened: NativeRuntime[] = []
  const make = () => {
    const runtime = new NativeRuntime({
      projectDir: dir,
      loadSettings: () => valid,
      saveSettings: (next) => next,
      credentials: new CredentialStore(new MemoryBackend(), {}),
      adapterFor: () => adapter,
    })
    runtime.subscribe((event) => {
      if (event.type !== "message_status") return
      let file = ""
      try {
        file = bytes(dir)
      } catch {
        file = ""
      }
      const memory: Record<string, unknown> = {}
      for (const task of runtime.snapshot()["tasks"] as Doc[]) memory[task["id"] as string] = task["claim"]
      heard.push({ id: String(event.data["id"]), status: String(event.data["status"]), file, memory })
    })
    opened.push(runtime)
    return runtime
  }
  const first = make()
  t.after(async () => {
    try {
      for (const runtime of [...opened].reverse())
        await within(
          runtime.close().catch(() => undefined),
          10_000,
        )
    } finally {
      await provider.stop()
      rmSync(root, { recursive: true, force: true })
    }
    assert.equal(provider.requests.length, 0, "the owned destination received a request")
  })
  const closeLast = () =>
    within(
      opened
        .at(-1)!
        .close()
        .catch(() => undefined),
      10_000,
    )
  return {
    runtime: first,
    adapter,
    dir,
    heard,
    async reopen() {
      await closeLast()
      return make()
    },
    async reseed(edit: (doc: Doc) => void) {
      await closeLast()
      const doc = JSON.parse(readFileSync(statePath(dir), "utf8")) as Doc
      edit(doc)
      writeFileSync(statePath(dir), JSON.stringify(doc) + "\n")
      return make()
    },
  }
}
const worker = (runtime: NativeRuntime, name: string) => runtime.deploy("user", { name, template: "general" }).id
const spec = (title: string, assign_to: string | null, description: string) => ({
  title,
  description,
  criteria: [] as string[],
  priority: "normal" as const,
  depends_on: [] as string[],
  assign_to,
})
const change = (runtime: NativeRuntime, task: string, patch: { status?: string; priority?: string }) =>
  (runtime.updateTask as unknown as (a: string, t: string, c: object) => unknown).call(runtime, "user", task, patch)
const idle = (runtime: NativeRuntime) => within(runtime.idle(10_000), 12_000)
const delivered = (dir: string, row: string) => rowOf(dir, row)?.status === "delivered"

// =========================================================================================================================
// The claim is written by the pickup, in the document that proves it
// =========================================================================================================================

test("RED: the initial pickup writes the claim in the SAME document as the delivery and the turn, and memory shows it when the delivery is first announced", async (t) => {
  const hold = gate(t)
  const w = await world(t, { "HOLD-1": hold })
  const a = worker(w.runtime, "A")
  w.runtime.createTask("user", spec("subject", a, "HOLD-1 the work"))
  w.runtime.flush()
  const id = idOf(w.dir, "subject")
  const row = dispatchOf(w.dir, id)
  w.runtime.start()
  await waitFor(() => delivered(w.dir, row), "the delivery")
  const claim = claimOf(taskOf(w.dir, id))
  assert.ok(claim, "the claim exists as soon as the delivery does")
  assert.deepEqual(Object.keys(claim).sort(), ["actor", "at", "dispatch", "generation", "revision", "turn"])
  assert.equal(claim["actor"], a)
  assert.equal(claim["generation"], 1)
  assert.equal(claim["revision"], 1)
  assert.equal(claim["dispatch"], row)
  assert.equal(claim["at"], rowOf(w.dir, row)!.delivered_at, "stamped with the delivery's own time")
  assert.match(String(claim["turn"]), /^trn_[0-9a-f]{20}$/)
  const turn = (disk(w.dir).turns as Doc[]).find((open) => open.agent_id === a)!
  assert.equal(claim["turn"], turn.id, "the turn that this very pickup opened")
  assert.deepEqual(turn.triggers, [row])
  assert.equal(claims(w.dir).length, 1, "and it is the only claim")
  // One document: at the first announcement of this delivery the file already held the delivery, the open turn and the claim.
  const first = w.heard.find((entry) => entry.id === row && entry.status === "delivered")
  assert.ok(first, "the delivery was announced")
  const saved = JSON.parse(first.file) as Doc
  assert.equal((saved.messages as Doc[]).find((m) => m.id === row)!.status, "delivered")
  assert.equal((saved.turns as Doc[]).find((open) => open.agent_id === a)!.id, claim["turn"])
  assert.deepEqual(claimOf((saved.tasks as Doc[]).find((task) => task.id === id)!), claim)
  assert.deepEqual(first.memory[id], claim, "and memory showed the same claim at that announcement")
})

test("CONTROL: a pickup that cannot be written claims nothing, announces nothing, sends nothing, and leaves the row queued in the file and in memory", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  w.runtime.createTask("user", spec("subject", a, "the work"))
  w.runtime.flush()
  const id = idOf(w.dir, "subject")
  const row = dispatchOf(w.dir, id)
  ;(w.runtime as unknown as Seams).stateLimit = bytes(w.dir).length + 10
  const before = bytes(w.dir)
  w.runtime.start()
  await waitFor(() => w.runtime.agent(a)!.status === "blocked", "the refused pickup")
  assert.equal(bytes(w.dir), before, "nothing was written")
  assert.equal(rowOf(w.dir, row)!.status, "queued")
  assert.equal(claimOf(taskOf(w.dir, id)), undefined)
  assert.equal(
    (w.runtime.snapshot()["tasks"] as Doc[]).find((task) => task["id"] === id)!["claim"],
    undefined,
    "memory shows no claim",
  )
  assert.equal(w.heard.filter((entry) => entry.id === row).length, 0, "nothing was announced")
  assert.equal(w.adapter.requests.length, 0, "and nothing was sent")
})

test("RED: a correlated message from the master to the owner is not a claim: only the tagged dispatch is, and only once", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  w.runtime.setPaused("user", a, true)
  w.runtime.createTask("user", spec("subject", a, "the work"))
  const id = idOf(w.dir, "subject")
  const row = dispatchOf(w.dir, id)
  const note = w.runtime.sendMessage(MASTER_ID, a, "please look at that task again", "normal", null, id)
  w.runtime.flush()
  w.runtime.setPaused("user", a, false)
  w.runtime.start()
  await waitFor(() => delivered(w.dir, row) && rowOf(w.dir, note)?.status === "delivered", "one pickup of both")
  assert.equal(claims(w.dir).length, 1, "one claim for the task")
  assert.equal(claimOf(taskOf(w.dir, id))!["dispatch"], row, "its row is the dispatch and not the correlated message")
})

// =========================================================================================================================
// What cannot be proven before the effect is held, and nothing else is stopped
// =========================================================================================================================

const SEEDED: Array<[string, (doc: Doc, task: Doc, row: Doc) => void]> = [
  [
    "its task has no assignment record (a tag with no record is contradictory)",
    (_doc, task) => void delete task.assignment,
  ],
  ["its tag names another generation than the record", (_doc, _task, row) => void (row.dispatch.generation = 2)],
  [
    "the record names another owner than the recipient",
    (_doc, task) => void (task.assignment.owner = "agt_someone_else"),
  ],
  ["the record names another dispatch id", (_doc, task) => void (task.assignment.dispatch = "msg_" + "e".repeat(20))],
  ["the row names another task than its tag", (_doc, _task, row) => void (row.task_id = "task_" + "9".repeat(20))],
  [
    "the seal of its assignment is stale (a legacy writer touched the task after the assignment)",
    (_doc, task) => void (task.updated_at += 1),
  ],
]
for (const [what, edit] of SEEDED) {
  test(`RED: a dispatch row is HELD when ${what}: it stays queued and unclaimed, while the same agent's chat and another agent's task still run`, async (t) => {
    const w = await world(t)
    const a = worker(w.runtime, "A")
    const b = worker(w.runtime, "B")
    w.runtime.setPaused("user", a, true)
    w.runtime.setPaused("user", b, true)
    w.runtime.createTask("user", spec("held", a, "the held work"))
    w.runtime.createTask("user", spec("fine", b, "legal work"))
    const held = idOf(w.dir, "held")
    const fine = idOf(w.dir, "fine")
    const heldRow = dispatchOf(w.dir, held)
    const fineRow = dispatchOf(w.dir, fine)
    const chat = w.runtime.sendMessage(MASTER_ID, a, "an ordinary message for the same agent", "normal", null, null)
    w.runtime.flush()
    const runtime = await w.reseed((doc) => {
      const task = (doc.tasks as Doc[]).find((candidate) => candidate.id === held)!
      edit(
        doc,
        task,
        (doc.messages as Doc[]).find((m) => m.id === heldRow)!,
      )
    })
    runtime.setPaused("user", a, false)
    runtime.setPaused("user", b, false)
    runtime.start()
    await waitFor(() => delivered(w.dir, fineRow), "the other agent's legal work")
    await waitFor(() => rowOf(w.dir, chat)?.status === "delivered", "the same agent's ordinary message")
    await settle(200)
    assert.equal(rowOf(w.dir, heldRow)!.status, "queued", "the contradictory row was not delivered")
    assert.equal(claimOf(taskOf(w.dir, held)), undefined, "and nothing was claimed for it")
    assert.ok(claimOf(taskOf(w.dir, fine)), "the other agent's task is claimed")
    assert.equal(claims(w.dir).length, 1, "and it is the only claim")
  })
}

test("RED: a dispatch row that another agent's undecided interruption names is held and unclaimed", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  const b = worker(w.runtime, "B")
  w.runtime.setPaused("user", a, true)
  w.runtime.createTask("user", spec("named", a, "the work"))
  const id = idOf(w.dir, "named")
  const row = dispatchOf(w.dir, id)
  const chat = w.runtime.sendMessage(MASTER_ID, a, "an ordinary message for the same agent", "normal", null, null)
  w.runtime.flush()
  const runtime = await w.reseed((doc) => {
    doc.interruptions = [
      {
        id: "int_" + "a".repeat(20),
        agent_id: b,
        turn_id: "trn_" + "a".repeat(20),
        triggers: [row],
        at: NOW,
        cause: "restart",
        effect: { provider: "not_sent", steps: 0, tools_resolved: 0, tools_not_started: 0, tools_unknown: 0 },
        decision: null,
      },
    ]
  })
  runtime.setPaused("user", a, false)
  runtime.start()
  await waitFor(() => rowOf(w.dir, chat)?.status === "delivered", "the ordinary message")
  await settle(200)
  assert.equal(rowOf(w.dir, row)!.status, "queued", "the row another turn names is not delivered again")
  assert.equal(claimOf(taskOf(w.dir, id)), undefined)
})

/** What a bounded wait costs the process: the CPU it used, in milliseconds, and how many timer ticks it saw (a spin starves both). */
async function quiet(ms: number) {
  const before = process.cpuUsage()
  let ticks = 0
  const timer = setInterval(() => ticks++, 20)
  try {
    await settle(ms)
  } finally {
    clearInterval(timer)
  }
  const used = process.cpuUsage(before)
  return { cpu: (used.user + used.system) / 1000, ticks }
}

test("RED: a queue that holds only a held dispatch is quiet: no turn, no spin, the timers run, and later eligible input is still taken", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  w.runtime.setPaused("user", a, true)
  w.runtime.createTask("user", spec("held", a, "the held work"))
  const id = idOf(w.dir, "held")
  const row = dispatchOf(w.dir, id)
  w.runtime.flush()
  const runtime = await w.reseed((doc) => {
    delete (doc.tasks as Doc[]).find((task) => task.id === id)!.assignment
  })
  runtime.setPaused("user", a, false)
  runtime.start()
  const spent = await quiet(500)
  assert.ok(spent.ticks >= 10, `the timers kept running (${spent.ticks} ticks in 500 ms)`)
  assert.ok(spent.cpu < 300, `nothing spun (${spent.cpu} ms of CPU in 500 ms)`)
  assert.equal(rowOf(w.dir, row)!.status, "queued", "the held row waits")
  assert.equal(w.adapter.requests.filter((request) => !isMaster(request)).length, 0, "and no turn was started")
  const later = runtime.sendMessage(MASTER_ID, a, "a later eligible input", "normal", null, null)
  await waitFor(() => rowOf(w.dir, later)?.status === "delivered", "the later input")
  assert.equal(rowOf(w.dir, row)!.status, "queued", "and the held row is still held")
  assert.equal(claims(w.dir).length, 0)
})

test("RED: past the bound of kept claims a further dispatch is held and quiet, and unrelated input still runs", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  const b = worker(w.runtime, "B")
  w.runtime.setPaused("user", a, true)
  w.runtime.setPaused("user", b, true)
  w.runtime.createTask("user", spec("template", a, "template work"))
  w.runtime.createTask("user", spec("late", b, "work past the bound"))
  const template = idOf(w.dir, "template")
  const late = idOf(w.dir, "late")
  const lateRow = dispatchOf(w.dir, late)
  const chat = w.runtime.sendMessage(MASTER_ID, b, "an ordinary message", "normal", null, null)
  w.runtime.flush()
  const runtime = await w.reseed((doc) => {
    const task = (doc.tasks as Doc[]).find((candidate) => candidate.id === template)!
    const row = (doc.messages as Doc[]).find((m) => m.id === task.assignment.dispatch)!
    row.status = "delivered"
    row.created_at = NOW - 10
    row.delivered_at = NOW
    const claim = { actor: a, generation: 1, revision: 1, dispatch: row.id, turn: "trn_" + "d".repeat(20), at: NOW }
    task.claim = claim
    for (let n = 1; n < 1000; n++) {
      const copy = JSON.parse(JSON.stringify(task)) as Doc
      const rowCopy = JSON.parse(JSON.stringify(row)) as Doc
      copy.id = "task_" + n.toString(16).padStart(20, "0")
      rowCopy.id = "msg_" + n.toString(16).padStart(20, "0")
      rowCopy.task_id = copy.id
      rowCopy.dispatch = { task: copy.id, generation: 1 }
      copy.assignment.dispatch = rowCopy.id
      copy.claim = { ...claim, dispatch: rowCopy.id }
      ;(doc.tasks as Doc[]).push(copy)
      ;(doc.messages as Doc[]).push(rowCopy)
    }
    doc.schema_version = 6
    doc.requires = ["task_claim"]
    doc.task_ops = []
  })
  runtime.setPaused("user", b, false)
  runtime.start()
  await waitFor(() => rowOf(w.dir, chat)?.status === "delivered", "the unrelated input")
  // Delivery starts the worker's turn. Let it and the master's follow-up finish
  // before measuring what the held row costs while it is the only work left.
  await runtime.idle(10_000)
  const calls = w.adapter.requests.length
  assert.equal(w.adapter.requests.filter((request) => !isMaster(request)).length, 1, "only the chat ran on the worker")
  const spent = await quiet(300)
  assert.equal(w.adapter.requests.length, calls, "the held dispatch caused no provider call")
  assert.ok(spent.ticks >= 5 && spent.cpu < 250, `quiet (${spent.ticks} ticks, ${spent.cpu} ms of CPU)`)
  const saved = disk(w.dir)
  assert.deepEqual(
    (saved.messages as Doc[]).filter((row) => row.status === "queued").map((row) => row.id),
    [lateRow],
    "only the dispatch past the bound is held",
  )
  assert.equal(claimOf(taskOf(w.dir, late)), undefined, "and unclaimed")
  assert.equal(claims(w.dir).length, 1000, "no claim was added")
})

test("RED: a queued dispatch that lost its native tag but is still the very row of its assignment is held, while a message that only correlates the task stays plain work", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  w.runtime.setPaused("user", a, true)
  w.runtime.createTask("user", spec("untagged", a, "the work"))
  const id = idOf(w.dir, "untagged")
  const row = dispatchOf(w.dir, id)
  const note = w.runtime.sendMessage(MASTER_ID, a, "please look at that task", "normal", null, id)
  w.runtime.flush()
  const runtime = await w.reseed((doc) => {
    delete (doc.messages as Doc[]).find((m) => m.id === row)!.dispatch
  })
  runtime.setPaused("user", a, false)
  runtime.start()
  await waitFor(() => rowOf(w.dir, note)?.status === "delivered", "the correlating message")
  await settle(200)
  assert.equal(rowOf(w.dir, row)!.status, "queued", "the authoritative row without its tag is held")
  assert.equal(claims(w.dir).length, 0)
})

test("RED: a tagged dispatch addressed to the master is held: there is no master claim and the master's other input still runs", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  w.runtime.setPaused("user", a, true)
  w.runtime.createTask("user", spec("masters", a, "the work"))
  const id = idOf(w.dir, "masters")
  const row = dispatchOf(w.dir, id)
  w.runtime.flush()
  const runtime = await w.reseed((doc) => {
    const task = (doc.tasks as Doc[]).find((candidate) => candidate.id === id)!
    task.assignee = MASTER_ID
    task.assignment.owner = MASTER_ID
    ;(doc.messages as Doc[]).find((m) => m.id === row)!.to = MASTER_ID
  })
  const hello = runtime.chat("hello master").id
  runtime.start()
  await waitFor(() => rowOf(w.dir, hello)?.status === "delivered", "the master's own input")
  await settle(200)
  assert.equal(rowOf(w.dir, row)!.status, "queued", "the dispatch to the master was not taken")
  assert.equal(claims(w.dir).length, 0, "and the master claimed nothing")
})

/** `missing`: the prerequisite is not retained at all (the handover rule reads that as ready), otherwise it is retained and open. */
async function unmet(t: TestContext, missing: boolean) {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  const b = worker(w.runtime, "B")
  w.runtime.setPaused("user", a, true)
  w.runtime.setPaused("user", b, true)
  w.runtime.createTask("user", spec("first", a, "the prerequisite"))
  const first = idOf(w.dir, "first")
  const firstRow = dispatchOf(w.dir, first)
  w.runtime.createTask("user", {
    title: "second",
    description: "waits",
    criteria: [],
    priority: "normal",
    depends_on: [first],
    assign_to: b,
  })
  const second = idOf(w.dir, "second")
  const chat = w.runtime.sendMessage(MASTER_ID, b, "an ordinary message", "normal", null, null)
  w.runtime.flush()
  const early = "msg_" + "b".repeat(20)
  const runtime = await w.reseed((doc) => {
    const task = (doc.tasks as Doc[]).find((candidate) => candidate.id === second)!
    const source = (doc.messages as Doc[]).find((m) => m.id === firstRow)!
    ;(doc.messages as Doc[]).push({
      ...source,
      id: early,
      to: b,
      task_id: second,
      dispatch: { task: second, generation: task.assignment.generation },
    })
    task.status = "active"
    task.assignment.dispatch = early
    if (missing) task.depends_on = ["task_" + "9".repeat(20)]
  })
  runtime.setPaused("user", a, false)
  runtime.setPaused("user", b, false)
  runtime.start()
  await waitFor(() => delivered(w.dir, firstRow), "the prerequisite's own dispatch")
  await waitFor(() => rowOf(w.dir, chat)?.status === "delivered", "the ordinary message")
  await settle(200)
  assert.equal(rowOf(w.dir, early)!.status, "queued", "the early dispatch is held")
  assert.equal(claimOf(taskOf(w.dir, second)), undefined)
  assert.ok(claimOf(taskOf(w.dir, first)), "while the prerequisite itself is claimed")
}

test("RED: a dispatch whose prerequisites are not complete is held even when its task says active", async (t) => {
  await unmet(t, false)
})

test("RED: a dispatch whose prerequisite is not retained at all is held, never read as ready", async (t) => {
  await unmet(t, true)
})

test("RED: a report made before the pickup leaves the assignment seal stale, so the dispatch is held, unclaimed and never delivered by guess", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  w.runtime.setPaused("user", a, true)
  w.runtime.createTask("user", spec("touched", a, "the work"))
  const id = idOf(w.dir, "touched")
  const row = dispatchOf(w.dir, id)
  const chat = w.runtime.sendMessage(MASTER_ID, a, "an ordinary message for the same agent", "normal", null, null)
  // Historical setup: the early progress report is seeded on the saved file, not written by the live runtime.
  w.runtime.flush()
  const runtime = await w.reseed((doc) =>
    seedSteps(doc, [
      { kind: "report", agent: a, task: id, status: "in_progress", summary: "an early report", evidence: "" },
    ]),
  )
  runtime.setPaused("user", a, false)
  runtime.start()
  await waitFor(() => rowOf(w.dir, chat)?.status === "delivered", "the ordinary message")
  await settle(200)
  assert.equal(rowOf(w.dir, row)!.status, "queued", "the stale dispatch was not delivered")
  assert.equal(claimOf(taskOf(w.dir, id)), undefined, "and nothing was claimed")
  assert.equal(claims(w.dir).length, 0)
})

/** The saved replacement happens and its confirmation is lost: the readback decides what happened (as in the acknowledgement). */
function loseClaimWrite(t: TestContext) {
  const original = fs.renameSync
  let fired = false
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (!String(to).endsWith("state.json") || fired || !/"claim":\{/.test(readFileSync(String(from), "utf8")))
      return original(from, to)
    fired = true
    original(from, to)
    throw new Error("the pickup confirmation was lost")
  })
  syncBuiltinESMExports()
  t.after(() => {
    try {
      t.mock.restoreAll()
    } finally {
      syncBuiltinESMExports()
    }
  })
  return () => fired
}

test("RED: a pickup whose confirmation was lost but whose exact bytes are on disk is a proven late commit: claimed, announced once, and the turn goes on", async (t) => {
  const hold = gate(t)
  const w = await world(t, { "HOLD-5": hold })
  const a = worker(w.runtime, "A")
  w.runtime.createTask("user", spec("subject", a, "HOLD-5 the work"))
  const id = idOf(w.dir, "subject")
  const row = dispatchOf(w.dir, id)
  w.runtime.flush()
  const fired = loseClaimWrite(t)
  w.runtime.start()
  await waitFor(() => fired(), "the lost confirmation", 3_000)
  await waitFor(() => w.adapter.requests.some((request) => !isMaster(request)), "the turn going on")
  const claim = claimOf(taskOf(w.dir, id))
  assert.ok(claim, "the bytes on disk carry the claim")
  assert.deepEqual(
    (w.runtime.snapshot()["tasks"] as Doc[]).find((task) => task["id"] === id)!["claim"],
    claim,
    "and so does memory",
  )
  assert.equal(
    w.heard.filter((entry) => entry.id === row && entry.status === "delivered").length,
    1,
    "the delivery was announced once",
  )
  assert.equal(claims(w.dir).length, 1)
})

test("RED: a pickup whose outcome is unknown claims nothing in memory, announces nothing, sends nothing, freezes the owner, and a restart finds one claim that nothing resumes", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  w.runtime.createTask("user", spec("subject", a, "the work"))
  const id = idOf(w.dir, "subject")
  const row = dispatchOf(w.dir, id)
  w.runtime.flush()
  const fired = loseClaimWrite(t)
  ;(w.runtime as unknown as { confirmWrite: () => string }).confirmWrite = () => "unknown"
  w.runtime.start()
  await waitFor(() => fired(), "the replacement whose readback proves nothing", 3_000)
  await waitFor(() => w.runtime.agent(a)!.status === "blocked", "the owner failing closed")
  assert.equal(
    (w.runtime.snapshot()["tasks"] as Doc[]).find((task) => task["id"] === id)!["claim"],
    undefined,
    "memory shows no claim it cannot prove",
  )
  assert.equal(w.heard.filter((entry) => entry.id === row).length, 0, "nothing was announced")
  assert.equal(w.adapter.requests.filter((request) => !isMaster(request)).length, 0, "and nothing was sent")
  const frozen = (() => {
    try {
      w.runtime.chat("a write after an unknown outcome")
      return null
    } catch (error) {
      return error
    }
  })()
  assert.ok(
    frozen instanceof RuntimeError || frozen instanceof UnconfirmedWriteError,
    "the frozen owner writes nothing more",
  )
  const written = claims(w.dir)
  assert.equal(written.length, 1, "the file holds the one claim that the replacement wrote")
  const again = await w.reopen()
  again.start()
  await settle(300)
  assert.equal(claims(w.dir).length, 1, "a restart finds exactly one claim")
  assert.deepEqual(claims(w.dir)[0], written[0], "the same one")
  assert.equal(w.adapter.requests.filter((request) => !isMaster(request)).length, 0, "and nothing resumed")
})

test("CONTROL: a task cancelled before its pickup is never claimed and the file stays below schema 6", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  w.runtime.setPaused("user", a, true)
  w.runtime.createTask("user", spec("gone", a, "the work"))
  const id = idOf(w.dir, "gone")
  change(w.runtime, id, { status: "cancelled" })
  w.runtime.flush()
  w.runtime.setPaused("user", a, false)
  w.runtime.start()
  await idle(w.runtime)
  w.runtime.flush()
  assert.equal(claims(w.dir).length, 0)
  assert.equal(disk(w.dir).schema_version, 5, "a control is schema 5 and nothing claimed moves it")
  assert.equal(w.adapter.requests.filter((request) => !isMaster(request)).length, 0, "and no worker was called")
})

// =========================================================================================================================
// A claim is evidence of a pickup: it survives, and it never becomes current again by itself
// =========================================================================================================================

test("RED: after a restart the claim is unchanged historical proof, its turn is an interruption nobody resumes, and nothing is sent again", async (t) => {
  const hold = gate(t)
  const w = await world(t, { "HOLD-2": hold })
  const a = worker(w.runtime, "A")
  w.runtime.createTask("user", spec("subject", a, "HOLD-2 the work"))
  const id = idOf(w.dir, "subject")
  const row = dispatchOf(w.dir, id)
  w.runtime.flush()
  w.runtime.start()
  await waitFor(() => delivered(w.dir, row), "the delivery")
  const claim = claimOf(taskOf(w.dir, id))
  assert.ok(claim, "SETUP-RED: a claim exists before the restart")
  const sent = w.adapter.requests.length
  const again = await w.reopen()
  again.start()
  await settle(300)
  assert.deepEqual(claimOf(taskOf(w.dir, id)), claim, "the claim is exactly what it was")
  assert.equal(rowOf(w.dir, row)!.status, "delivered", "the row is still the delivered one")
  assert.ok(
    ((disk(w.dir).interruptions ?? []) as Doc[]).some((record) => record.turn_id === claim["turn"]),
    "the claiming turn is on record as interrupted",
  )
  assert.equal(
    ((disk(w.dir).turns ?? []) as Doc[]).some((open) => open.id === claim["turn"]),
    false,
    "and it is not an open turn",
  )
  assert.equal(w.adapter.requests.length, sent, "nothing resumed and nothing was sent again")
  assert.equal(disk(w.dir).schema_version, 6)
})

test("RED: a later turn of the same agent neither changes the claim nor makes it current: it keeps its own turn", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  w.runtime.createTask("user", spec("subject", a, "the work"))
  const id = idOf(w.dir, "subject")
  const row = dispatchOf(w.dir, id)
  w.runtime.flush()
  w.runtime.start()
  await waitFor(() => delivered(w.dir, row), "the first pickup")
  await idle(w.runtime)
  w.runtime.flush()
  const claim = claimOf(taskOf(w.dir, id))
  assert.ok(claim, "SETUP-RED: the first pickup claimed the task")
  const later = w.runtime.sendMessage(MASTER_ID, a, "another look at the task", "normal", null, id)
  await waitFor(() => rowOf(w.dir, later)?.status === "delivered", "the second pickup")
  await idle(w.runtime)
  w.runtime.flush()
  assert.deepEqual(claimOf(taskOf(w.dir, id)), claim, "the claim is unchanged")
  assert.equal(claims(w.dir).length, 1)
  const second = JSON.parse(w.heard.find((entry) => entry.id === later && entry.status === "delivered")!.file) as Doc
  const turn = (second.turns as Doc[]).find((open) => open.agent_id === a)!
  assert.notEqual(turn.id, claim["turn"], "the second turn is another turn than the claiming one")
  assert.ok(!turn.triggers.includes(row), "and it does not name the claimed dispatch row")
})

test("RED: control of a claimed task keeps the claim as history, writes schema 6 with both features, and the stop path keeps it too", async (t) => {
  const hold = gate(t)
  const w = await world(t, { "HOLD-3": hold })
  const a = worker(w.runtime, "A")
  w.runtime.createTask("user", spec("subject", a, "HOLD-3 the work"))
  const id = idOf(w.dir, "subject")
  const row = dispatchOf(w.dir, id)
  w.runtime.flush()
  w.runtime.start()
  await waitFor(() => delivered(w.dir, row), "the delivery")
  const claim = claimOf(taskOf(w.dir, id))
  assert.ok(claim, "SETUP-RED: the task is claimed")
  change(w.runtime, id, { status: "cancelled" })
  w.runtime.flush()
  const doc = disk(w.dir)
  assert.deepEqual(claimOf(taskOf(w.dir, id)), claim, "the claim is kept as history")
  assert.equal(taskOf(w.dir, id).control.kind, "cancelled", "and the control worked")
  assert.equal(doc.schema_version, 6)
  assert.deepEqual(doc.requires, ["task_control", "task_claim"], "both features are required")
  const stop = w.runtime.emergencyStop()
  assert.equal(stop.durable, true)
  assert.deepEqual(claimOf(taskOf(w.dir, id)), claim, "the stop write keeps the claim")
  assert.deepEqual(disk(w.dir).requires, ["task_control", "task_claim"])
})

test("RED: the dispatch row of a claim is never evicted by history pressure, even when it is acknowledged and the oldest", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  w.runtime.createTask("user", spec("subject", a, "the work"))
  const id = idOf(w.dir, "subject")
  const row = dispatchOf(w.dir, id)
  w.runtime.flush()
  w.runtime.start()
  await waitFor(() => delivered(w.dir, row), "the delivery")
  await idle(w.runtime)
  w.runtime.acknowledge(a, row)
  w.runtime.flush()
  assert.ok(claimOf(taskOf(w.dir, id)), "SETUP-RED: the task is claimed")
  const base = rowOf(w.dir, row)!
  const runtime = await w.reseed((doc) => {
    const messages = doc.messages as Doc[]
    // 2,000 acknowledged history rows, all newer than the claimed one, so any write that adds a row must evict the oldest.
    for (let n = 0; n < 2000; n++) {
      const { dispatch: _tag, interruption_id: _link, ...rest } = base
      messages.push({
        ...rest,
        id: "msg_" + n.toString(16).padStart(20, "0"),
        task_id: null,
        to: MASTER_ID,
        content: "history",
        created_at: base.created_at + 1 + n,
      })
    }
  })
  runtime.chat("a message that needs room")
  runtime.flush()
  const rows = disk(w.dir).messages as Doc[]
  assert.ok(rows.length <= 2000, `the queue is within its cap (${rows.length})`)
  assert.ok(rowOf(w.dir, row), "the claimed dispatch row is still there")
  assert.ok(claimOf(taskOf(w.dir, id)), "and so is the claim")
})
