/** Redoing native work from the terminal: a real runtime with scripted workers, and a coordinator that can lose replies. */
import assert from "node:assert/strict"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import type { ApiResult } from "../../../src/orchestrator/api.js"
import { dispatchBridgeCommand, type BridgeCommand } from "../../../src/orchestrator/bridge.js"
import { startGuiServer } from "../../../src/gui/server.js"
import type { RuntimeHost } from "../../../src/runtime/host.js"
import { reworkReceipt, reworkView } from "../../../src/runtime/rework-view.js"
import type { Coordinator, Fields } from "../../../src/tui/backend.js"
import { TuiController } from "../../../src/tui/controller.js"
import { render } from "../../../src/tui/screen.js"
import { REVIEW_NOTES, reworkProject, scriptedDeps } from "../runtime/rework-fixture.js"

type Answer = (send: () => Promise<ApiResult>, args: Fields) => Promise<ApiResult>

async function terminal(t: TestContext) {
  const p = await reworkProject(t)
  const sent: Fields[] = []
  const answers: Answer[] = []
  let beforeCheck: (() => unknown) | undefined
  const backend: Coordinator = {
    project: p.project,
    async call(command: BridgeCommand, args: Fields = {}) {
      if (command === "capabilities") {
        const names = ["runtime_state", "runtime_task", "runtime_agent", "runtime_control", "runtime_settings"]
        const actions = Object.fromEntries(names.map((name) => [name, { state: "supported" }]))
        return { ok: true, message: "ok", data: { project_epoch: "epoch-1", actions } }
      }
      if (command === "runtime_state") {
        // Only the check made after the confirmation runs with no dialog open.
        if (!model.modal) {
          await beforeCheck?.()
          beforeCheck = undefined
        }
        return p.call(command, args)
      }
      if (command !== "runtime_task") return { ok: true, message: "ok", data: {} }
      sent.push(structuredClone(args))
      const { __workspace_epoch: epoch, ...rest } = args
      assert.equal(epoch, "epoch-1")
      const send = () => p.call(command, rest)
      return (answers.shift() ?? ((go) => go()))(send, args)
    },
    async close() {},
  }
  const model = new TuiController(backend)
  model.selection.view = "Overview"
  /** "@text" pastes, "^s" is Ctrl+S, "#word" types each letter, anything else is a key name. */
  const keys = async (...names: string[]) => {
    for (const key of names) {
      if (key.startsWith("@")) await model.key({ character: key.slice(1), paste: true })
      else if (key.startsWith("^")) await model.key({ name: key.slice(1), ctrl: true })
      else if (key.startsWith("#"))
        for (const character of key.slice(1)) await model.key({ name: character, character })
      else await model.key({ name: key })
    }
  }
  const offered = () => model.palette.map((action) => action.title).filter((title) => title.startsWith("Rework:"))
  const screen = (w = 120, h = 40) => render(model, w, h, false).join("\n")
  /** Wrapped text as one line. */
  const flat = (w?: number, h?: number) => screen(w, h).replace(/\s+/g, " ")
  const open = async (id: string) => {
    await model.refresh()
    await keys("^p", "#" + id, "return")
    assert.equal(model.modal?.kind, "form", model.notice)
  }
  const info = () => {
    assert.ok(model.modal?.kind === "info", (model.modal?.kind ?? "no dialog") + " · " + model.notice)
    return model.modal.title + "\n" + model.modal.lines.join("\n")
  }
  const replacements = (id: string) => p.tasks().filter((task) => task.rework_of === id)
  return {
    ...p,
    model,
    sent,
    keys,
    offered,
    screen,
    flat,
    open,
    info,
    replacements,
    answer: (...next: Answer[]) => answers.push(...next),
    beforeCheck: (work: () => unknown) => (beforeCheck = work),
  }
}

