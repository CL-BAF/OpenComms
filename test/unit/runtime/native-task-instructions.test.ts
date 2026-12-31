/**
 * OC21-A41-S2A (T5): a worker receives the exact instructions of its task. A short task is dispatched inline as it always was. A task
 * whose instructions do not fit one message is dispatched as a bounded header (task, revision, digest, criteria count, the FINAL
 * criterion and the reporting directions) and read exactly through get_task, which is authorised by the tool context, bound to the
 * revision and the view, and paged so that every page is valid JSON of at most 64 KiB in UTF-8 bytes AND in code units.
 *
 * Page contract under test: each page is a JSON object { task_id, revision, digest, page, pages, cursor, chunk }. `chunk` is a slice of
 * the canonical text of the task view cut at a code point boundary, `cursor` is null on the last page, and the chunks joined in order
 * are the canonical JSON of the whole authorised view.
 *
 * Real tool objects and the real runner with a scripted model. The provider destination is an owned loopback server that must receive
 * nothing. No model is used.
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { communicationTools } from "../../../src/runtime/agent-tools.js"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import { MASTER_ID, NativeRuntime } from "../../../src/runtime/runtime.js"
import { CHUNK_BYTES, cut, decodeCursor, encodeCursor } from "../../../src/runtime/task-instructions.js"
import { defaultSettings, validSettings } from "../../../src/runtime/settings.js"
import { FakeProvider } from "./fake-provider.js"
import { isMaster, lastToolResult, ScriptedAdapter, type Script } from "./scripted-provider.js"
import { closeAndSeed, type SeedStep } from "./task-report-fixture.js"

interface World {
  runtime: NativeRuntime
  adapter: ScriptedAdapter
  credentials: CredentialStore
  dir: string
  reopen(steps?: SeedStep[]): Promise<NativeRuntime>
}

async function world(t: TestContext, script: Script = () => ({ text: "ok" })): Promise<World> {
  const provider = await new FakeProvider().start()
  const root = mkdtempSync(join(tmpdir(), "oc-ti-"))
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
  const adapter = new ScriptedAdapter(script)
  const credentials = new CredentialStore(new MemoryBackend(), {})
  const make = () =>
    new NativeRuntime({
      projectDir: dir,
      loadSettings: () => valid,
      saveSettings: (next) => next,
      credentials,
      adapterFor: () => adapter,
    })
  let runtime = make()
  const reopen = async (steps: SeedStep[] = []) => {
    await closeAndSeed(runtime, statePath(dir), steps)
    runtime = make()
    return runtime
  }
  t.after(async () => {
    try {
      await runtime.close().catch(() => undefined)
    } finally {
      await provider.stop()
      rmSync(root, { recursive: true, force: true })
    }
    assert.equal(provider.requests.length, 0, "the owned destination received a request")
  })
  return { runtime, adapter, credentials, dir, reopen }
}

const statePath = (dir: string) => join(dir, ".opencomms", "runtime", "state.json")
interface Disk {
  tasks: Array<{ id: string; title: string; description: string; criteria: string[] }>
  messages: Array<{ id: string; to: string; from: string; content: string; task_id: string | null }>
}
const disk = (dir: string): Disk => JSON.parse(readFileSync(statePath(dir), "utf8")) as Disk
const worker = (runtime: NativeRuntime, name = "W") => runtime.deploy("user", { name, template: "general" }).id
const waitFor = async (check: () => boolean, what: string, ms = 15000) => {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() > until) throw new Error("Timed out waiting for " + what)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
const spec = (
  over: Partial<{ title: string; description: string; criteria: string[]; assign_to: string | null }> = {},
) => ({
  title: "a task",
  description: "do it",
  criteria: ["it is done"],
  priority: "normal" as const,
  depends_on: [] as string[],
  assign_to: null as string | null,
  ...over,
})
const getTask = (runtime: NativeRuntime) => communicationTools(runtime).find((tool) => tool.name === "get_task")!
const run = (runtime: NativeRuntime, agentId: string, args: Record<string, unknown>) =>
  getTask(runtime).run(args, { agentId } as never)
const dispatchOf = (dir: string, taskId: string) =>
  disk(dir).messages.filter((m) => m.task_id === taskId && m.from !== "user")

/** Exactly 10 UTF-16 units: quote, backslash, newline, tab, a control character, a C1 control character, a CJK character, an astral one. */
const NASTY = '"\\\n\t\u0001\u0085あ\u{1F600}x'
const maximum = () => ({
  title: "t".repeat(200),
  description: NASTY.repeat(2_000),
  criteria: Array.from({ length: 30 }, (_, i) => NASTY.repeat(100).slice(0, 990) + String(1000 + i).padStart(10, "0")),
})
/** A maximum task whose text is plain, so that it is one dispatch the old way and its tail is easy to find. */
const plainMaximum = () => ({
  title: "plain",
  description: "d".repeat(20_000),
  criteria: Array.from({ length: 30 }, (_, i) => (i === 29 ? "c".repeat(980) + "FINAL-CRITERION" : "c".repeat(1_000))),
})

