/** Native worker reporting through real turns and real tools, with an inert model and a disposable project. */
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { communicationTools } from "../../../src/runtime/agent-tools.js"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import type { AgentMessage, RuntimeTask, TurnIntent } from "../../../src/runtime/model.js"
import { MASTER_ID, NativeRuntime, RuntimeError } from "../../../src/runtime/runtime.js"
import { defaultSettings, validSettings } from "../../../src/runtime/settings.js"
import { reportPickup } from "../../../src/runtime/task-assignment.js"
import { FakeProvider } from "./fake-provider.js"
import { isMaster, lastToolResult, ScriptedAdapter, type Script } from "./scripted-provider.js"

async function project(t: TestContext, script: Script) {
  const provider = await new FakeProvider().start()
  const dir = mkdtempSync(join(tmpdir(), "oc-report-"))
  const path = join(dir, ".opencomms", "runtime", "state.json")
  const settings = defaultSettings()
  settings.providers = [
    {
      id: "fake",
      kind: "openai-compatible",
      base_url: provider.base,
      credential: { source: "none" },
      default_model: "scripted-model",
    },
  ]
  settings.master.provider = "fake"
  settings.master.model = "scripted-model"
  const adapter = new ScriptedAdapter((request, call) =>
    isMaster(request) ? { text: "Noted." } : script(request, call),
  )
  const runtime = new NativeRuntime({
    projectDir: dir,
    loadSettings: () => validSettings(settings),
    saveSettings: (next) => next,
    credentials: new CredentialStore(new MemoryBackend(), {}),
    adapterFor: () => adapter,
  })
  t.after(async () => {
    try {
      await runtime.close()
    } finally {
      await provider.stop()
      rmSync(dir, { recursive: true, force: true })
    }
    assert.equal(provider.requests.length, 0)
  })
  const worker = runtime.deploy("user", { name: "Worker", template: "general" }).id
  const assign = (title: string, priority: "normal" | "urgent" = "normal") => {
    const response = runtime.createTask("user", {
      title,
      description: "Report the result",
      criteria: [],
      priority,
      depends_on: [],
      assign_to: worker,
    })
    return /task_[0-9a-f]+/.exec(response)![0]
  }
  const saved = () =>
    JSON.parse(readFileSync(path, "utf8")) as {
      agents: { id: string }[]
      tasks: RuntimeTask[]
      messages: AgentMessage[]
      turns?: TurnIntent[]
    }
  const task = (id: string) => saved().tasks.find((item) => item.id === id)!
  const start = async () => {
    runtime.start()
    const until = Date.now() + 10_000
    while (!adapter.requests.some((r) => !isMaster(r))) {
      if (Date.now() > until) throw new Error("The worker never ran")
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }
  const finish = async () => {
    await start()
    await runtime.idle(10_000)
    runtime.flush()
  }
  return { dir, path, runtime, saved, task, assign, worker, start, finish }
}

function report(task_id: string, status: string, summary: string) {
  return { name: "report_task", args: { task_id, status, summary, evidence: "test evidence" } }
}

for (const status of ["in_progress", "completed", "failed", "blocked"]) {
  for (const when of ["before pickup", "while the worker is thinking"]) {
    test("knowing the owner cannot authorize " + status + " " + when, async (t) => {
      const w = await project(t, () => ({ hang: true }))
      const id = w.assign("work")
      if (when === "before pickup") assert.equal(w.task(id).claim, undefined)
      else {
        await w.start()
        const turn = w.saved().turns!.find((entry) => entry.agent_id === w.worker)!
        assert.equal(w.task(id).claim!.turn, turn.id, "the correct claim really is open")
      }
      const tool = communicationTools(w.runtime).find((item) => item.name === "report_task")!
      const context = { agentId: w.worker, workspace: w.dir, signal: new AbortController().signal }
      w.runtime.flush()
      const bytes = readFileSync(w.path)
      const before = JSON.stringify(w.runtime.snapshot())
      assert.throws(() => w.runtime.reportTask(w.worker, id, status, "outside", ""), RuntimeError)
      const result = await tool.run(report(id, status, "outside").args, context)
      assert.equal(result.is_error, true, "a detached tool has no authority")
      assert.equal(JSON.stringify(w.runtime.snapshot()), before, "no change of state or event sequence")
      w.runtime.flush()
      assert.deepEqual(readFileSync(w.path), bytes)
    })
  }
}

test("only the exact pickup establishes the report's actor, dispatch, generation, revision and open turn", async (t) => {
  const w = await project(t, () => ({ hang: true }))
  const id = w.assign("work")
  await w.start()
  const saved = w.saved()
  const proof = reportPickup(saved, w.worker, id)
  assert.ok(proof)
  assert.equal(proof.claim.dispatch, proof.row.id)
  assert.equal(reportPickup(saved, MASTER_ID, id), null)

  // Each case starts with the same real pickup. Work on copies without writing invalid data to the project.
  const cases: Record<string, (task: RuntimeTask, row: AgentMessage, turn: TurnIntent) => void> = {
    generation: (task) => task.assignment!.generation++,
    revision: (task) => (task.revision = task.claim!.revision + 1),
    assignee: (task) => (task.assignee = MASTER_ID),
    delivery: (task) => task.claim!.at++,
    sender: (_, row) => (row.from = w.worker),
    recipient: (_, row) => (row.to = MASTER_ID),
    tag: (_, row) => row.dispatch!.generation++,
    time: (_, row) => (row.created_at = row.delivered_at! + 1),
    retired: (_, row) => (row.status = "dropped"),
    owner: (_, _row, turn) => (turn.agent_id = MASTER_ID),
    trigger: (_, _row, turn) => (turn.triggers = []),
    duplicate: (_, row, turn) => turn.triggers.push(row.id),
  }
  for (const [name, edit] of Object.entries(cases)) {
    const copy = structuredClone(saved)
    const task = copy.tasks.find((item) => item.id === id)!
    const row = copy.messages.find((item) => item.id === proof.row.id)!
    const turn = copy.turns!.find((item) => item.id === proof.turn.id)!
    edit(task, row, turn)
    assert.equal(reportPickup(copy, w.worker, id), null, name)
  }
  assert.equal(reportPickup({ ...saved, turns: [] }, w.worker, id), null)
  assert.equal(reportPickup({ ...saved, tasks: [...saved.tasks, w.task(id)] }, w.worker, id), null)
  assert.equal(reportPickup({ ...saved, messages: [...saved.messages, proof.row] }, w.worker, id), null)
})

test("a worker can acknowledge, report twice, and report its other task in the same turn", async (t) => {
  let sent = false
  const w = await project(t, () => {
    if (sent) return { text: "Done." }
    sent = true
    const row = w.task(a).claim!.dispatch
    return {
      calls: [
        { name: "acknowledge_message", args: { message_id: row } },
        report(a, "in_progress", "first"),
        report(b, "in_progress", "other"),
        report(a, "in_progress", "second"),
        report(b, "completed", "done"),
      ],
    }
  })
  const a = w.assign("one", "urgent")
  const b = w.assign("two")
  await w.finish()
  const first = w.task(a)
  assert.equal(first.claim!.turn, w.task(b).claim!.turn)
  assert.equal(w.saved().messages.find((m) => m.id === first.claim!.dispatch)!.status, "acknowledged")
  assert.equal(first.progress, "second")
  assert.equal(w.task(b).progress, null)
  assert.ok(w.task(b).history.some((entry) => entry.change === "reported in_progress: other"))
  assert.match(w.task(b).result!, /done[\s\S]*test evidence/)
  assert.equal(first.history.filter((entry) => entry.change.startsWith("reported in_progress")).length, 2)
})

for (const status of ["failed", "blocked"]) {
  test("a worker that reported " + status + " cannot complete the same assignment in that turn", async (t) => {
    let response = ""
    let sent = false
    const w = await project(t, (request) => {
      if (!sent) {
        sent = true
        return { calls: [report(id, status, "needs attention"), report(id, "completed", "late")] }
      }
      response = lastToolResult(request)
      return { text: "Done." }
    })
    const id = w.assign("work")
    await w.finish()
    assert.match(response, /claim|turn|refused|active/i)
    assert.equal(w.task(id).status, status)
    assert.equal(w.task(id).result, "needs attention")
    assert.equal(w.saved().messages.filter((row) => row.from === w.worker && row.to === MASTER_ID).length, 1)
  })
}

for (const change of ["missing", "replaced"]) {
  test("a real report is refused when the file proving pickup is " + change, async (t) => {
    let response = ""
    const w = await project(t, (request) => {
      response = lastToolResult(request)
      return response ? { text: "Done." } : { calls: [report(id, "in_progress", "unproven")] }
    })
    const id = w.assign("work")
    // Change the disposable file only at the report boundary. Restore the original before the runner can save again.
    const original = w.runtime.reportTask.bind(w.runtime)
    const backup = w.path + ".original"
    let expected: string | null = null
    let observed: string | null = null
    let unchanged = false
    const attempt = t.mock.method(w.runtime, "reportTask", (...args: Parameters<NativeRuntime["reportTask"]>) => {
      const bytes = readFileSync(w.path, "utf8")
      const before = JSON.stringify(w.runtime.snapshot())
      renameSync(w.path, backup)
      try {
        expected = change === "replaced" ? bytes + " " : null
        if (expected !== null) writeFileSync(w.path, expected)
        return original(...args)
      } finally {
        observed = existsSync(w.path) ? readFileSync(w.path, "utf8") : null
        rmSync(w.path, { force: true })
        renameSync(backup, w.path)
        unchanged = JSON.stringify(w.runtime.snapshot()) === before
      }
    })
    await w.finish()
    assert.equal(attempt.mock.callCount(), 1)
    assert.match(response, /claim|turn|refused|saved/i)
    assert.equal(observed, expected, "the report did not replace or rewrite the file")
    assert.ok(unchanged, "the refused call changed no state, delivery counters or event sequence")
    assert.equal(w.task(id).progress, null)
    // Only the runner's later end-of-turn notification is expected. The rejected report produced no message.
    const replies = w.saved().messages.filter((row) => row.from === w.worker && row.to === MASTER_ID)
    assert.equal(replies.length, 1)
    assert.equal(replies[0]!.content, "[turn finished without a report] Done.")
    assert.equal(replies[0]!.task_id, id)
    assert.equal(replies[0]!.reply_to, w.task(id).claim!.dispatch)
  })
}

test("an urgent extension can report in the original turn, while an untaken row for that worker stays out", async (t) => {
  let urgent = ""
  let later = ""
  let step = 0
  const replies: string[] = []
  const w = await project(t, (request) => {
    replies.push(lastToolResult(request))
    if (step++ === 0) {
      urgent = w.assign("urgent", "urgent")
      later = w.assign("later")
      return { text: "Superseded by urgent work." }
    }
    if (step === 2) {
      return {
        calls: [
          report(first, "in_progress", "started"),
          report(urgent, "in_progress", "taken"),
          report(later, "in_progress", "early"),
        ],
      }
    }
    return { text: "Done." }
  })
  const first = w.assign("first")
  await w.finish()
  assert.equal(w.task(first).progress, "started")
  assert.equal(w.task(urgent).claim!.turn, w.task(first).claim!.turn)
  assert.equal(w.task(urgent).progress, "taken")
  assert.equal(w.task(later).progress, null, "joining a later turn did not validate the early report")
  assert.notEqual(w.task(later).claim!.turn, w.task(first).claim!.turn)
  assert.match(replies[2]!, /claim|turn|refused/i)
})
