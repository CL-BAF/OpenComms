/**
 * OC21-A26-C0: the contract of the exclusive claim, written as tests BEFORE any production exists for it.
 *
 * A claim says that one owner took one task, at one assignment generation and one instruction revision, through one delivered dispatch
 * row, in one turn. It is created only by the pickup that proves the delivery and opens that turn, in the same document, and by
 * nothing else: not a report, not an acknowledgement, not an assignment, not a message that happens to name the task, not history.
 * A report that has no current claim fails closed and changes nothing, and a report of completion is evidence SUBMITTED, never an
 * independent approval, so it releases no dependent.
 *
 * Titles carry the tag of the run reported with the file. RED fails on the current production because the claim does not exist yet,
 * CONTROL passes today and must keep passing. The ONE place the claim's spelling is pinned is claimOf below: a task field `claim` with
 * the actor, generation, revision, dispatch row and turn, under schema 6 whose `requires` lists task_claim.
 *
 * Everything runs through real native delivery: a real runtime, a real pickup, the real report_task tool inside a real turn and inert
 * scripted workers held by abortable gates that are released and cleared at teardown. Delivery is never faked in a positive case. The
 * destination is an owned loopback endpoint that must receive nothing.
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import { MASTER_ID, NativeRuntime, RuntimeError } from "../../../src/runtime/runtime.js"
import { defaultSettings, validSettings } from "../../../src/runtime/settings.js"
import { FakeProvider } from "./fake-provider.js"
import { isMaster, lastUser, ScriptedAdapter, type Reply, type Script } from "./scripted-provider.js"

/** A saved document or a view, read loosely. */
type Doc = Record<string, any>

const statePath = (dir: string) => join(dir, ".opencomms", "runtime", "state.json")
const bytes = (dir: string) => readFileSync(statePath(dir), "utf8")
const disk = (dir: string): Doc => JSON.parse(bytes(dir)) as Doc
const taskOf = (dir: string, id: string): Doc => (disk(dir).tasks as Doc[]).find((task) => task.id === id)!
const rowOf = (dir: string, id: string): Doc | undefined => (disk(dir).messages as Doc[]).find((m) => m.id === id)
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
const attempt = <T>(call: () => T): { value: T | undefined; error: unknown } => {
  try {
    return { value: call(), error: null }
  } catch (error) {
    return { value: undefined, error }
  }
}

/** The one place the claim is spelled. */
const claimOf = (task: Doc): Doc | undefined => task["claim"] as Doc | undefined
/** A row of a saved document read as text, so a file heard at an announcement can be inspected. */
const rowIn = (file: string, id: string): Doc | undefined =>
  ((JSON.parse(file) as Doc).messages as Doc[]).find((m) => m.id === id)
const claims = (dir: string): Doc[] =>
  (disk(dir).tasks as Doc[]).flatMap((task) => (task["claim"] ? [{ task: task["id"], ...task["claim"] }] : []))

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
const lastIsTool = (request: { messages: Array<{ role: string }> }) => request.messages.at(-1)?.role === "tool"

/** What a worker submits when it reports completion, so a test can find exactly this text and nothing else in the saved task. */
const SUBMITTED_SUMMARY = "submitted summary of the work"
const SUBMITTED_EVIDENCE = "submitted evidence of the work"

type Gates = Record<string, ReturnType<typeof gate>>
interface Seen {
  type: string
  /** The row a status event is about, and the status it announced (empty for any other event). */
  id: string
  status: string
  file: string
}

/**
 * The workers' behavior, chosen by markers in the text they were really sent. HOLD-x waits at the gate x. REPORT-DONE and
 * REPORT-PROGRESS in a task's description make the worker report that task through the real tool, once. NOW-REPORT <task> in a later
 * message makes it report that task in that turn.
 */