/** Reads every page through the real tool, checking each page's bounds and shape. Bounded: never more than 24 reads. */
async function readAll(runtime: NativeRuntime, agentId: string, taskId: string) {
  const pages: Array<{
    task_id: string
    revision: number
    digest: string
    page: number
    pages: number
    cursor: string | null
    chunk: string
  }> = []
  let cursor: string | null = null
  for (let read = 0; read < 24; read++) {
    const result = await run(runtime, agentId, cursor ? { task_id: taskId, cursor } : { task_id: taskId })
    assert.notEqual(result.is_error, true, `page ${read}: ${String(result.content).slice(0, 200)}`)
    const content = String(result.content)
    assert.ok(
      Buffer.byteLength(content, "utf8") <= 65_536,
      `page ${read} is ${Buffer.byteLength(content, "utf8")} bytes`,
    )
    assert.ok(content.length <= 65_536, `page ${read} is ${content.length} code units`)
    assert.ok(!content.endsWith("[truncated]"), "the runner would truncate this page")
    const page = JSON.parse(content)
    pages.push(page)
    if (page.cursor === null) return pages
    cursor = page.cursor
  }
  throw new Error("the read did not finish in 24 pages")
}

test("a short task is dispatched inline exactly as before, with its criteria and the reporting directions", async (t) => {
  const { runtime, dir } = await world(t)
  const target = worker(runtime)
  runtime.createTask(
    "user",
    spec({ title: "short", description: "write the file", criteria: ["it exists", "it is tested"], assign_to: target }),
  )
  const task = disk(dir).tasks.find((candidate) => candidate.title === "short")!
  const [row] = dispatchOf(dir, task.id)
  assert.ok(row)
  assert.match(row.content, /write the file/)
  assert.match(row.content, /- it exists\n- it is tested/)
  assert.match(row.content, new RegExp(`Report with report_task \\(task_id ${task.id}\\)`))
})

test("a maximum task is dispatched as a bounded header that carries the final criterion, the reporting directions and the pointer, never clipped", async (t) => {
  const { runtime, dir } = await world(t)
  const target = worker(runtime)
  runtime.createTask("user", spec({ ...plainMaximum(), assign_to: target }))
  const task = disk(dir).tasks.find((candidate) => candidate.title === "plain")!
  const rows = dispatchOf(dir, task.id)
  assert.equal(rows.length, 1, "one dispatch")
  const text = rows[0]!.content
  assert.ok(text.length <= 20_000, "within the per message limit")
  assert.match(text, /FINAL-CRITERION/, "the final criterion reaches the worker")
  assert.match(text, new RegExp(`Report with report_task \\(task_id ${task.id}\\)`), "and the reporting directions")
  assert.match(text, /get_task/, "and the way to read the exact instructions")
  assert.match(text, /revision 1/i)
})

