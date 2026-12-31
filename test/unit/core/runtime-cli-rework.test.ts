/**
 * Redoing native work from the shell. Every command runs through the real handshake against a real console with scripted workers.
 * Only the answers are changed on the way back, to lose or damage them.
 */
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import { runRuntimeCommand } from "../../../src/cli/runtime-cli.js"
import { exposeConsoleKey } from "../../../src/gui/access.js"
import { startGuiServer } from "../../../src/gui/server.js"
import type { RuntimeHost } from "../../../src/runtime/host.js"
import { handleRuntimeCommand } from "../../../src/runtime/operations.js"
import { scriptedDeps, type Doc } from "../runtime/rework-fixture.js"

type Answer = (send: () => Promise<Response>) => Promise<Response>

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
const lose = (): never => {
  throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })
}
const lost: Answer = async (send) => {
  await (await send()).text()
  return lose()
}

async function freePort() {
  const probe = createServer().listen(0, "127.0.0.1")
  await new Promise((resolve) => probe.once("listening", resolve))
  const { port } = probe.address() as { port: number }
  await new Promise((resolve) => probe.close(resolve))
  return port
}

async function shell(t: TestContext, open = true) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "oc-cli-rework-")))
  const project = join(root, "project")
  mkdirSync(project)
  const port = await freePort()
  const saved = { config: process.env.OPENCOMMS_CONFIG_DIR, port: process.env.OPENCOMMS_ORCH_API_PORT }
  process.env.OPENCOMMS_CONFIG_DIR = join(root, "config")
  process.env.OPENCOMMS_ORCH_API_PORT = String(port)
  const restore = (name: string, value: string | undefined) => {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  let host!: RuntimeHost
  const handle = await startGuiServer({
    projectDir: project,
    port,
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
  const record = exposeConsoleKey(port, handle.token)
  let closed = false
  const close = async () => {
    if (!closed) await handle.close()
    if (!closed) record.retire()
    closed = true
  }
  const network = globalThis.fetch
  const stderr = process.stderr.write
  t.after(async () => {
    globalThis.fetch = network
    process.stderr.write = stderr
    await close()
    restore("OPENCOMMS_CONFIG_DIR", saved.config)
    restore("OPENCOMMS_ORCH_API_PORT", saved.port)
    rmSync(root, { recursive: true, force: true, maxRetries: 4 })
  })

  const sent: Array<{ body: Doc; operation: string | null }> = []
  const answers: Answer[] = []
  const edits: Array<(data: Doc) => unknown> = []
  let requests = 0
  globalThis.fetch = async (input, init) => {
    requests++
    const url = String(input)
    const send = () => network(input, init)
    if (url.endsWith("/api/runtime") && edits.length) {
      const payload = (await (await send()).json()) as Doc
      await edits.shift()!(payload.data)
      return json(payload)
    }
    if (!url.endsWith("/api/runtime/tasks")) return send()
    sent.push({
      body: JSON.parse(String(init?.body)),
      operation: new Headers(init?.headers).get("X-OpenComms-Operation-Id"),
    })
    return (answers.shift() ?? ((go) => go()))(send)
  }

  /** One separate command, as a new process would run it. Nothing is remembered between two calls. */
  const run = async (...words: string[]) => {
    let errors = ""
    process.stderr.write = ((text: string) => ((errors += text), true)) as never
    try {
      const result = await runRuntimeCommand(["tasks", ...words], project)
      return { ...result, errors, json: () => JSON.parse(result.output) as Doc }
    } finally {
      process.stderr.write = stderr
    }
  }
  const redo = (...words: string[]) => run("rework", ...words)
  const command = async (cmd: string, args: Doc) => {
    const done = await handleRuntimeCommand(host, cmd, args)
    assert.ok(done.ok, done.message)
    return done
  }
  const tasks = () => host.get().snapshot().tasks as Doc[]
  const find = (id: string) => tasks().find((task) => task.id === id)!
  const until = async (id: string, check: (task: Doc) => boolean) => {
    const end = Date.now() + 15_000
    while (!check(find(id))) {
      assert.ok(Date.now() < end, "Timed out: " + JSON.stringify(find(id)).slice(0, 400))
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }
  const create = async (title: string, assign_to: string, depends_on: string[] = []) => {
    const known = new Set(tasks().map((task) => task.id))
    const spec = { title, description: "Do it well", criteria: ["works"], assign_to, depends_on }
    await command("runtime_task", { action: "create", ...spec })
    return tasks().find((task) => !known.has(task.id))!.id as string
  }
  const revision = async (id: string) => (await redo(id, "--json")).json().data.task_revision as string
  if (open) host.get()
  const deploy = (name: string) => host.get().deploy("user", { name, template: "general" }).id
  return {
    project,
    host: () => host,
    close,
    sent,
    answers,
    edits,
    count: () => requests,
    run,
    redo,
    command,
    tasks,
    find,
    until,
    create,
    deploy,
    revision,
    async failed(title: string, worker: string) {
      const id = await create(title, worker)
      await until(id, (task) => task.status === "failed")
      return id
    },
    async cancelled(title: string, worker: string) {
      const id = await create(title, worker)
      await command("runtime_task", { action: "update", task_id: id, status: "cancelled" })
      return id
    },
    /** The words of a complete first assignment. */
    async words(id: string, worker: string, note = "Install the compiler first.") {
      return [id, "--agent", worker, "--note", note, "--expected-task", await revision(id)]
    },
  }
}

const replacements = (tasks: Doc[], id: string) => tasks.filter((task) => task.rework_of === id)

test("a review only reads, then its own command assigns rejected work once and says what stays closed", async (t) => {
  const s = await shell(t)
  const worker = s.deploy("Dev")
  const reviewer = s.deploy("Checker")
  const id = await s.create("Build it", worker)
  const waiting = await s.create("Ship it", worker, [id])
  await s.until(id, (task) => task.status === "completed")
  await s.command("runtime_task", { action: "verify", task_id: id, agent_id: reviewer })
  await s.until(id, (task) => task.verification.status === "failed")

  const before = JSON.stringify(s.find(id))
  const review = await s.redo(id)
  assert.equal(review.code, 0, review.output)
  for (const part of [
    `Task ${id} · rejected in review`,
    "Original instructions\n    | Do it well",
    "Acceptance criterion 1\n    | works",
    "Review notes\n    | The build fails on Windows.",
    "Submitted result",
    "untrusted",
    "independent review",
  ])
    assert.ok(review.output.includes(part), part)
  assert.ok(review.output.indexOf(worker) < review.output.indexOf(reviewer), "the reviewer comes last")
  assert.doesNotMatch(review.output, /--confirm-stopped/)
  assert.equal(s.sent.length, 0)
  assert.equal(JSON.stringify(s.find(id)), before)

  // The printed command works as it stands, once its two placeholders are filled in.
  const printed = /^ {2}opencomms runtime tasks rework (.+)$/m.exec(review.output)![1]!
  const words = printed
    .replace(/"[^"]+"/, "NOTE")
    .split(" ")
    .map((word) => (word === "WORKER_ID" ? worker : word === "NOTE" ? "Fix the Windows build." : word))
  const done = await s.redo(...words)
  assert.equal(done.code, 0, done.output)
  const [made, ...more] = replacements(s.tasks(), id)
  assert.equal(more.length, 0)
  assert.ok(done.output.includes("New task      " + made!.id))
  assert.ok(done.output.includes(`Earlier task  ${id} · closed, evidence kept`))
  assert.match(done.output, /independent review/)
  assert.equal(made!.assignee, worker)
  assert.equal(s.find(id).status, "completed")
  assert.equal(s.find(id).verification.notes, "The build fails on Windows.")
  assert.deepEqual(s.find(waiting).depends_on, [made!.id])

  assert.equal(s.sent.length, 1)
  const { body, operation } = s.sent[0]!
  assert.match(body.operation_id, /^cli_rework_[0-9a-f-]{36}$/)
  assert.equal(operation, body.operation_id, "the header and the request carry one ID")
  assert.equal(done.errors, `Request ${body.operation_id}\n`)
  assert.deepEqual(body, {
    action: "rework",
    task_id: id,
    agent_id: worker,
    note: "Fix the Windows build.",
    expected_task: words.at(-1),
    operation_id: body.operation_id,
  })

  const list = (await s.run()).output.split("\n")
  assert.ok(list.find((row) => row.startsWith(id))!.endsWith("replaced by " + made!.id))
  assert.ok(list.find((row) => row.startsWith(made!.id))!.endsWith("rework of " + id))
  const again = await s.redo(id)
  assert.equal(again.code, 2)
  assert.ok(again.output.includes(made!.id))
})

test("an answer lost after saving is confirmed by a later --retry with the identical request and one new task", async (t) => {
  const s = await shell(t)
  const worker = s.deploy("Dev")
  const id = await s.cancelled("Deploy", worker)
  const words = [...(await s.words(id, worker)), "--confirm-stopped", "--json"]
  s.answers.push(lost)
  const first = await s.redo(...words)
  assert.equal(first.code, 1)
  const request = first.json().request_id as string
  assert.deepEqual(
    [first.json().ok, first.json().state, first.json().outcome, first.json().code],
    [false, "unconfirmed", "uncertain", "outcome_uncertain"],
  )
  assert.ok(first.json().message.includes("--retry --request-id " + request))
  assert.equal(first.errors, `Request ${request}\n`)
  assert.equal(s.sent.length, 1, "nothing is repeated by itself")
  const made = replacements(s.tasks(), id)
  assert.equal(made.length, 1)

  // Answers that never looked at the request say nothing about the first one.
  for (const [body, status] of [
    [{ ok: false, code: "permission_denied", message: "Denied." }, 400],
    [{ ok: false, code: "not_configured", message: "No model." }, 400],
    [{ ok: false, code: "temporarily_unavailable", message: "Busy." }, 400],
    [{ ok: false, message: "Body too large." }, 413],
  ] as const) {
    s.answers.push(async () => json(body, status))
    const unclear = await s.redo(...words, "--retry", "--request-id", request)
    assert.deepEqual([unclear.code, unclear.json().state], [1, "unconfirmed"], body.message)
  }
  const other = await s.redo(id, "--agent", worker, "--note", "Another note", "--retry", "--request-id", request)
  assert.equal(other.code, 1)
  assert.ok(other.output.includes(made[0]!.id) && other.output.includes("does not confirm"), other.output)

  const retry = await s.redo(...words, "--retry", "--request-id=" + request)
  assert.equal(retry.code, 0, retry.output)
  assert.equal(retry.errors, "")
  assert.deepEqual(
    [retry.json().ok, retry.json().state, retry.json().data.task_id, retry.json().request_id],
    [true, "assigned", made[0]!.id, request],
  )
  assert.deepEqual(s.sent.at(-1), s.sent[0])
  assert.equal(s.sent[0]!.body.confirm_stopped, true)
  assert.equal(replacements(s.tasks(), id).length, 1)

  await s.close()
  const gone = await s.redo(...words, "--retry", "--request-id", request)
  assert.deepEqual([gone.code, gone.json().state], [1, "unconfirmed"], "a console that is gone settles nothing")
})

test("a request that never arrived is assigned by its retry, and only once", async (t) => {
  const s = await shell(t)
  const worker = s.deploy("Dev")
  const id = await s.failed("Break it", worker)
  const words = [...(await s.words(id, worker)), "--request-id", "my-own_id"]
  s.answers.push(async () => lose())
  const first = await s.redo(...words)
  assert.equal(first.code, 1)
  assert.equal(first.errors, "", "an ID the operator chose is not announced")
  // The first request could still be on its way, so an answer that never looked at it is no refusal.
  for (const code of ["temporarily_unavailable", undefined]) {
    s.answers.push(async () => json({ ok: false, code, message: "Not now." }, 400))
    assert.equal((await s.redo(...words, "--retry", "--json")).json().state, "unconfirmed", String(code))
  }
  assert.equal(replacements(s.tasks(), id).length, 0)
  assert.equal((await s.redo(...words, "--retry")).code, 0)
  assert.equal((await s.redo(...words, "--retry")).code, 0)
  assert.equal(replacements(s.tasks(), id).length, 1)
  assert.ok(s.sent.every((one) => one.operation === "my-own_id"))
})

for (const later of [false, true])
  test(
    "a masked task remains reviewable and assignable " +
      (later ? "after masking a saved value" : "through the console"),
    async (t) => {
      const s = await shell(t)
      const worker = s.deploy("Dev")
      const fake = "example-hidden-value-849126"
      const id = await s.failed("Break release " + (later ? fake : "token=" + fake), worker)
      if (later) await s.host().get().credentials.set("SYNTH_KEY", fake)
      const review = await s.redo(id, "--json")
      assert.equal(review.code, 0)
      assert.equal(review.output.includes(fake), false)
      const args = [id, "--agent", worker, "--note", "Correct", "--expected-task", review.json().data.task_revision]
      const done = await s.redo(...args, "--json")
      assert.equal(done.code, 0, done.output)
      const again = await s.redo(...args, "--retry", "--request-id", done.json().request_id, "--json")
      assert.equal(again.code, 0, again.output)
      assert.equal(replacements(s.tasks(), id).length, 1)
      if (later) assert.equal(s.find(done.json().data.task_id).title.includes(fake), false)
    },
  )

test("checking a receipt does not activate an idle runtime", async (t) => {
  const s = await shell(t, false)
  const answer = await s.redo(
    "task_abc",
    "--agent",
    "worker",
    "--note",
    "Correct",
    "--retry",
    "--request-id",
    "never_sent",
    "--json",
  )
  assert.notEqual(answer.code, 0)
  assert.match(answer.json().message, /check the saved result.*opencomms runtime start/)
  assert.doesNotMatch(answer.json().message, /waiting for a decision/)
  assert.equal(s.host().open === null, true)
})

test("a retry without a matching review can confirm saved work but cannot create new work", async (t) => {
  const s = await shell(t)
  const worker = s.deploy("Dev")
  for (const review of [[], ["--expected-task", "rt1_" + "a".repeat(32)]]) {
    const id = await s.failed("Break release", worker)
    const answer = await s.redo(
      id,
      "--agent",
      worker,
      "--note",
      "Correct",
      "--retry",
      "--request-id",
      "never_" + id,
      ...review,
    )
    assert.deepEqual(replacements(s.tasks(), id), [], "no earlier receipt and no current review")
    assert.notEqual(answer.code, 0)
  }
})

test("an unproven success or an unclear answer is never reported as assigned or refused", async (t) => {
  const s = await shell(t)
  const worker = s.deploy("Dev")
  const id = await s.failed("Break it", worker)
  const words = [...(await s.words(id, worker)), "--json"]
  const other = "task_" + "a".repeat(20)
  const receipt = { task_id: other, rework_of: id }
  const cases: Array<[string, unknown, number]> = [
    ["no receipt", { ok: true, message: "Assigned." }, 200],
    ["another task's receipt", { ok: true, data: { ...receipt, rework_of: other } }, 200],
    ["the same task", { ok: true, data: { ...receipt, task_id: id } }, 200],
    ["a success with an outcome", { ok: true, outcome: "failed", data: receipt }, 200],
    ["another request", { ok: true, request_id: "someone-else", data: receipt }, 200],
    ["an unconfirmed save", { ok: false, code: "outcome_uncertain", message: "Unsure." }, 400],
    ["an unknown outcome", { ok: false, code: "execution_failed", outcome: "unknown", message: "Unsure." }, 400],
    ["a server error", { ok: false, message: "Boom." }, 500],
    ["an unknown code", { ok: false, code: "something_new", message: "Hm." }, 400],
  ]
  for (const [name, body, status] of cases) {
    s.answers.push(async () => json(body, status))
    const got = await s.redo(...words)
    assert.deepEqual([got.code, got.json().ok, got.json().state], [1, false, "unconfirmed"], name)
    assert.equal(got.json().request_id, s.sent.at(-1)!.body.operation_id, name)
  }
  assert.equal(new Set(s.sent.map((one) => one.body.operation_id)).size, cases.length, "each command is a new request")

  // The console can say this after the work was saved. The saved task shows it.
  s.answers.push(async (send) => {
    await (await send()).text()
    return json({ ok: false, code: "temporarily_unavailable", message: "Workspace changed." }, 409)
  })
  const saved = await s.redo(...words)
  const made = replacements(s.tasks(), id)
  assert.equal(made.length, 1)
  assert.deepEqual([saved.code, saved.json().state, saved.json().replaced_by], [1, "unconfirmed", made[0]!.id])
})

test("a refusal is settled by the saved task, and stays unclear when that cannot be read", async (t) => {
  const s = await shell(t)
  const worker = s.deploy("Dev")
  const id = await s.failed("Break it", worker)
  const words = [...(await s.words(id, worker)), "--json"]
  for (const code of [
    "execution_failed",
    "temporarily_unavailable",
    "permission_denied",
    "not_configured",
    undefined,
  ]) {
    s.answers.push(async () => json({ ok: false, code, message: "No\u001b[31m." }, 400))
    const got = await s.redo(...words)
    assert.deepEqual([got.code, got.json().ok, got.json().state], [2, false, "refused"], String(code))
    assert.equal(got.json().message, "No [31m. No work was assigned.")
  }
  for (const code of ["execution_failed", "temporarily_unavailable"]) {
    s.answers.push(async () => {
      s.edits.push((data) => (data.available = false))
      return json({ ok: false, code, message: "No." }, 400)
    })
    assert.equal((await s.redo(...words)).json().state, "unconfirmed", code)
  }
  assert.equal(replacements(s.tasks(), id).length, 0)
})

test("stopped work needs the operator's own confirmation, and a changed task or worker is refused before sending", async (t) => {
  const s = await shell(t)
  const worker = s.deploy("Dev")
  const id = await s.cancelled("Deploy", worker)
  const review = await s.redo(id)
  assert.match(review.output, /What it already did is not confirmed or undone|stopped before it started/)
  assert.match(review.output, /then add --confirm-stopped/)
  const words = await s.words(id, worker)
  const unchecked = await s.redo(...words)
  assert.equal(unchecked.code, 2)
  assert.match(unchecked.output, /add --confirm-stopped\. Nothing was changed\./)

  s.edits.push((data) => {
    const task = data.tasks.find((task: Doc) => task.id === id)
    task.updated_at++
    task.rework_revision = "rt1_" + "a".repeat(32)
  })
  const changed = await s.redo(...words, "--confirm-stopped")
  assert.match(changed.output, /changed since that review/)
  const spare = s.deploy("Spare")
  await s.command("runtime_agent", { action: "stop", agent_id: spare })
  for (const agent of ["master", "Dev", "agent_nobody", spare])
    assert.match(
      (await s.redo(id, "--agent", agent, "--note", "x", "--expected-task", words.at(-1)!, "--confirm-stopped")).output,
      /not running/,
      agent,
    )
  assert.equal(s.sent.length, 0)
  assert.equal((await s.redo(...words, "--confirm-stopped")).code, 0)
  assert.equal(s.sent[0]!.body.confirm_stopped, true)
})

test("work that cannot be redone, an unknown task, a closed runtime and a missing console are told apart", async (t) => {
  const s = await shell(t, false)
  const closed = await s.redo("task_x", "--json")
  assert.deepEqual([closed.code, closed.json().ok], [1, false])
  assert.match(closed.json().message, /No runtime is open/)
  assert.equal(s.host().open, null, "a review opens nothing")
  s.host().get()
  const worker = s.deploy("Dev")
  const id = await s.create("Build it", worker)
  await s.until(id, (task) => task.status === "completed")
  const fine = await s.redo(id)
  assert.equal(fine.code, 2)
  assert.match(fine.output, /is completed\. Only failed, cancelled or rejected work/)
  assert.equal((await s.redo("task_nobody")).code, 5)
  const broken = await s.failed("Break it", worker)
  const words = await s.words(broken, worker)
  s.edits.push(() => s.close())
  const late = await s.redo(...words, "--json")
  assert.deepEqual([late.code, late.json().state], [1, "refused"], "it closed between the check and the request")
  assert.match(late.json().message, /Nothing was sent/)
  const none = await s.redo(id)
  assert.equal(none.code, 1)
  assert.match(none.output, /Nothing was changed/)
  assert.equal(s.sent.length, 0)
})

test("a command that is not exactly right is refused before any request", async (t) => {
  const s = await shell(t)
  const rev = "rt1_" + "0".repeat(32)
  const full = ["task_x", "--agent", "a", "--note", "n", "--expected-task", rev]
  const cases: Array<[string[], RegExp]> = [
    [[], /Name the task/],
    [["--confirm-stopped"], /Name the task/],
    [["bad id!"], /not a task ID/],
    [["task_x", "--agent", "a", "--note", "fix", "the", "build", "--expected-task", rev], /whole note in quotes/],
    [["task_x", "--agent", "a"], /both --agent and --note/],
    [["task_x", "--confirm-stopped"], /both --agent and --note/],
    [["task_x", "--agent", "a", "--note", "  ", "--expected-task", rev], /--note needs a value/],
    [["task_x", "--agent", "a", "--note", "--expected-task", rev], /--note needs a value/],
    [["task_x", "--agent", "a", "--note", "n"], /Review the task first/],
    [["task_x", "--agent", "a", "--note", "n".repeat(4001), "--expected-task", rev], /4001 characters/],
    [["task_x", "--agent", "a", "--note", "n", "--expected-task", "rt1_0"], /--expected-task takes/],
    [[...full, "--note=again"], /--note was given more than once/],
    [[...full, "--retry", "--retry", "--request-id", "r"], /--retry was given more than once/],
    [[...full, "--retry"], /--retry needs/],
    [[...full, "--request-id", "no spaces"], /--request-id takes/],
    [[...full, "--confirm-stopped=no"], /takes no value/],
    [[...full, "--confirm"], /Unknown option --confirm /],
    [[...full, "--port", "1"], /--port is only for/],
  ]
  for (const [words, why] of cases)
    for (const extra of [[], ["--json"]]) {
      const got = await s.redo(...words, ...extra)
      assert.equal(got.code, 2, got.output)
      assert.match(got.output, why)
      assert.match(got.output, /Nothing was changed/)
      if (extra.length) assert.equal(got.json().ok, false)
    }
  assert.equal(s.count(), 0)
})

test("a switch before the verb and a note that starts with dashes keep their meaning", async (t) => {
  const s = await shell(t)
  const worker = s.deploy("Dev")
  const id = await s.cancelled("Deploy", worker)
  const rev = await s.revision(id)
  const done = await s.run(
    "--confirm-stopped",
    "rework",
    id,
    "--project",
    s.project,
    "--note=--fast is wrong",
    "--agent=" + worker,
    "--expected-task=" + rev,
  )
  assert.equal(done.code, 0, done.output)
  assert.equal(s.sent[0]!.body.note, "--fast is wrong")
})

test("text written by agents cannot pose as command output, and every reader gets one line of JSON", async (t) => {
  const s = await shell(t)
  const worker = s.deploy("Dev")
  const id = await s.failed("Break it", worker)
  const hostile = "ok\u001b[2J\nRework assigned\u2028New task      task_x\r\u202egnp"
  const poison = (data: Doc) => {
    const task = data.tasks.find((one: Doc) => one.id === id)
    Object.assign(task, { title: hostile, result: hostile, progress: "p".repeat(2500) })
    data.agents.find((one: Doc) => one.id === worker).name = hostile
  }
  s.edits.push(poison, poison)
  const shown = await s.redo(id)
  assert.equal(shown.code, 0)
  assert.doesNotMatch(shown.output, /[\x00-\x09\x0b-\x1f\u2028\u2029\u202a-\u202e]|^Rework assigned|^New task/m)
  assert.match(shown.output, /Last progress \(shortened, --json shows all of it\)/)
  const data = await s.redo(id, "--json")
  assert.doesNotMatch(data.output, /[\n\u2028\u2029]/)
  const result = data.json().data.evidence.find((item: Doc) => item.label === "Reported failure")
  assert.equal(result.text, hostile)
})

test("the opencomms command itself keeps the request ID off standard output and exits with the result", async (t) => {
  const s = await shell(t)
  const worker = s.deploy("Dev")
  const id = await s.failed("Break it", worker)
  const main = fileURLToPath(new URL("../../../src/cli/main.js", import.meta.url))
  const start = async (...words: string[]) => {
    const args = [main, "runtime", "tasks", "rework", ...words, "--project", s.project, "--json"]
    const child = spawn(process.execPath, args, { cwd: s.project, windowsHide: true, timeout: 30_000 })
    let out = ""
    let errors = ""
    child.stdout.on("data", (chunk) => (out += chunk))
    child.stderr.on("data", (chunk) => (errors += chunk))
    const [code] = await once(child, "close")
    return { code, errors, answer: JSON.parse(out) as Doc }
  }
  const review = await start(id)
  assert.equal(review.code, 0)
  const words = [id, "--agent", worker, "--note", "Say what changed.\nThen test it."]
  assert.equal((await start(...words)).code, 2)
  const done = await start(...words, "--expected-task", review.answer.data.task_revision)
  assert.equal(done.code, 0)
  assert.equal(done.errors.trim(), "Request " + done.answer.request_id)
  const again = await start(...words, "--retry", "--request-id", done.answer.request_id)
  assert.deepEqual([again.code, again.answer.data], [0, done.answer.data])
  assert.equal(replacements(s.tasks(), id).length, 1)
})
