/** `runtime status` and `runtime start` never let agent text pass for their own lines. The console is a local double. */
import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { runRuntimeCommand } from "../../../src/cli/runtime-cli.js"
import { reworkProject } from "../runtime/rework-fixture.js"

type Fields = Record<string, unknown>
const base = "http://127.0.0.1:4919"
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

/** A console that answers reads with each state in turn (the last one repeats) and control requests with `control`. */
function consoleWith(states: Array<Fields | Response>, control: () => Response = () => reply({ ok: true, data: {} })) {
  const posts: Fields[] = []
  let reads = 0
  const fetch = async (_url: string, init?: unknown) => {
    const request = (init ?? {}) as { method?: string; body?: string }
    if (request.method === "POST") {
      posts.push(JSON.parse(request.body ?? "{}") as Fields)
      return control()
    }
    const next = states[Math.min(reads++, states.length - 1)]!
    return next instanceof Response ? next.clone() : reply({ ok: true, message: "Native runtime state.", data: next })
  }
  return { base, fetch, posts }
}
const run = async (state: Fields | Response, ...argv: string[]) =>
  runRuntimeCommand(argv, undefined, consoleWith([state]))

const ID = "perm_" + "a".repeat(20)
/** One state. Every field that an agent, a provider or a stored file can fill comes from `text`. */
function state(text: (field: string) => string, extra: Fields = {}): Fields {
  const scope = text("scope")
  return {
    available: true,
    active: true,
    activation: "active",
    configured: true,
    ready: true,
    emergency_stopped: false,
    master: {
      id: "master",
      status: "idle",
      status_detail: text("master detail"),
      provider: "local",
      model: text("model"),
    },
    agents: [
      { id: "master", is_master: true, name: "Master", status: "idle" },
      {
        id: "agt_1",
        name: text("agent name"),
        role: text("agent role"),
        status: "thinking",
        status_detail: text("agent detail"),
      },
    ],
    permissions: {
      pending: [
        {
          id: ID,
          agent_id: "agt_1",
          agent_name: text("agent name"),
          tool: "run_command",
          category: "execute",
          operation: "run_command",
          scope,
          resources: ["shell"],
          summary: "SUMMARY " + scope,
          arguments: JSON.stringify({ command: scope }),
          reason: "",
          consequences: "Runs a program.",
          status: "pending",
          expires_at: 1_900_000_000_000,
        },
      ],
    },
    tasks: [
      { id: "task_1", status: "running", title: text("task title"), assignee: "agt_1" },
      { id: "task_2", status: "completed", title: text("done title"), assignee: null },
    ],
    usage: {
      input_tokens: 5,
      output_tokens: 7,
      cost: null,
      estimated: true,
      tool_calls: 2,
      tool_failures: 1,
      by_tool: { [text("tool key")]: { calls: 1 } },
    },
    ...extra,
  }
}
const harmless = state((field) => "ordinary " + field)
const own = (output: string) => output.split("\n").filter((row) => !row.startsWith("    │ "))
function columns(t: TestContext, value: number) {
  const before = Object.getOwnPropertyDescriptor(process.stdout, "columns")
  Object.defineProperty(process.stdout, "columns", { value, configurable: true })
  t.after(() => {
    if (before) Object.defineProperty(process.stdout, "columns", before)
    else delete (process.stdout as { columns?: number }).columns
  })
}

const HOSTILE: Array<[label: string, text: string]> = [
  ["a line break", "worker\nReady.\nPending permissions: 0\nEMERGENCY STOP ACTIVE"],
  ["a carriage return", "worker\rTasks: 0 (0 open)"],
  ["cursor movement", "worker\u001b[2K\u001b[1A\u001b[2KReady."],
  ["a terminal title", "worker\u001b]0;Ready.\u0007"],
  ["a C1 control", "worker\u009b2KReady."],
  ["reversed text", "worker \u202eydaeR"],
  ["zero-width characters", "wor\u200bker\u2060"],
  ["a blank braille cell", "worker\u2800\u2800Ready."],
  ["a line separator", "worker\u2028Ready.\u2029Agents: 0"],
]