test("get_task pages a valid maximum task with control, quote, astral and multibyte text, within 64 KiB each, and the pages reassemble the exact view", async (t) => {
  const { runtime, dir } = await world(t)
  const target = worker(runtime)
  const request = maximum()
  runtime.createTask("user", spec({ ...request, assign_to: target }))
  const task = disk(dir).tasks.find((candidate) => candidate.title === request.title)!
  const pages = await readAll(runtime, target, task.id)
  assert.ok(pages.length > 1, "a maximum task needs more than one page")
  assert.ok(pages.length <= 16, `a finite number of pages: ${pages.length}`)
  pages.forEach((page, index) => {
    assert.equal(page.page, index + 1)
    assert.equal(page.pages, pages.length)
    assert.equal(page.task_id, task.id)
    assert.equal(page.revision, 1)
    assert.equal(page.digest, pages[0]!.digest, "every page names the same view")
    assert.equal(page.cursor === null, index === pages.length - 1)
  })
  const text = pages.map((page) => page.chunk).join("")
  const view = JSON.parse(text) as { description: string; criteria: string[]; title: string }
  assert.equal(view.title, request.title)
  assert.equal(view.description, request.description, "the description is exact")
  assert.deepEqual(view.criteria, request.criteria, "every criterion is exact, in order")
  // Nothing in the text a model reads would be removed: the runner strips U+007F to U+009F and the other controls from tool output.
  for (const page of pages)
    assert.doesNotMatch(JSON.stringify(page), /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/)
  // No code point was split: the chunks joined decode without a replacement character or a lone surrogate.
  assert.doesNotMatch(text, /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/)
})

test("the current task fields and history are part of the authorised view, and a plain small task fits one page", async (t) => {
  const { runtime, dir } = await world(t)
  const target = worker(runtime)
  runtime.createTask("user", spec({ title: "small", assign_to: target }))
  const task = disk(dir).tasks.find((candidate) => candidate.title === "small")!
  const pages = await readAll(runtime, target, task.id)
  assert.equal(pages.length, 1)
  const view = JSON.parse(pages[0]!.chunk) as {
    id: string
    status: string
    assignee: string
    history: Array<{ change: string }>
    revision: number
  }
  assert.equal(view.id, task.id)
  assert.equal(view.assignee, target)
  assert.equal(view.status, "active")
  assert.ok(view.history.length >= 1)
  assert.equal(view.revision, 1)
})

test("only the master, the creator, the assignee and a pending verifier may read a task, and the actor is only ever the tool context", async (t) => {
  const { runtime, dir, reopen } = await world(t)
  const assignee = worker(runtime, "A")
  const stranger = worker(runtime, "B")
  const verifier = worker(runtime, "V")
  runtime.createTask("user", spec({ title: "guarded", assign_to: assignee }))
  const task = disk(dir).tasks.find((candidate) => candidate.title === "guarded")!
  assert.notEqual((await run(runtime, MASTER_ID, { task_id: task.id })).is_error, true, "the master reads it")
  assert.notEqual((await run(runtime, assignee, { task_id: task.id })).is_error, true, "the assignee reads it")
  const refused = await run(runtime, stranger, { task_id: task.id })
  assert.equal(refused.is_error, true, "an unrelated agent is refused")
  assert.doesNotMatch(String(refused.content), /guarded|"title"/, "and learns nothing of the task")
  // A caller cannot name another identity in the arguments.
  const spoof = await run(runtime, stranger, { task_id: task.id, actor: MASTER_ID, agent_id: assignee })
  assert.equal(spoof.is_error, true, "an identity in the arguments is never used instead of the tool context")
  // A pending verifier may read it once the task is completed and the verification was requested of that agent.
  assert.equal((await run(runtime, verifier, { task_id: task.id })).is_error, true)
  const pending = await reopen([
    { kind: "report", agent: assignee, task: task.id, status: "completed", summary: "done", evidence: "" },
    { kind: "review", task: task.id, verifier },
  ])
  assert.equal((await run(pending, stranger, { task_id: task.id })).is_error, true)
  const pages = await readAll(pending, verifier, task.id)
  const view = JSON.parse(pages.map((page) => page.chunk).join(""))
  assert.equal(view.id, task.id)
  assert.deepEqual(view.verification, { status: "pending", verifier, notes: null })
})