test("rejected work is assigned again after a separate confirmation and shows both task IDs", async (t) => {
  const h = await terminal(t)
  const worker = h.deploy("Dev")
  const id = await h.rejected("Build", worker, h.deploy("Review", "verifier"))
  const waiting = await h.create("Ship", worker, [id])
  await h.open(id)
  await h.keys("tab", "@Fix the Windows build", "^s")
  assert.equal(h.model.modal?.kind, "confirm", h.model.notice)
  assert.equal(h.sent.length, 0)
  const shown = h.flat()
  for (const part of [
    `Runtime task ${id} (rejected in review) · Build. This creates a new task.`,
    "The earlier task and its evidence stay closed.",
    "Waiting tasks move to the new one only if they have not started.",
    "The new result needs an independent review.",
    "What needs to change · Fix the Windows build",
    "Review notes (untrusted) · " + REVIEW_NOTES,
  ])
    assert.ok(shown.includes(part), part + "\n" + h.screen())
  assert.match(shown, new RegExp("Worker · Dev · previous worker · .* · " + worker))
  await h.keys("#yes", "return")
  const [made, ...more] = h.replacements(id)
  assert.ok(made)
  assert.equal(more.length, 0)
  assert.match(h.info(), new RegExp(`Rework assigned\nNew task · ${made.id}\nEarlier task · ${id} · closed`))
  assert.equal(made.assignment.note, "Fix the Windows build")
  assert.deepEqual(h.find(waiting).depends_on, [made.id])
  assert.equal(h.find(id).verification.notes, REVIEW_NOTES)
  assert.equal(h.sent.length, 1)
  assert.equal("confirm_stopped" in h.sent[0]!, false)
  await h.keys("escape")
  await h.model.refresh()
  assert.ok(!h.offered().some((title) => title.endsWith(id)))
})

test("stopped work needs an explicit check, and the form keeps the note until it is given", async (t) => {
  const h = await terminal(t)
  const worker = h.deploy("Dev")
  const id = await h.cancelled("Deploy", worker)
  await h.open(id)
  await h.keys("tab", "@Start over", "^s")
  assert.match(h.model.notice, /Check what the earlier work already did, then choose yes/)
  assert.ok(h.model.modal?.kind === "form")
  assert.ok(h.model.modal.values.includes("Start over"))
  await h.keys("tab", "right", "^s")
  assert.match(h.flat(), /The earlier work was stopped/)
  assert.match(h.flat(), /I checked what the earlier work already did · yes/)
  await h.keys("#yes", "return")
  assert.match(h.info(), /^Rework assigned/)
  assert.equal(h.sent[0]!.confirm_stopped, true)
  assert.equal(h.find(id).status, "cancelled")
  assert.equal(h.replacements(id).length, 1)
})

test("a missing or oversized note is refused in the form and never shortened", async (t) => {
  const h = await terminal(t)
  const id = await h.failed("Break it", h.deploy("Dev"))
  await h.open(id)
  await h.keys("^s")
  assert.match(h.model.notice, /What needs to change is required/)
  await h.keys("tab", "@" + "x".repeat(4001), "^s")
  assert.match(h.model.notice, /The note is 4001 characters/)
  assert.ok(h.model.modal?.kind === "form")
  assert.equal(h.model.modal.values[1]!.length, 4001)
  await h.keys("backspace", "^s")
  assert.equal(h.model.modal?.kind, "confirm")
  assert.match(h.flat(), /^.*Runtime task .* \(failed\)/, "the target comes before a long note")
  await h.keys(...Array<string>(20).fill("down"))
  assert.match(h.flat(), /Reported failure \(untrusted\) · No compiler\./)
  await h.keys("escape")
  assert.equal(h.sent.length, 0)
  assert.equal(h.replacements(id).length, 0)
})

test("a long result is shortened visibly without splitting a joined character", async (t) => {
  const h = await terminal(t)
  const id = await h.failed("Break it", h.deploy("Dev"))
  const family = "\u{1f468}\u200d\u{1f469}\u200d\u{1f467}"
  const task = h.runtime().snapshot().tasks as Array<{ result: string }>
  task[0]!.result = "x".repeat(597) + family + "y".repeat(3000)
  await h.open(id)
  await h.keys("tab", "@Again", "^s")
  assert.ok(h.model.modal?.kind === "confirm")
  assert.deepEqual(h.model.modal.action.review, [
    "Original instructions (untrusted) · Do it",
    "Acceptance criterion 1 (untrusted) · works",
    "Reported failure (untrusted) · " + "x".repeat(597) + " … (shortened)",
  ])
})