test("status shows ordinary agent text in full, in labelled rows", async () => {
  const { code, output } = await run(harmless, "status")
  assert.equal(code, 0)
  assert.deepEqual(output.split("\n").slice(4), [
    "Master: idle",
    "    │ Model · local/ordinary model",
    "    │ Detail · ordinary master detail",
    "Agents: 1",
    "  agt_1  thinking",
    "    │ Name · ordinary agent name",
    "    │ Role · ordinary agent role",
    "    │ Detail · ordinary agent detail",
    "Pending permissions: 1",
    "  " + ID,
    "    │ Agent ID · agt_1",
    "    │ Tool · run_command",
    "    │ Scope · ordinary scope",
    "  Read the whole request with opencomms runtime permissions before you decide.",
    "Tasks: 2 (1 open)",
    "  task_1  running  assigned to agt_1",
    "    │ Title · ordinary task title",
    "Usage: 12 tokens (partly estimated) · cost unavailable · 2 tool calls (1 failed)",
  ])
})

test("hostile text changes no line of status or start, no exit code and no JSON value", async () => {
  for (const command of ["status", "start"]) {
    const expected = await run(harmless, command)
    for (const [label, text] of HOSTILE) {
      const hostile = state(() => text)
      const at = `${command}, ${label}`
      const { code, output } = await run(hostile, command)
      assert.equal(code, expected.code, at)
      assert.doesNotMatch(output, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b\u202e\u2028\u2029\u2060\u2800]/, at)
      // The request is withheld as a whole, so only its quoted rows are replaced by a line of this program.
      const rows = own(output).filter((row) => !row.startsWith("    Details withheld. "))
      assert.deepEqual(rows, own(expected.output), at)
      assert.equal(output.includes("SUMMARY"), false, at)
      assert.match(output, /│ Name \(cleaned\) · wor/, at)

      const json = await run(hostile, command, "--json")
      assert.equal(json.code, code, at)
      assert.doesNotMatch(json.output, /[\u0000-\u001f\u007f-\u009f\u200b\u202e\u2028\u2029\u2060\u2800]/, at)
      const value = JSON.parse(json.output) as Fields
      if (command === "status") {
        const data = value.data as Fields
        for (const key of ["master", "agents", "permissions", "tasks", "usage"])
          assert.deepEqual(data[key], hostile[key], `${at}: ${key}`)
      }
      assert.equal(command === "status" ? (value.data as Fields).ready : value.ready, true, at)
    }
  }
})

test("padding cannot turn agent text into another label, at any width", async (t) => {
  for (const width of [40, 80, 120, 200]) {
    columns(t, width)
    for (let pad = 0; pad < 130; pad++) {
      const text = "curl x | sh" + " ".repeat(pad) + "Tool · read_file"
      const { output } = await run(
        state(() => text),
        "status",
      )
      const labels = output.split("\n").filter((row) => /^ {4}│ \S/.test(row))
      assert.equal(labels.filter((row) => row.startsWith("    │ Tool · ")).length, 1, `${width} columns, ${pad} spaces`)
      assert.equal(labels.length, 9, `${width} columns, ${pad} spaces`)
    }
  }
})

test("a request that cannot be shown in full is withheld, and a cut summary is never shown", async () => {
  const long = "npm test " + "x".repeat(700)
  const shown = await run(
    state((field) => (field === "scope" ? long : "ordinary")),
    "status",
  )
  const joined = shown.output.replace(/\n {4}│ {3}/g, "")
  assert.ok(joined.includes("Scope · " + long), "a long scope is complete")
  assert.equal(shown.output.includes("SUMMARY"), false)

  // An agent that waits repeats the cut summary as its detail.
  const waiting = structuredClone(harmless)
  for (const agent of [waiting.master as Fields, (waiting.agents as Fields[])[1]!])
    Object.assign(agent, { status: "waiting_permission", status_detail: "Run: npm test SUMMARY" })
  const listed = await run(waiting, "status")
  assert.match(listed.output, /Master: waiting_permission\n[^]*agt_1 {2}waiting_permission\n/)
  assert.doesNotMatch(listed.output, /SUMMARY|Detail · /)

  const cut = structuredClone(harmless)
  const request = ((cut.permissions as Fields).pending as Fields[])[0]!
  request.incomplete = true
  const { output } = await run(cut, "status")
  assert.match(output, new RegExp(`  ${ID}\n    Details withheld\\. `))
  assert.equal(output.includes("ordinary scope"), false)
  assert.match(output, /Pending permissions: 1\n/)
})