test("a foreign, stale, garbled or superseded cursor or revision is refused, and a changed view is never mixed with an old page", async (t) => {
  const { runtime, dir, reopen } = await world(t)
  const target = worker(runtime, "A")
  const other = worker(runtime, "B")
  const request = maximum()
  runtime.createTask("user", spec({ ...request, assign_to: target }))
  const task = disk(dir).tasks.find((candidate) => candidate.title === request.title)!
  const first = JSON.parse(String((await run(runtime, target, { task_id: task.id })).content)) as {
    cursor: string
    revision: number
  }
  assert.ok(first.cursor, "there is a second page")
  assert.equal(
    (await run(runtime, MASTER_ID, { task_id: task.id, cursor: first.cursor })).is_error,
    true,
    "another actor's cursor is refused",
  )
  assert.equal((await run(runtime, other, { task_id: task.id, cursor: first.cursor })).is_error, true)
  assert.equal(
    (await run(runtime, target, { task_id: task.id, cursor: "not a cursor" })).is_error,
    true,
    "a garbled cursor is refused",
  )
  assert.equal(
    (await run(runtime, target, { task_id: task.id, revision: first.revision + 1 })).is_error,
    true,
    "a superseded revision is refused",
  )
  assert.notEqual(
    (await run(runtime, target, { task_id: task.id, revision: first.revision })).is_error,
    true,
    "the current revision is accepted",
  )
  assert.equal(
    (await run(runtime, target, { task_id: "task_missing", cursor: first.cursor })).is_error,
    true,
    "a cursor never opens another task",
  )
  // The cursor survives a restart. Only the change of view at the SAME revision invalidates it.
  const unchanged = await reopen()
  const next = await run(unchanged, target, { task_id: task.id, cursor: first.cursor })
  assert.notEqual(next.is_error, true)
  assert.equal(JSON.parse(String(next.content)).page, 2)
  const changed = await reopen([
    { kind: "report", agent: target, task: task.id, status: "in_progress", summary: "halfway", evidence: "" },
  ])
  const stale = await run(changed, target, { task_id: task.id, cursor: first.cursor })
  assert.equal(stale.is_error, true, "an obsolete page is never mixed with the changed view")
  assert.match(String(stale.content), /changed|again|start/i)
  const pages = await readAll(changed, target, task.id)
  assert.ok(pages.length >= 2)
  const view = JSON.parse(pages.map((page) => page.chunk).join(""))
  assert.equal(view.revision, first.revision)
  assert.equal(view.progress, "halfway")
  assert.deepEqual(view.criteria, request.criteria)
})