function behavior(gates: Gates, results: string[]): Script {
  const acted = new Set<string>()
  return async (request): Promise<Reply> => {
    if (isMaster(request)) return { text: "Noted." }
    if (lastIsTool(request)) {
      results.push(String(request.messages.at(-1)?.content))
      return { text: "Done." }
    }
    const users = request.messages
      .filter((m) => m.role === "user")
      .map((m) => m.content)
      .join("\n")
    // The NEWEST marker in what the worker was sent decides what holds it. The first marker in the whole history would keep matching
    // an earlier, already released step, so an extension into the same turn could not be told from a second turn.
    const hold = [...users.matchAll(/HOLD-[A-Z0-9]+/g)].at(-1)?.[0]
    if (hold && gates[hold]) await abortable(gates[hold].opened, request.signal)
    const now = /NOW-REPORT (task_[0-9a-f]+)/.exec(lastUser(request))
    if (now && !acted.has("now:" + now[1])) {
      acted.add("now:" + now[1])
      return {
        calls: [
          {
            name: "report_task",
            args: { task_id: now[1]!, status: "completed", summary: "finished", evidence: "evidence text" },
          },
        ],
      }
    }
    for (const [mark, status] of [
      ["REPORT-DONE", "completed"],
      ["REPORT-PROGRESS", "in_progress"],
    ] as const) {
      const at = users.indexOf(mark)
      if (at < 0) continue
      const id = [...users.slice(0, at).matchAll(/task_[0-9a-f]+/g)].at(-1)?.[0]
      if (!id || acted.has(mark + id)) continue
      acted.add(mark + id)
      return {
        calls: [
          {
            name: "report_task",
            args:
              status === "completed"
                ? { task_id: id, status, summary: SUBMITTED_SUMMARY, evidence: SUBMITTED_EVIDENCE }
                : { task_id: id, status, summary: "a report", evidence: "" },
          },
        ],
      }
    }
    return { text: "Nothing more." }
  }
}