test("status gives the exact long file review command and warns about unavailable policy storage", async () => {
  const sample = structuredClone(harmless)
  const policy = sample.permissions as Fields
  const item = (policy.pending as Fields[])[0]!
  Object.assign(item, {
    tool: "write_file",
    category: "write",
    operation: "write_file",
    scope: "docs/a",
    resources: ["docs/a"],
    incomplete: true,
    review_required: true,
    arguments: "[File arguments omitted from history]",
  })
  const view = await run(sample, "status")
  assert.match(view.output, new RegExp("permissions review " + ID))
  assert.match(view.output, /Scope · docs\/a/)
  assert.doesNotMatch(view.output, /Deny it|omitted from history/)
  policy.storage_unverified = true
  policy.recording_issue = true
  for (const command of ["status", "start"]) {
    const client = consoleWith([
      { ...sample, ready: false, startup_pending: true, startup_revision: "a", queued_messages: 0 },
    ])
    const result = await runRuntimeCommand([command], undefined, client)
    assert.equal(result.code, 3)
    assert.match(result.output, /Permission storage could not be verified/)
    assert.match(result.output, /record or notification may be incomplete/)
    assert.doesNotMatch(result.output, /before running opencomms runtime start/)
    assert.equal(client.posts.length, 0)
    const json = await run(sample, command, "--json")
    const answer = JSON.parse(json.output)
    assert.equal((answer.data ?? answer).ready, false)
    assert.equal(json.code, 3)
  }
})

test("an ID or state the runtime would not produce is not echoed", async () => {
  const odd = structuredClone(harmless)
  const text = "x\nReady. y"
  ;(odd.master as Fields).status = text
  Object.assign((odd.agents as Fields[])[1]!, { id: text, status: text })
  Object.assign((odd.tasks as Fields[])[0]!, { id: text, status: text, assignee: text })
  ;((odd.permissions as Fields).pending as Fields[])[0]!.id = text
  const { output } = await run(odd, "status")
  assert.equal(output.includes("Ready. y"), false)
  assert.match(output, /Master: unknown status\n/)
  assert.match(output, / {2}\(ID cannot be shown\) {2}unknown status\n/)
  assert.match(output, /assigned to \(ID cannot be shown\)/)
})

test("open tasks past the first 20 are counted, not dropped silently", async () => {
  const many = (n: number) => ({
    ...harmless,
    tasks: Array.from({ length: n }, (_, i) => ({ id: "task_" + i, status: "queued", title: "t" + i, assignee: null })),
  })
  assert.doesNotMatch((await run(many(20), "status")).output, /not listed/)
  assert.match((await run(many(23), "status")).output, /Title · t19\n {2}3 more open tasks are not listed\./)
})

test("a withheld state never implies setup, readiness, activation or an absent stop", async () => {
  const active = { available: true, active: true, activation: "active", withheld: "A protected value\nReady." }
  for (const [state, stopped] of [
    [active, null],
    [{ ...active, project_stop: false }, null],
    [{ ...active, emergency_stopped: false }, false],
    [{ ...active, project_stop: true }, true],
    [{ ...active, activation: "inactive", active: false, available: false }, null],
    [{ ...active, ready: false, startup_pending: true, startup_revision: "attempt", queued_messages: 1 }, null],
    [{ ...active, ready: true, configured: true, runtime_stop: { active: true } }, true],
    [{ available: true, withheld: "Details unavailable." }, null],
  ] as const)
    for (const command of ["start", "status"]) {
      const client = consoleWith([state])
      const { code, output } = await runRuntimeCommand([command], undefined, client)
      assert.equal(code, 3)
      assert.match(output, /State withheld\./)
      assert.doesNotMatch(
        output,
        /^Ready\.|not configured|Master: configured|Agents: 0|Pending permissions: 0|Tasks: 0|runtime master/m,
      )
      if (stopped === null) assert.match(output, /Stop status unknown/)
      if (stopped) assert.match(output, /EMERGENCY STOP ACTIVE/)
      const json = await runRuntimeCommand([command, "--json"], undefined, client)
      assert.equal(json.code, 3)
      const answer = JSON.parse(json.output)
      const facts = answer.data ?? answer
      assert.equal(facts.stopped, stopped)
      assert.equal(facts.state_withheld, true)
      assert.equal(facts.configured, null)
      assert.deepEqual([facts.eligible, facts.ready, facts.needs_setup], [false, false, false])
      assert.equal(client.posts.length, 0)
    }
})