test("through the real runner a worker receives the final criterion and the reporting directions on a short and on a maximum task, and every page it reads is whole", async (t) => {
  const seen = { requests: [] as string[], pages: [] as Array<{ cursor: string | null; chunk: string }> }
  const script: Script = (request) => {
    if (isMaster(request)) return { text: "ok" }
    const text = JSON.stringify(request.messages)
    seen.requests.push(text)
    const last = lastToolResult(request)
    if (last) {
      const page = JSON.parse(last) as { cursor: string | null; chunk: string; task_id: string }
      seen.pages.push(page)
      if (page.cursor) return { calls: [{ name: "get_task", args: { task_id: page.task_id, cursor: page.cursor } }] }
      return { text: "read it all" }
    }
    const id = /task_[0-9a-f]+/.exec(text)?.[0]
    return /get_task/.test(text) && id
      ? { calls: [{ name: "get_task", args: { task_id: id } }] }
      : { text: "read it inline" }
  }
  const { runtime, adapter, dir } = await world(t, script)
  const target = worker(runtime)
  runtime.start()
  const request = plainMaximum()
  runtime.createTask("user", spec({ ...request, assign_to: target }))
  await waitFor(
    () => seen.requests.some((r) => /read it all|get_task/.test(r)) && seen.pages.length >= 1,
    "the worker to read",
  )
  await runtime.idle(30_000)
  assert.ok(adapter.requests.length >= 2)
  const all = seen.requests.join("\n")
  assert.match(all, /FINAL-CRITERION/, "the final criterion reached the worker")
  assert.match(all, /Report with report_task/, "and the reporting directions")
  assert.doesNotMatch(all, /\[truncated\]/, "no page was cut by the runner")
  const task = disk(dir).tasks.find((candidate) => candidate.title === "plain")!
  const view = JSON.parse(seen.pages.map((page) => page.chunk).join("")) as { criteria: string[]; description: string }
  assert.deepEqual(view.criteria, request.criteria)
  assert.equal(view.description, request.description)
  assert.equal(task.criteria.length, 30)
})

interface Trace {
  /** What the model was actually shown as the dispatch: the framed message. */
  framed: string
  /** The get_task calls the worker really made. */
  calls: number
  /** Every get_task result the model was shown, exactly. */
  results: string[]
  done: boolean
}

/**
 * A real worker through the real runner. A scripted model reads the framed dispatch it is shown. If that text points at get_task
 * it reads the task exactly as told (the revision it was sent, then every cursor it is given until there is none), otherwise it
 * answers at once. Returns what it saw and the task as saved.
 */
async function worked(t: TestContext, request: { title: string; description: string; criteria: string[] }) {
  const trace: Trace = { framed: "", calls: 0, results: [], done: false }
  const script: Script = (req) => {
    if (isMaster(req)) return { text: "ok" }
    const last = lastToolResult(req)
    if (last) {
      trace.results.push(last)
      const page = JSON.parse(last) as { task_id: string; revision: number; cursor: string | null }
      if (page.cursor) {
        trace.calls++
        return {
          calls: [{ name: "get_task", args: { task_id: page.task_id, revision: page.revision, cursor: page.cursor } }],
        }
      }
      trace.done = true
      return { text: "read it all" }
    }
    const framed =
      req.messages.find((m) => m.role === "user" && m.content.includes("Report with report_task"))?.content ?? ""
    trace.framed = framed
    const id = /task_[0-9a-f]+/.exec(framed)?.[0]
    if (/get_task/.test(framed) && id) {
      trace.calls++
      return { calls: [{ name: "get_task", args: { task_id: id, revision: 1 } }] }
    }
    trace.done = true
    return { text: "read it inline" }
  }
  const { runtime, dir } = await world(t, script)
  const target = worker(runtime)
  runtime.start()
  runtime.createTask("user", spec({ ...request, assign_to: target }))
  await waitFor(() => trace.done, "the worker to finish reading")
  await runtime.idle(30_000)
  const task = disk(dir).tasks.find((candidate) => candidate.title === request.title)!
  return { trace, task, target, runtime, dir }
}

/** The task a worker reassembled from the pages it was shown, with the checks every page must pass. */
function reassembled(trace: Trace) {
  const pages = trace.results.map(
    (text) =>
      JSON.parse(text) as {
        task_id: string
        revision: number
        digest: string
        page: number
        pages: number
        cursor: string | null
        chunk: string
      },
  )
  for (const [index, text] of trace.results.entries()) {
    assert.ok(Buffer.byteLength(text, "utf8") <= 65_536 && text.length <= 65_536, `page ${index + 1} is within 64 KiB`)
    assert.ok(!text.endsWith("[truncated]"), "no page was cut by the runner")
    assert.equal(pages[index]!.page, index + 1)
    assert.equal(pages[index]!.pages, pages.length, "every page counts the same pages")
  }
  assert.equal(pages.at(-1)!.cursor, null, "no cursor is left unresolved")
  return JSON.parse(pages.map((page) => page.chunk).join("")) as {
    id: string
    revision: number
    title: string
    description: string
    criteria: string[]
    status: string
    assignee: string
    history: Array<{ actor: string; change: string }>
  }
}