async function world(t: TestContext, gates: Gates = {}) {
  const provider = await new FakeProvider().start()
  const root = mkdtempSync(join(tmpdir(), "oc-claim-"))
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
  const results: string[] = []
  const adapter = new ScriptedAdapter(behavior(gates, results))
  const seen: Seen[] = []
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
      let file = ""
      try {
        file = bytes(dir)
      } catch {
        file = ""
      }
      seen.push({
        type: event.type,
        id: String(event.data["id"] ?? ""),
        status: String(event.data["status"] ?? ""),
        file,
      })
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
    seen,
    results,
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
const spec = (
  title: string,
  assign_to: string | null,
  description: string,
  extra: Partial<{ depends_on: string[]; priority: "normal" | "urgent" }> = {},
) => ({
  title,
  description,
  criteria: [] as string[],
  priority: extra.priority ?? ("normal" as const),
  depends_on: extra.depends_on ?? ([] as string[]),
  assign_to,
})
const idOf = (dir: string, title: string) =>
  (disk(dir).tasks as Doc[]).find((task) => task.title === title)!.id as string
const dispatchOf = (dir: string, id: string) => taskOf(dir, id).assignment.dispatch as string
const workRows = (dir: string, to: string) =>
  (disk(dir).messages as Doc[]).filter((m) => m.to === to && m.task_id !== null)

// =========================================================================================================================
// What creates a claim: the pickup, and only the pickup
// =========================================================================================================================

test("RED: a real pickup writes the claim in the SAME document as the delivery and the turn, with the task's generation, revision, row, actor and turn", async (t) => {
  const hold = gate(t)
  const w = await world(t, { "HOLD-1": hold })
  const a = worker(w.runtime, "A")
  w.runtime.createTask("user", spec("subject", a, "HOLD-1 the first work"))
  w.runtime.flush()
  const id = idOf(w.dir, "subject")
  const row = dispatchOf(w.dir, id)
  w.runtime.start()
  await waitFor(() => rowOf(w.dir, row)?.status === "delivered", "the delivery")
  const claim = claimOf(taskOf(w.dir, id))
  assert.ok(claim, "the claim exists as soon as the delivery does")
  assert.equal(claim["actor"], a)
  assert.equal(claim["generation"], taskOf(w.dir, id).assignment.generation)
  assert.equal(claim["revision"], taskOf(w.dir, id).revision ?? 1)
  assert.equal(claim["dispatch"], row)
  const turn = (disk(w.dir).turns as Doc[]).find((open) => open.agent_id === a)!
  assert.equal(claim["turn"], turn.id, "bound to the turn that this very pickup opened")
  assert.equal(disk(w.dir).schema_version, 6, "the first claim raises the version")
  assert.ok((disk(w.dir).requires as string[]).includes("task_claim"), "and names the feature a reader must know")
  // The FIRST status event of this exact row is its delivery, and the file heard then already holds everything at once. (A status
  // event of any other row, such as the notice of a deployment to the master, says nothing about this one.)
  const first = w.seen.find((entry) => entry.type === "message_status" && entry.id === row)
  assert.ok(first, "the delivery was announced")
  assert.equal(first.status, "delivered", "the first status event of the row is its delivery")
  const saved = JSON.parse(first.file) as Doc
  const savedRow = (saved.messages as Doc[]).find((m) => m.id === row)!
  assert.equal(savedRow.status, "delivered", "the dispatched row is delivered in that very file")
  assert.equal(savedRow.to, claim["actor"], "to the claiming actor")
  assert.equal(savedRow.delivered_at, claim["at"], "at exactly the time the claim carries")
  const savedTask = (saved.tasks as Doc[]).find((task) => task.id === id)!
  assert.deepEqual(claimOf(savedTask), claim, "with the exact claim on the task")
  const savedTurn = (saved.turns as Doc[]).find((open) => open.agent_id === a)!
  assert.equal(savedTurn.id, claim["turn"], "and the matching open turn")
  assert.deepEqual(savedTurn.triggers, [row], "which names this row as its trigger")
})

test("RED: a mixed pickup gives each task its OWN claim (its row, generation and revision) in one turn, and a plain message none", async (t) => {
  const hold = gate(t)
  const w = await world(t, { "HOLD-2": hold })
  const a = worker(w.runtime, "A")
  w.runtime.setPaused("user", a, true)
  w.runtime.createTask("user", spec("first", a, "HOLD-2 first"))
  w.runtime.createTask("user", spec("second", a, "second work"))
  w.runtime.sendMessage(MASTER_ID, a, "an ordinary message in the same turn", "normal", null, null)
  w.runtime.flush()
  const rows = { first: dispatchOf(w.dir, idOf(w.dir, "first")), second: dispatchOf(w.dir, idOf(w.dir, "second")) }
  w.runtime.setPaused("user", a, false)
  w.runtime.start()
  await waitFor(
    () => rowOf(w.dir, rows.first)?.status === "delivered" && rowOf(w.dir, rows.second)?.status === "delivered",
    "one pickup",
  )
  const found = claims(w.dir)
  assert.equal(found.length, 2, "one claim per task, none for the plain message")
  const byTask = new Map(found.map((claim) => [claim.task as string, claim]))
  assert.equal(byTask.get(idOf(w.dir, "first"))!["dispatch"], rows.first)
  assert.equal(byTask.get(idOf(w.dir, "second"))!["dispatch"], rows.second)
  assert.equal(
    byTask.get(idOf(w.dir, "first"))!["turn"],
    byTask.get(idOf(w.dir, "second"))!["turn"],
    "one turn carries both",
  )
})

test("RED: an urgent task taken into the open turn by an extension gets its claim in the document of that extension", async (t) => {
  const first = gate(t)
  const second = gate(t)
  const w = await world(t, { "HOLD-3": first, "HOLD-4": second })
  const a = worker(w.runtime, "A")
  w.runtime.createTask("user", spec("early", a, "HOLD-3 REPORT-PROGRESS early work"))
  w.runtime.flush()
  const early = dispatchOf(w.dir, idOf(w.dir, "early"))
  w.runtime.start()
  await waitFor(() => w.adapter.requests.some((request) => !isMaster(request)), "the held first step")
  // SETUP, read before anything is urgent: the FIRST actual turn, with only the early row as its trigger.
  const firstTurn = (disk(w.dir).turns as Doc[]).find((open) => open.agent_id === a)!
  assert.ok(firstTurn, "SETUP: a turn is open")
  assert.deepEqual(firstTurn.triggers, [early], "SETUP: it was opened by the early row alone")
  w.runtime.createTask("user", spec("urgent", a, "HOLD-4 urgent work", { priority: "urgent" }))
  w.runtime.flush()
  const row = dispatchOf(w.dir, idOf(w.dir, "urgent"))
  assert.equal(rowOf(w.dir, row)!.status, "queued", "SETUP: the urgent row waits while the first step is held")
  first.release()
  await waitFor(() => rowOf(w.dir, row)?.status === "delivered", "the extension")
  // PROOF OF AN EXTENSION, before any claim assertion: the file heard when the urgent row was delivered still has the SAME turn,
  // and that turn now has BOTH rows as triggers. A second turn would have a new id and only the urgent trigger.
  const heard = w.seen.find((entry) => entry.type === "message_status" && entry.id === row)
  assert.ok(heard, "the urgent delivery was announced")
  assert.equal(heard.status, "delivered", "the first status event of the urgent row is its delivery")
  assert.equal(rowIn(heard.file, row)?.status, "delivered", "and the file of that very event shows it delivered")
  const turnThen = (JSON.parse(heard.file).turns as Doc[]).find((open) => open.agent_id === a)!
  assert.equal(turnThen.id, firstTurn.id, "the extension kept the first turn's id (it is not a second turn)")
  assert.deepEqual([...turnThen.triggers].sort(), [early, row].sort(), "and carries both triggers")
  const claim = claimOf(taskOf(w.dir, idOf(w.dir, "urgent")))
  assert.ok(claim, "the extension's task is claimed")
  assert.equal(claim["dispatch"], row)
  assert.equal(claim["turn"], firstTurn.id, "in the same open turn")
  const taskThen = ((JSON.parse(heard.file) as Doc).tasks as Doc[]).find((task) => task.id === idOf(w.dir, "urgent"))!
  assert.ok(claimOf(taskThen), "and the claim was already in the file heard at the urgent delivery")
})

test("CONTROL: work that was assigned but never picked up has no claim, and a project that never picks up work stays below schema 6", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  w.runtime.setPaused("user", a, true)
  w.runtime.createTask("user", spec("waiting", a, "work nobody took"))
  w.runtime.createTask("user", spec("mine", MASTER_ID, "the master's own"))
  w.runtime.flush()
  assert.equal(claims(w.dir).length, 0, "no assignment, and no master ownership, is a claim")
  assert.ok((disk(w.dir).schema_version as number) < 6)
})