for (const [change, message] of [
  ["worker", /The chosen worker is no longer running\. Nothing was sent/],
  ["task", /The task changed since this was prepared\. Nothing was sent/],
] as const)
  test(`nothing is sent when the ${change} changed after the confirmation opened`, async (t) => {
    const h = await terminal(t)
    const worker = h.deploy("Dev")
    const other = h.deploy("Other")
    const id = await h.failed("Break it", worker)
    await h.open(id)
    await h.keys("tab", "@Again", "^s", "#yes")
    h.beforeCheck(async () =>
      change === "worker"
        ? h.call("runtime_agent", { action: "stop", agent_id: worker, reason: "test" })
        : h.task({
            action: "rework",
            task_id: id,
            agent_id: other,
            note: "Someone else",
            expected_task: await h.revision(id),
          }),
    )
    await h.keys("return")
    assert.match(h.model.notice, message)
    assert.equal(h.model.error, true)
    assert.equal(h.sent.length, 0)
  })

test("the runtime checks the evidence again after the terminal's last read and before assignment", async (t) => {
  const h = await terminal(t)
  const id = await h.failed("Break it", h.deploy("Dev"))
  await h.open(id)
  await h.keys("tab", "@Again", "^s")
  h.answer((send) => {
    // A change in the same millisecond leaves the old timestamp and history length intact.
    const tasks = h.runtime().snapshot().tasks as Array<{ id: string; result: string }>
    tasks.find((task) => task.id === id)!.result = "Updated failure evidence"
    return send()
  })
  await h.keys("#yes", "return")
  assert.match(h.info(), /^Rework refused\n.*changed since that review/i)
  assert.equal(h.sent.length, 1)
  assert.equal(h.replacements(id).length, 0)
})

test("a refusal is shown as it is and not repeated", async (t) => {
  const h = await terminal(t)
  const id = await h.failed("Break it", h.deploy("Dev"))
  await h.open(id)
  await h.keys("tab", "@Again", "^s")
  h.answer((send) => {
    h.runtime().stopProject()
    return send()
  })
  await h.keys("#yes", "return")
  assert.match(h.info(), /^Rework refused\n.*stop/i)
  assert.equal(h.sent.length, 1)
  assert.equal(h.replacements(id).length, 0)
})

const lost: Record<string, Answer> = {
  "the connection broke": async (send) => {
    await send()
    throw new Error("lost")
  },
  "the answer had no code": async (send) => {
    await send()
    return { ok: false, message: "Operation interrupted." }
  },
  "the save was unconfirmed": async (send) => {
    await send()
    return { ok: false, code: "outcome_uncertain", message: "Not confirmed." }
  },
  "the receipt named another task": async (send) => ({
    ...(await send()),
    data: { task_id: "task_1", rework_of: "task_2" },
  }),
  "the request never arrived": async () => {
    throw new Error("lost")
  },
  "nothing was saved but the receipt named the same task": async (_send, args) => ({
    ok: true,
    message: "Saved",
    data: { task_id: args.task_id, rework_of: args.task_id },
  }),
  "nothing was saved but the receipt had a blank task": async (_send, args) => ({
    ok: true,
    message: "Saved",
    data: { task_id: "  ", rework_of: args.task_id },
  }),
  "a success also carried a refusal code": async () => ({ ok: true, code: "permission_denied", message: "Saved" }),
}
for (const [cause, answer] of Object.entries(lost))
  test(`when ${cause}, only an explicit retry repeats the same request and one replacement exists`, async (t) => {
    const h = await terminal(t)
    const id = await h.failed("Break it", h.deploy("Dev"))
    await h.open(id)
    h.answer(answer, answer)
    await h.keys("tab", "@Again", "^s", "#yes", "return")
    assert.ok(h.model.modal?.kind === "confirm", h.model.notice)
    assert.match(h.flat(), /may already exist.*cannot assign the work twice/)
    await h.keys("#yes", "return")
    assert.equal(h.sent.length, 1, "the ordinary word does not repeat it")
    // The second answer is lost as well. The third arrives.
    await h.keys("#retry", "return", "#retry", "return")
    const made = h.replacements(id)
    assert.equal(made.length, 1)
    assert.match(h.info(), new RegExp("New task · " + made[0]!.id))
    assert.equal(h.sent.length, 3)
    assert.deepEqual(h.sent[1], h.sent[0])
    assert.deepEqual(h.sent[2], h.sent[0])
  })