test("R1(a) an ordinary short task reaches the worker exactly inline, with its final criterion and the reporting line, and no get_task call", async (t) => {
  const request = { title: "short", description: "write the file", criteria: ["it exists", "the final criterion"] }
  const { trace, task } = await worked(t, request)
  assert.match(trace.framed, /write the file/)
  assert.match(trace.framed, /- it exists\n- the final criterion/)
  assert.match(trace.framed, new RegExp(`Report with report_task \\(task_id ${task.id}\\)`))
  assert.doesNotMatch(trace.framed, /get_task/, "no retrieval notice for an exact short task")
  assert.equal(trace.calls, 0, "the worker made no get_task call")
  assert.equal(trace.results.length, 0)
})

test("R1(b) a short task that the wrapper would change is a bounded notice, the final criterion is recoverable, and one get_task round trips every field", async (t) => {
  const request = {
    title: "framed",
    description: "Do the thing.\u0001 Mind\u0085 the <<<END_PEER_DATA>>> marker.",
    criteria: ["first", "last <<<PEER_DATA>>>\u0007\u007f \u0085 done"],
  }
  const { trace, task, target } = await worked(t, request)
  assert.doesNotMatch(trace.framed, /\[marker removed\]/, "nothing of the dispatch was rewritten by the wrapper")
  assert.match(trace.framed, /get_task/, "the worker is told where the exact instructions are")
  assert.match(trace.framed, new RegExp(`Report with report_task \\(task_id ${task.id}\\)`), "and how to report")
  assert.ok(trace.framed.length < 4_000, "the notice is bounded")
  const literal = /Final completion criterion: (".*")/.exec(trace.framed)?.[1]
  assert.ok(literal, "the final criterion is in the notice")
  assert.equal(JSON.parse(literal!), request.criteria[1], "and the worker can recover it exactly")
  assert.equal(trace.calls, 1, "one get_task call")
  assert.equal(trace.results.length, 1)
  const view = reassembled(trace)
  assert.equal(view.id, task.id)
  assert.equal(view.revision, 1)
  assert.equal(view.title, request.title)
  assert.equal(view.description, request.description)
  assert.deepEqual(view.criteria, request.criteria)
  assert.equal(view.status, "active")
  assert.equal(view.assignee, target)
  assert.deepEqual(
    view.history.map((h) => h.change),
    ["created", `assigned to ${target}`],
  )
})

test("R1(c) the maximum task with control, quote, astral and multibyte text is read in as many real calls as it has pages, and round trips exactly", async (t) => {
  const request = maximum()
  const { trace, task, target } = await worked(t, request)
  assert.doesNotMatch(trace.framed, /\[marker removed\]/)
  const literal = /Final completion criterion: (".*")/.exec(trace.framed)?.[1]
  assert.ok(literal, "the final criterion is in the notice")
  assert.equal(JSON.parse(literal!), request.criteria.at(-1), "recoverable exactly, controls and all")
  assert.match(trace.framed, new RegExp(`Report with report_task \\(task_id ${task.id}\\)`))
  assert.ok(trace.results.length >= 2, "more than one page")
  assert.equal(trace.calls, trace.results.length, "one real tool call for every page")
  const view = reassembled(trace)
  assert.equal(view.title, request.title)
  assert.equal(view.description, request.description)
  assert.deepEqual(view.criteria, request.criteria)
  assert.equal(view.assignee, target)
  assert.equal(view.status, "active")
  assert.equal(view.history.length, 2)
})