test("CONTROL: a message that names the task but is not its dispatch makes no claim, whoever receives it", async (t) => {
  const hold = gate(t)
  const w = await world(t, { "HOLD-5": hold })
  const a = worker(w.runtime, "A")
  const b = worker(w.runtime, "B")
  w.runtime.createTask("user", spec("subject", b, "HOLD-5 unrelated holder"))
  w.runtime.flush()
  const id = idOf(w.dir, "subject")
  w.runtime.setPaused("user", b, true)
  w.runtime.start()
  w.runtime.sendMessage(MASTER_ID, a, "please look at that task", "normal", null, id)
  await waitFor(() => w.adapter.requests.some((request) => !isMaster(request)), "the correlated message to be taken")
  await settle(200)
  assert.equal(claims(w.dir).length, 0, "a correlated message, an assignment or a recipient id alone is never a claim")
})

// =========================================================================================================================
// A report with no current claim fails closed
// =========================================================================================================================

type World = Awaited<ReturnType<typeof world>>
/** A prerequisite X owned by A (or by the master) and a dependent D owned by B that waits for it. Both workers are paused, so nothing was taken. */
async function pair(t: TestContext, owner: "A" | "master") {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  const b = worker(w.runtime, "B")
  w.runtime.setPaused("user", a, true)
  w.runtime.setPaused("user", b, true)
  w.runtime.createTask("user", spec("x", owner === "A" ? a : MASTER_ID, "the prerequisite"))
  w.runtime.createTask("user", spec("d", b, "the dependent", { depends_on: [idOf(w.dir, "x")] }))
  w.runtime.flush()
  return { w, a, b, x: idOf(w.dir, "x"), d: idOf(w.dir, "d") }
}
interface Setup {
  runtime: NativeRuntime
  w: World
  owner: string
  b: string
  x: string
  d: string
}
const priorityOf = (runtime: NativeRuntime, task: string, priority: string) =>
  (runtime.updateTask as unknown as (actor: string, task: string, change: { priority: string }) => unknown).call(
    runtime,
    "user",
    task,
    { priority },
  )