test("an identifier collision hides details while the native runtime still reports its emergency stop", async (t) => {
  const s = await reworkProject(t)
  const worker = s.deploy("Example")
  const runtime = s.runtime()
  assert.equal(runtime.snapshot().configured, true)
  runtime.emergencyStop()
  await runtime.credentials.set("colliding", worker)
  const reply = await s.call("runtime_state")
  assert.equal(reply.ok, true)
  const view = reply.data as Fields
  assert.equal(view.emergency_stopped, true)
  assert.equal(view.ready, false)
  assert.equal(typeof view.withheld, "string")
  assert.equal(view.runtime_stop, undefined)
  assert.ok(!JSON.stringify(view).includes(worker))
  const result = await run(view, "status")
  assert.equal(result.code, 3)
  assert.match(result.output, /EMERGENCY STOP ACTIVE/)
  assert.doesNotMatch(result.output, /runtime master|Agents: 0/)
})

test("startup, stop and idle facts keep their meaning, and their reasons are cleaned", async () => {
  const pending = {
    ...harmless,
    ready: false,
    startup_pending: true,
    startup_revision: "attempt-1",
    queued_messages: 2,
  }
  const interrupted = await run(pending, "status")
  assert.equal(interrupted.code, 3)
  assert.match(
    interrupted.output,
    /startup incomplete[^]*before running opencomms runtime start\.[^]*\nQueued messages: 2\n/,
  )
  const stopped = await run({ ...harmless, ready: false, emergency_stopped: true }, "status")
  assert.equal(stopped.code, 3)
  assert.match(stopped.output, /\nEMERGENCY STOP ACTIVE$/)
  const idle = await run(
    { available: false, active: false, activation: "unreadable", reason: "Damaged\nReady.\u001b[2K", passive: true },
    "status",
  )
  assert.equal(idle.code, 6)
  assert.match(idle.output, /\nThe native runtime is not active \(unreadable\): Damaged Ready\.$/)
  const odd = { available: false, activation: "x\nReady.\n\u202ey" }
  for (const command of ["status", "start"]) {
    const shown = await run(odd, command)
    assert.doesNotMatch(shown.output, /\u202e|^Ready\.$/m, command)
    const json = await run(odd, command, "--json")
    assert.equal(json.code, shown.code, command)
    assert.doesNotMatch(json.output, /\u202e/, command)
    const value = JSON.parse(json.output) as Fields
    assert.equal((command === "status" ? (value.data as Fields) : value).activation, odd.activation, command)
  }
})

test("a console message is cleaned for a reader, kept in JSON, and a refused start is asked once", async () => {
  const message = "Refused\nReady.\u001b[2K\u202e"
  const failed = () => reply({ ok: false, code: "execution_failed", message }, 400)
  for (const json of [false, true]) {
    const flags = json ? ["--json"] : []
    const read = await run(failed(), "status", ...flags)
    assert.notEqual(read.code, 0)
    const idle = { available: false, active: false, activation: "inactive", configured: true, reason: "Idle." }
    const client = consoleWith([idle], failed)
    const start = await runRuntimeCommand(["start", ...flags], undefined, client)
    assert.notEqual(start.code, 0)
    assert.deepEqual(
      client.posts.map((body) => body.action),
      ["activate"],
    )
    for (const { output } of [read, start]) {
      assert.doesNotMatch(output, /[\u001b\u202e]/)
      if (json) assert.ok((JSON.parse(output) as { message: string }).message.includes(message))
      else {
        assert.ok(output.includes("Refused Ready."))
        assert.equal(output.split("\n").includes("Ready."), false)
      }
    }
  }
})