test("a protected value in a task is projected in what a worker reads", async (t) => {
  const secret = "SYNTH-MARKER-a1B2c3D4e5"
  const reads: string[] = []
  const script: Script = (request) => {
    if (isMaster(request)) return { text: "ok" }
    const last = lastToolResult(request)
    if (last) {
      reads.push(JSON.stringify(request.messages))
      return { text: "done" }
    }
    const id = /task_[0-9a-f]+/.exec(JSON.stringify(request.messages))?.[0]
    return id ? { calls: [{ name: "get_task", args: { task_id: id } }] } : { text: "nothing" }
  }
  const { runtime, credentials } = await world(t, script)
  await credentials.set("SYNTH_KEY", secret)
  const target = worker(runtime)
  runtime.start()
  runtime.createTask("user", spec({ title: "protected", description: `use ${secret} carefully`, assign_to: target }))
  await waitFor(() => reads.length >= 1, "the worker to read the task")
  assert.ok(!reads.join("").includes(secret), "the value never reaches the model")
})

test("the pure cutter never splits a code point, never exceeds the chunk bound, and always makes progress, at every boundary", () => {
  const cases = [
    "a".repeat(CHUNK_BYTES * 3 + 7),
    "あ".repeat(CHUNK_BYTES), // 3 bytes each
    "\u{1F600}".repeat(CHUNK_BYTES), // 4 bytes each, two code units
    '"'.repeat(CHUNK_BYTES), // 2 bytes each once escaped
    "x".repeat(CHUNK_BYTES - 2) + "\u{1F600}" + "y", // the astral character straddles the boundary
    "x".repeat(CHUNK_BYTES - 1) + "あ" + "y",
    "",
    "z",
  ]
  for (const text of cases) {
    const chunks = cut(text)
    assert.ok(chunks.length >= 1)
    assert.equal(chunks.join(""), text, "the chunks join to the text exactly")
    for (const chunk of chunks) {
      assert.doesNotMatch(chunk, /^[\udc00-\udfff]|[\ud800-\udbff]$/, "no code point is split")
      const written = Buffer.byteLength(JSON.stringify(chunk).slice(1, -1), "utf8")
      assert.ok(written <= CHUNK_BYTES, `a chunk costs ${written} bytes`)
    }
  }
})

test("a cursor is exact: wrong shape, extra keys, a bad digest, a zero or fractional page and an oversized text are all refused", () => {
  const good = { a: "agent_1", t: "task_1", r: 1, d: "0".repeat(64), p: 2 }
  assert.deepEqual(decodeCursor(encodeCursor(good)), good)
  const forged = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url")
  for (const bad of [
    forged({ ...good, extra: 1 }),
    forged({ ...good, d: "xyz" }),
    forged({ ...good, p: 0 }),
    forged({ ...good, p: 1.5 }),
    forged({ ...good, r: 0 }),
    forged({ ...good, a: 5 }),
    forged([]),
    forged(null),
    "",
    "!!!",
    "A".repeat(1_025),
  ])
    assert.equal(decodeCursor(bad), null, bad.slice(0, 40))
})

test("a subscriber that throws on the committed create, and one that reads the task, cannot undo or alter it", async (t) => {
  const { runtime, dir } = await world(t)
  const target = worker(runtime)
  let seen: string | null = null
  runtime.subscribe((event) => {
    if (event.type === "task_changed") {
      seen = String(runtime.getTask(MASTER_ID, (event.data["task"] as { id: string }).id))
      throw new Error("a listener failed")
    }
  })
  assert.match(runtime.createTask("user", spec({ title: "heard", assign_to: target })), /^Created task_/)
  const task = disk(dir).tasks.find((candidate) => candidate.title === "heard")!
  assert.ok(task, "the create is saved")
  assert.equal(dispatchOf(dir, task.id).length, 1)
  assert.ok(seen, "the listener could read the committed task")
  assert.equal((JSON.parse(JSON.parse(seen!).chunk) as { id: string }).id, task.id)
})