/** The states a report meets when there is no current claim. The seeded ones name the older shape they stand for. */
const NO_CLAIM: Array<[string, (t: TestContext) => Promise<Setup>]> = [
  [
    "a queued dispatch row that was never taken",
    async (t) => {
      const p = await pair(t, "A")
      return { runtime: p.w.runtime, w: p.w, owner: p.a, b: p.b, x: p.x, d: p.d }
    },
  ],
  [
    "a replaced assignment (same owner, new generation and revision) whose new row is not taken yet",
    async (t) => {
      const p = await pair(t, "A")
      priorityOf(p.w.runtime, p.x, "high")
      p.w.runtime.flush()
      assert.equal(taskOf(p.w.dir, p.x).assignment.generation, 2, "SETUP: the assignment was replaced")
      assert.equal(taskOf(p.w.dir, p.x).revision, 2, "SETUP: and its instructions have a new revision")
      return { runtime: p.w.runtime, w: p.w, owner: p.a, b: p.b, x: p.x, d: p.d }
    },
  ],
  [
    "the master's own dispatch free task (no turn binds it, and there is no master exemption)",
    async (t) => {
      const p = await pair(t, "master")
      return { runtime: p.w.runtime, w: p.w, owner: MASTER_ID, b: p.b, x: p.x, d: p.d }
    },
  ],
  [
    "a legacy task with no assignment record (seeded: an older version saved an owner without a record)",
    async (t) => {
      const p = await pair(t, "A")
      const runtime = await p.w.reseed((doc) => {
        const task = (doc.tasks as Doc[]).find((candidate) => candidate.id === p.x)!
        delete task.assignment
      })
      return { runtime, w: p.w, owner: p.a, b: p.b, x: p.x, d: p.d }
    },
  ],
  [
    "a record whose dispatch row is missing (seeded: the row was lost or trimmed)",
    async (t) => {
      const p = await pair(t, "A")
      const row = dispatchOf(p.w.dir, p.x)
      const runtime = await p.w.reseed((doc) => {
        doc.messages = (doc.messages as Doc[]).filter((m) => m.id !== row)
      })
      return { runtime, w: p.w, owner: p.a, b: p.b, x: p.x, d: p.d }
    },
  ],
  [
    "a dropped dispatch row on a task that is still active with no control (seeded: a contradictory legacy shape, the row was dropped and nothing cancelled the task)",
    async (t) => {
      const p = await pair(t, "A")
      const row = dispatchOf(p.w.dir, p.x)
      const runtime = await p.w.reseed((doc) => {
        const dropped = (doc.messages as Doc[]).find((m) => m.id === row)!
        dropped.status = "dropped"
        dropped.drop_reason = "dropped by an older version"
      })
      assert.equal(rowOf(p.w.dir, row)!.status, "dropped", "SETUP: the dispatch row is dropped")
      const task = taskOf(p.w.dir, p.x)
      assert.equal(task.status, "active", "SETUP: and the task is still active")
      assert.equal(task.control, undefined, "SETUP: with no control recorded")
      return { runtime, w: p.w, owner: p.a, b: p.b, x: p.x, d: p.d }
    },
  ],
]
for (const [what, make] of NO_CLAIM) {
  test(`RED: a completion report on ${what} fails closed: nothing changes, no claim is made and the dependent is not released`, async (t) => {
    const s = await make(t)
    s.runtime.flush()
    const before = bytes(s.w.dir)
    const outcome = attempt(() => s.runtime.reportTask(s.owner, s.x, "completed", "done", "evidence text"))
    assert.ok(outcome.error instanceof RuntimeError, `a typed refusal, not ${String(outcome.error)}`)
    s.runtime.flush()
    assert.equal(bytes(s.w.dir), before, "nothing was written")
    assert.notEqual(taskOf(s.w.dir, s.x).status, "completed")
    assert.equal(taskOf(s.w.dir, s.d).status, "blocked", "the dependent stays blocked")
    assert.equal(workRows(s.w.dir, s.b).length, 0, "and its owner was sent nothing")
    assert.equal(claims(s.w.dir).length, 0, "and the report made no claim")
  })
}