test("a busy answer to a retry does not settle the first request", async (t) => {
  const h = await terminal(t)
  const id = await h.failed("Break it", h.deploy("Dev"))
  await h.open(id)
  h.answer(lost["the connection broke"]!, async () => ({
    ok: false,
    code: "temporarily_unavailable",
    message: "Busy.",
  }))
  await h.keys("tab", "@Again", "^s", "#yes", "return", "#retry", "return")
  assert.ok(h.model.modal?.kind === "confirm")
  assert.equal(h.model.modal.word, "retry")
  assert.match(h.flat(), /Busy\./)
  await h.keys("#retry", "return")
  assert.match(h.info(), /^Rework assigned/)
  assert.equal(h.replacements(id).length, 1)
})

test("an error stays unclear while the task cannot be read, and Esc sends nothing more", async (t) => {
  const h = await terminal(t)
  const id = await h.failed("Break it", h.deploy("Dev"))
  await h.open(id)
  h.answer(async () => {
    h.beforeCheck(() => {
      throw new Error("unreadable")
    })
    return { ok: false, code: "execution_failed", message: "Disk error." }
  })
  await h.keys("tab", "@Again", "^s", "#yes", "return")
  assert.ok(h.model.modal?.kind === "confirm", h.model.notice)
  assert.equal(h.model.modal.word, "retry")
  await h.keys("escape")
  assert.equal(h.model.modal, undefined)
  assert.equal(h.sent.length, 1)
})

test("each form gets its own operation ID", async (t) => {
  const h = await terminal(t)
  const worker = h.deploy("Dev")
  for (const title of ["Break one", "Break two"]) {
    await h.open(await h.failed(title, worker))
    await h.keys("tab", "@Again", "^s", "#yes", "return")
    assert.match(h.info(), /^Rework assigned/)
    await h.keys("escape")
  }
  assert.notEqual(h.sent[0]!.operation_id, h.sent[1]!.operation_id)
})

test("an error that names an existing replacement is not presented as a plain refusal", async (t) => {
  const h = await terminal(t)
  const worker = h.deploy("Dev")
  const id = await h.failed("Break it", worker)
  await h.open(id)
  h.answer(async (send) => {
    await h.task({
      action: "rework",
      task_id: id,
      agent_id: worker,
      note: "Someone else",
      expected_task: await h.revision(id),
    })
    return send()
  })
  await h.keys("tab", "@Again", "^s", "#yes", "return")
  const [made] = h.replacements(id)
  assert.match(h.info(), new RegExp("^Rework not confirmed\n[^]*replacement · " + made!.id))
})

test("text from agents stays plain, cannot imitate a control and fits small terminals", async (t) => {
  const h = await terminal(t)
  const role = "Dev\u001b[2J \u202eevil token=abc"
  assert.throws(() => h.runtime().deploy("user", { name: "Dev", template: "general", role }), /invisible formatting/i)
  // Existing workers can have a role saved before deployment validation was introduced.
  const legacy = h.runtime().deploy("user", { name: "Dev", template: "general" })
  legacy.role = role
  const worker = legacy.id
  const id = await h.failed("Break \u001b[31mStop all agents (runtime)\u202e", worker)
  await h.model.refresh()
  await h.keys("^p", "#stop all")
  const titles = h.model.palette.map((action) => action.title)
  assert.equal(titles[0], "Stop all agents (runtime)")
  assert.ok(titles[1]!.startsWith("Rework: Break"), titles.join("\n"))
  assert.doesNotMatch(titles.join(""), /[\x00-\x1f\u202e]/)
  await h.keys("escape")
  await h.open(id)
  assert.ok(h.model.modal?.kind === "form")
  assert.ok(h.model.modal.values[0]!.endsWith(worker))
  await h.keys("tab", "@Again", "^s")
  assert.equal(h.model.modal?.kind, "confirm", h.model.notice)
  for (const [w, height] of [
    [120, 30],
    [80, 24],
    [48, 16],
  ] as const) {
    assert.doesNotMatch(h.screen(w, height), /[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e]|token=abc/)
    assert.match(h.flat(w, height), new RegExp("Runtime task " + id))
  }
  await h.keys("#yes", "return")
  assert.match(h.info(), /^Rework assigned/)
})