test("CONTROL: an agent that does not own the task cannot report on it", async (t) => {
  const p = await pair(t, "A")
  const before = bytes(p.w.dir)
  const outcome = attempt(() => p.w.runtime.reportTask(p.b, p.x, "completed", "done", "evidence text"))
  assert.ok(outcome.error instanceof RuntimeError && outcome.error.code === "forbidden", String(outcome.error))
  p.w.runtime.flush()
  assert.equal(bytes(p.w.dir), before)
})

// =========================================================================================================================
// A turn that is over, and a turn that is not the claiming one
// =========================================================================================================================

/** A takes X in a real turn that ends without reporting, and B waits behind X as the dependent. */
async function overTurn(t: TestContext) {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  const b = worker(w.runtime, "B")
  w.runtime.setPaused("user", b, true)
  w.runtime.createTask("user", spec("x", a, "the work, no report"))
  w.runtime.createTask("user", spec("d", b, "the dependent", { depends_on: [idOf(w.dir, "x")] }))
  w.runtime.flush()
  const x = idOf(w.dir, "x")
  const row = dispatchOf(w.dir, x)
  w.runtime.start()
  await waitFor(() => rowOf(w.dir, row)?.status === "delivered", "the delivery")
  await within(w.runtime.idle(10_000), 12_000)
  w.runtime.flush()
  return { w, a, b, x, d: idOf(w.dir, "d"), row }
}
const stillBlocked = (w: World, d: string, b: string) => {
  assert.equal(taskOf(w.dir, d).status, "blocked", "the dependent stays blocked")
  assert.equal(workRows(w.dir, b).length, 0, "and its owner was sent nothing")
}

test("RED: a delivered task whose turn is over cannot be reported from outside that turn: nothing changes and nothing is released", async (t) => {
  const { w, a, b, x, d } = await overTurn(t)
  const before = bytes(w.dir)
  const outcome = attempt(() => w.runtime.reportTask(a, x, "completed", "done", "evidence text"))
  assert.ok(outcome.error instanceof RuntimeError, `a typed refusal, not ${String(outcome.error)}`)
  w.runtime.flush()
  assert.equal(bytes(w.dir), before)
  stillBlocked(w, d, b)
})

test("RED: and the same after a restart, which ends every open turn", async (t) => {
  const { w, a, b, x, d } = await overTurn(t)
  const again = await w.reopen()
  const outcome = attempt(() => again.reportTask(a, x, "completed", "done", "evidence text"))
  assert.ok(outcome.error instanceof RuntimeError, `a typed refusal, not ${String(outcome.error)}`)
  again.flush()
  assert.notEqual(taskOf(w.dir, x).status, "completed")
  stillBlocked(w, d, b)
})

test("RED: and an acknowledgement of the delivered row does not give the turn back", async (t) => {
  const { w, a, b, x, d, row } = await overTurn(t)
  w.runtime.acknowledge(a, row)
  const outcome = attempt(() => w.runtime.reportTask(a, x, "completed", "done", "evidence text"))
  assert.ok(outcome.error instanceof RuntimeError, `a typed refusal, not ${String(outcome.error)}`)
  w.runtime.flush()
  assert.notEqual(taskOf(w.dir, x).status, "completed")
  stillBlocked(w, d, b)
})

test("RED: a later turn that is not the claiming one cannot report the task through the real tool", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  const b = worker(w.runtime, "B")
  w.runtime.setPaused("user", b, true)
  w.runtime.createTask("user", spec("x", a, "the work, no report"))
  w.runtime.createTask("user", spec("d", b, "the dependent", { depends_on: [idOf(w.dir, "x")] }))
  w.runtime.flush()
  const x = idOf(w.dir, "x")
  w.runtime.start()
  await waitFor(() => rowOf(w.dir, dispatchOf(w.dir, x))?.status === "delivered", "the first turn")
  await within(w.runtime.idle(10_000), 12_000)
  w.runtime.sendMessage(MASTER_ID, a, `NOW-REPORT ${x}`, "normal", null, null)
  await waitFor(() => w.results.length >= 1, "the tool's answer in the second turn")
  await within(w.runtime.idle(10_000), 12_000)
  w.runtime.flush()
  assert.match(w.results.at(-1)!, /claim|turn|not|refused/i, "the tool says it was refused")
  assert.notEqual(taskOf(w.dir, x).status, "completed")
  stillBlocked(w, idOf(w.dir, "d"), b)
})

// =========================================================================================================================
// What a claimed worker may do
// =========================================================================================================================

test("CONTROL: a worker that took the task in a real turn reports progress through the real tool", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  w.runtime.createTask("user", spec("x", a, "REPORT-PROGRESS the work"))
  w.runtime.start()
  const x = idOf(w.dir, "x")
  await waitFor(() => w.results.length >= 1, "the tool's answer")
  await within(w.runtime.idle(10_000), 12_000)
  w.runtime.flush()
  assert.doesNotMatch(w.results[0]!, /refused|not allowed|error/i, "the report was accepted")
  assert.equal(taskOf(w.dir, x).progress, "a report")
})

/**
 * A real claimed worker submits a completion report. The test does NOT say what the final status of the task is called (a later
 * contract reserves "completed" for a reviewed result). It requires the submission to be persisted as this actor's own text and
 * evidence, no independent approval, and no activation of anything that waited for it.
 */
async function submitted(t: TestContext) {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  const b = worker(w.runtime, "B")
  w.runtime.setPaused("user", b, true)
  w.runtime.createTask("user", spec("x", a, "REPORT-DONE the work"))
  w.runtime.createTask("user", spec("d", b, "the dependent", { depends_on: [idOf(w.dir, "x")] }))
  w.runtime.start()
  const x = idOf(w.dir, "x")
  await waitFor(() => w.results.length >= 1, "the tool's answer")
  await within(w.runtime.idle(10_000), 12_000)
  w.runtime.flush()
  return { w, a, b, x, d: idOf(w.dir, "d") }
}

test("RED: a claimed worker's submission is persisted as its own text and evidence, with no independent approval, and releases no dependent", async (t) => {
  const { w, a, b, x, d } = await submitted(t)
  assert.doesNotMatch(w.results[0]!, /refused|not allowed|error/i, "SETUP: the real tool accepted the submission")
  const task = taskOf(w.dir, x)
  assert.match(String(task.result), new RegExp(SUBMITTED_SUMMARY), "the submitted summary is persisted")
  assert.match(String(task.result), new RegExp(SUBMITTED_EVIDENCE), "and so is the submitted evidence")
  assert.ok(
    (task.history as Doc[]).some((entry) => entry.actor === a && /reported completed/.test(String(entry.change))),
    "recorded as a report BY THIS ACTOR",
  )
  assert.notEqual(task.verification.status, "passed", "a self report is no independent approval")
  assert.equal(
    taskOf(w.dir, d).status,
    "blocked",
    "the dependent stays exactly blocked: nothing that waited for it was activated",
  )
  assert.equal(workRows(w.dir, b).length, 0, "and the dependent's owner was sent nothing")
})