test("only closed work without a replacement is offered, to live workers other than the master", () => {
  const agents = [
    { id: "master", name: "Master", is_master: true, status: "idle" },
    { id: "agt_r", name: "Review", role: "Reviewer", status: "idle" },
    { id: "agt_x", name: "Gone", status: "terminated" },
    { id: "agt_o", name: "Other", status: "paused" },
    { id: "agt_p", name: "Dev", status: "idle" },
  ]
  const base = { id: "task_1", title: "Build", assignee: "agt_p", updated_at: 1, history: [{}] }
  const review = (status: string, extra: Fields = {}) => ({ verification: { status, verifier: "agt_r", ...extra } })
  for (const task of [
    null,
    [],
    {},
    { status: "failed" },
    ...["queued", "assigned", "active", "blocked"].map((status) => ({ ...base, status, ...review("failed") })),
    ...["not_requested", "pending", "passed"].map((status) => ({ ...base, status: "completed", ...review(status) })),
    { ...base, status: "failed", ...review("failed", { replaced_by: "task_2" }) },
    { ...base, status: "cancelled", ...review("not_requested", { replaced_by: "task_2" }) },
  ])
    assert.equal(reworkView(task, agents), null, JSON.stringify(task))
  const view = (task: Fields) => reworkView({ ...base, ...task }, agents)!
  const rejected = view({ status: "completed", ...review("failed", { notes: "No" }), result: "Done" })
  assert.equal(rejected.state, "rejected in review")
  assert.equal(rejected.effects, null)
  assert.deepEqual(
    rejected.workers.map((worker) => [worker.id, worker.note]),
    [
      ["agt_p", "previous worker"],
      ["agt_o", ""],
      ["agt_r", "reviewed it"],
    ],
  )
  assert.equal(view({ status: "failed" }).effects, null)
  assert.equal(view({ status: "cancelled" }).effects, "unconfirmed")
  assert.equal(view({ status: "failed", control: { kind: "failed", effects: "none" } }).effects, "none")
  assert.equal(view({ status: "completed", ...review("failed"), control: { kind: "failed" } }).effects, "unconfirmed")
  assert.deepEqual(
    view({ status: "failed", result: "Broke", prior_verifications: [{ status: "failed", notes: "Old" }] }).evidence,
    [
      { label: "Reported failure", text: "Broke" },
      { label: "Earlier review (failed)", text: "Old" },
    ],
  )
  const version = view({ status: "failed" }).version
  const instructions = { status: "failed", description: "Check this", criteria: ["verify it", "report"] }
  assert.deepEqual(view(instructions).evidence, [
    { label: "Original instructions", text: "Check this" },
    { label: "Acceptance criterion 1", text: "verify it" },
    { label: "Acceptance criterion 2", text: "report" },
  ])
  assert.notEqual(view(instructions).version, version)
  assert.notEqual(view(instructions).version, view({ ...instructions, criteria: ["new requirement"] }).version)
  assert.equal(view({ status: "failed" }).version, version)
  for (const change of [{ updated_at: 2 }, { history: [{}, {}] }, { status: "cancelled" }, { assignee: "agt_o" }])
    assert.notEqual(view({ status: "failed", ...change }).version, version, JSON.stringify(change))
  // The console embeds the function's own text, so it must not depend on anything around it.
  const embedded = new Function("return " + reworkView.toString())() as typeof reworkView
  const task = { ...base, status: "completed", ...review("failed") }
  assert.deepEqual(embedded(task, agents), reworkView(task, agents))
  assert.doesNotMatch(reworkView.toString(), /`/)
})

test("only a complete receipt for this request proves a replacement", () => {
  const from = "task_" + "a".repeat(20)
  const made = "task_" + "b".repeat(20)
  const data = { task_id: made, rework_of: from }
  const embedded = new Function("return " + reworkReceipt.toString())() as typeof reworkReceipt
  assert.doesNotMatch(reworkReceipt.toString(), /`/)
  for (const check of [reworkReceipt, embedded]) {
    assert.equal(check(from, { ok: true, message: "", data }), made)
    for (const answer of [
      undefined,
      null,
      [],
      { data },
      { ok: false, data },
      { ok: true, code: "permission_denied", data },
      { ok: true, error: { state: "permission_denied" }, data },
      { ok: true, outcome: "uncertain", data },
      { ok: true, outcome: "unknown", data },
      { ok: true, outcome: "not_executed", data },
      { ok: true, outcome: "failed", data },
      { ok: true, outcome: 0, data },
      { ok: "true", data },
      { ok: true },
      { ok: true, data: null },
      { ok: true, data: [data] },
      ...[
        undefined,
        null,
        "",
        "  ",
        7,
        [made],
        from,
        "b".repeat(20),
        made + " ",
        " " + made,
        made + "\n",
        made + "0",
      ].map((task_id) => ({ ok: true, data: { ...data, task_id } })),
      { ok: true, data: { ...data, task_id: made.toUpperCase() } },
      ...[undefined, null, "", made, [from], from + " "].map((rework_of) => ({
        ok: true,
        data: { ...data, rework_of },
      })),
    ])
      assert.equal(check(from, answer), null, JSON.stringify(answer))
    assert.equal(check(undefined, { ok: true, data: { task_id: made } }), null)
  }
})