test("RED: a dependent created AFTER that unverified submission is not activated either, and its owner is sent nothing", async (t) => {
  const { w, b, x } = await submitted(t)
  assert.match(String(taskOf(w.dir, x).result), new RegExp(SUBMITTED_EVIDENCE), "SETUP: the submission exists")
  w.runtime.createTask("user", spec("late", b, "created after the submission", { depends_on: [x] }))
  w.runtime.flush()
  const late = taskOf(w.dir, idOf(w.dir, "late"))
  assert.equal(late.status, "blocked", "a dependency that is only self reported leaves a new task exactly blocked")
  assert.equal(
    workRows(w.dir, b).length,
    0,
    "and nothing was sent to its owner at creation (B is paused, so only a send would show)",
  )
})

test("RED: a review whose row the verifier never took cannot pass", async (t) => {
  const w = await world(t)
  const a = worker(w.runtime, "A")
  const b = worker(w.runtime, "B")
  w.runtime.setPaused("user", b, true)
  w.runtime.createTask("user", spec("x", a, "REPORT-DONE the work"))
  w.runtime.start()
  const x = idOf(w.dir, "x")
  await waitFor(() => w.results.length >= 1, "the worker's submission")
  await within(w.runtime.idle(10_000), 12_000)
  w.runtime.requestVerification(MASTER_ID, x, b) // the verifier is paused: its review row stays queued
  w.runtime.flush()
  assert.ok(
    (disk(w.dir).messages as Doc[]).some((m) => m.to === b && m.task_id === x && m.status === "queued"),
    "SETUP: the review row waits, untaken",
  )
  const outcome = attempt(() => w.runtime.reportVerification(b, x, true, "looks fine"))
  assert.ok(outcome.error instanceof RuntimeError, `a typed refusal, not ${String(outcome.error)}`)
  w.runtime.flush()
  assert.notEqual(taskOf(w.dir, x).verification.status, "passed", "an unpicked review never passes")
})

// =========================================================================================================================
// A row that cannot be claimed is refused before any effect
// =========================================================================================================================

test("CONTROL: a repeated dispatch id is refused before any effect, makes no claim, and another agent's legal work still runs", async (t) => {
  const hold = gate(t)
  const w = await world(t, { "HOLD-9": hold })
  const a = worker(w.runtime, "A")
  const b = worker(w.runtime, "B")
  w.runtime.setPaused("user", a, true)
  w.runtime.setPaused("user", b, true)
  w.runtime.createTask("user", spec("x", a, "work of A"))
  w.runtime.createTask("user", spec("other", b, "HOLD-9 work of B"))
  w.runtime.flush()
  const row = dispatchOf(w.dir, idOf(w.dir, "x"))
  const runtime = await w.reseed((doc) => {
    const original = (doc.messages as Doc[]).find((m) => m.id === row)!
    ;(doc.messages as Doc[]).push({ ...original, content: "the same id, another row" })
  })
  runtime.setPaused("user", a, false)
  runtime.setPaused("user", b, false)
  runtime.start()
  await waitFor(
    () => w.adapter.requests.some((request) => JSON.stringify(request.messages).includes("work of B")),
    "B's own work",
  )
  await settle(300)
  assert.equal(
    claims(w.dir).filter((claim) => claim.task === idOf(w.dir, "x")).length,
    0,
    "no claim for the repeated id",
  )
  assert.ok(
    (disk(w.dir).messages as Doc[]).filter((m) => m.id === row).every((m) => m.status === "queued"),
    "both rows are untouched and still queued",
  )
  assert.equal(
    w.adapter.requests.some((request) => JSON.stringify(request.messages).includes("work of A")),
    false,
    "A was sent nothing",
  )
})