test("from Chat, through the real bridge, a repeated request returns the same task and another workspace is refused", async (t) => {
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), "oc-rework-bridge-")))
  const old = process.env.OPENCOMMS_CONFIG_DIR
  process.env.OPENCOMMS_CONFIG_DIR = join(project, "prefs")
  let host!: RuntimeHost
  const handle = await startGuiServer({
    projectDir: project,
    listen: false,
    port: 0,
    hostname: "127.0.0.1",
    lifecycle: {
      onStopped() {},
      runtimeHost: (made) => {
        host = made
        // Scripted workers are put on the real host before anything opens.
        ;(made as unknown as { options: { deps?: unknown } }).options.deps = scriptedDeps()
      },
    },
  })
  t.after(async () => {
    await handle.close()
    if (old === undefined) delete process.env.OPENCOMMS_CONFIG_DIR
    else process.env.OPENCOMMS_CONFIG_DIR = old
    rmSync(project, { recursive: true, force: true, maxRetries: 4 })
  })
  const sent: Fields[] = []
  let request = 0
  const call = (cmd: BridgeCommand, args: Fields = {}) => {
    if (cmd === "runtime_task") sent.push(structuredClone(args))
    return dispatchBridgeCommand(handle.bridgeDeps()!, { id: "request_" + ++request, cmd, args }, "tui")
  }
  const runtime = host.get()
  const worker = runtime.deploy("user", { name: "Dev", template: "general" }).id
  const sample = "example-hidden-value-849126"
  const spec = {
    title: "Deploy token=fake-test-785234",
    description: sample,
    criteria: [],
    priority: "normal" as const,
    depends_on: [],
  }
  runtime.createTask("user", { ...spec, assign_to: worker })
  const tasks = () => runtime.snapshot().tasks as Array<{ id: string; rework_of?: string }>
  const id = tasks()[0]!.id
  runtime.updateTask("user", id, { status: "cancelled" })
  await runtime.credentials.set("SYNTH_KEY", sample)

  const model = new TuiController({ project, call, async close() {} })
  model.selection.view = "Chat"
  await model.refresh()
  await model.key({ name: "p", ctrl: true })
  for (const character of id) await model.key({ name: character, character })
  await model.key({ name: "return" })
  await model.key({ name: "tab" })
  await model.key({ character: "Start over", paste: true })
  await model.key({ name: "tab" })
  await model.key({ name: "right" })
  await model.key({ name: "s", ctrl: true })
  for (const character of "yes") await model.key({ name: character, character })
  await model.key({ name: "return" })
  const made = tasks().filter((task) => task.rework_of === id)
  assert.equal(made.length, 1, model.notice)
  assert.ok(model.modal?.kind === "info")
  assert.ok(model.modal.lines.includes("New task · " + made[0]!.id), model.modal.lines.join("\n"))

  assert.equal(sent.length, 1)
  const again = await call("runtime_task", sent[0])
  assert.equal(again.ok, true, again.message)
  assert.deepEqual(again.data, { task_id: made[0]!.id, rework_of: id })
  const elsewhere = await call("runtime_task", {
    ...sent[0],
    task_id: made[0]!.id,
    operation_id: "other",
    __workspace_epoch: "another",
  })
  assert.equal(elsewhere.ok, false)
  assert.equal(elsewhere.code, "temporarily_unavailable")
  assert.equal(tasks().length, 2)
})
