/** Real temporary journals. No provider process or user console is required. */
import assert from "node:assert/strict"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { setTaskDeps, taskRecover, taskShow } from "../../../src/cli/tasks.js"
import { exposeConsoleKey } from "../../../src/gui/access.js"
import { startGuiServer } from "../../../src/gui/server.js"
import { dispatchBridgeCommand } from "../../../src/orchestrator/bridge.js"
import { taskReceipt } from "../../../src/orchestrator/task-board.js"
import { openCoordinator, type Fields } from "../../../src/tui/backend.js"
import { TuiController } from "../../../src/tui/controller.js"
import { render } from "../../../src/tui/screen.js"
import { dispatchFixture, ok, type Receipt } from "./dispatch-fixture.js"

function profile(t: TestContext, project: string) {
  const { OPENCOMMS_ORCH_API_PORT, OPENCOMMS_CONFIG_DIR } = process.env
  process.env.OPENCOMMS_CONFIG_DIR = join(project, "console-prefs")
  t.after(() => {
    for (const [key, value] of Object.entries({ OPENCOMMS_ORCH_API_PORT, OPENCOMMS_CONFIG_DIR })) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
}

for (const phase of ["reserved", "before", "published"] as const) {
  const decision = phase === "published" ? "confirm_queued" : "cancel_unpublished"
  test("CLI and native bridge share one initial assignment decision after " + phase, async (t) => {
    const f = await dispatchFixture(t, phase, phase === "before")
    const snapshot = f.queue.load()
    const project = f.deps.projectDir
    const body = f.decision(decision)
    profile(t, project)
    const server = await startGuiServer({ projectDir: project, hostname: "127.0.0.1", port: 0 })
    t.after(() => server.close())
    process.env.OPENCOMMS_ORCH_API_PORT = String(server.port)
    const key = exposeConsoleKey(server.port, server.token)
    t.after(() => key.close())
    const flags = ["--project", project, "--json"]
    const details = await taskShow([f.id, ...flags])
    assert.equal(details.code, 0, details.output)
    const data = JSON.parse(details.output).data
    assert.equal(data.dispatch_recovery.dispatch_id, body.dispatch_id)
    assert.equal(data.dispatch_recovery[decision].allowed, true, data.dispatch_recovery[decision].reason)
    assert.doesNotMatch(details.output, /dispatch_checkpoint|assignment_digest|before_revision|staged_digest/)
    const surface = { ...server.bridgeDeps()!, getCoreDeps: server.bridgeDeps, write() {}, error() {} }
    const native = (extra: Fields = {}) =>
      dispatchBridgeCommand(surface, {
        id: "dispatch-review",
        cmd: "task_recover",
        args: { ...body, task_id: f.id, ...extra },
      })
    const cli = (revision = body.expected_revision) =>
      taskRecover([
        f.id,
        "--dispatch-id",
        body.dispatch_id,
        "--revision",
        String(revision),
        "--decision",
        decision,
        "--confirm",
        ...flags,
      ])
    assert.equal((await native({ actor_id: "peer" })).ok, false)
    assert.equal((await native({ confirm: false })).ok, false)
    assert.equal((await native({ handoff_request_id: "wrong-operation" })).ok, false)
    assert.notEqual((await cli(body.expected_revision + 1)).code, 0)
    assert.deepEqual(f.read(), f.original)
    const invoke = async () => {
      const reply = await cli()
      assert.equal(reply.code, 0, reply.output)
      return ok<Receipt>(JSON.parse(reply.output))
    }
    const first = phase === "published" ? ok<Receipt>(await native()) : await invoke()
    const replay = phase === "published" ? await invoke() : ok<Receipt>(await native())
    assert.equal(first.replayed, false)
    assert.equal(replay.replayed, true)
    assert.deepEqual(first.resolution, replay.resolution)
    assert.equal(first.resolution.decision, decision)
    assert.equal(first.resolution.dispatch_id, body.dispatch_id)
    assert.equal(first.resolution.revision, body.expected_revision + 1)
    assert.equal(f.read().revision, first.resolution.revision)
    assert.equal(f.journal.load().events.filter((e) => e.type === "task_dispatch_recovered").length, 1)
    assert.deepEqual(f.queue.load(), snapshot)
    assert.equal(f.sends(), phase === "reserved" ? 0 : 1)
    assert.equal(f.detail().dispatch_recovery, null)
  })

  test("TUI inspects and confirms the exact " + phase + " dispatch through its local coordinator", async (t) => {
    const f = await dispatchFixture(t, phase)
    const snapshot = f.queue.load()
    profile(t, f.deps.projectDir)
    const expected = f.decision(decision)
    const backend = await openCoordinator(f.deps.projectDir)
    t.after(() => backend.close())
    const calls: Fields[] = []
    const model = new TuiController({
      ...backend,
      async call(cmd, args = {}) {
        const result = await backend.call(cmd, args)
        if (cmd !== "task_recover") return result
        calls.push(args)
        assert.ok(result.ok, result.message)
        if (phase === "before")
          return { ...result, data: { ...(result.data as Fields), dispatch_id: "dsp_" + "a".repeat(32) } }
        return result
      },
    })
    const press = async (...keys: string[]) => {
      for (const name of keys)
        await model.key(
          name.startsWith("@")
            ? { character: name.slice(1) }
            : { name, character: name.length === 1 ? name : undefined },
        )
    }
    const frame = () => render(model, 142, 44, false).join("\n")
    const label = decision === "confirm_queued" ? "confirm queued assignment" : "cancel unpublished assignment"
    await press("4", "i", "tab")
    assert.match(frame(), /Interrupted initial assignment/)
    assert.ok(frame().includes(expected.dispatch_id), frame())
    await press("escape", "a", "@" + label, "return")
    assert.ok(frame().includes(expected.dispatch_id), frame())
    await press("@yes", "return")
    assert.equal(calls.length, 0)
    await press("@recover", "return")
    assert.deepEqual(calls, [{ ...expected, task_id: f.id }])
    assert.equal(f.read().dispatch_resolution?.decision, decision)
    assert.deepEqual(f.queue.load(), snapshot)
    if (phase === "before") assert.match(frame(), /Assignment recovery unconfirmed/)
    else assert.doesNotMatch(frame(), /unconfirmed|Operation failed/)
  })
}

test("dispatch selector rejects ambiguous operations before I/O and treats incomplete receipts as uncertain", async (t) => {
  const f = await dispatchFixture(t, "published")
  const body = f.decision("confirm_queued")
  const args = [
    f.id,
    "--dispatch-id",
    body.dispatch_id,
    "--revision",
    String(body.expected_revision),
    "--decision",
    body.decision,
    "--json",
    "--confirm",
  ]
  const receipt = ok<Receipt>(await f.api.recoverTask(f.id, body))
  const packet = taskReceipt({
    ok: true,
    message: "ok",
    data: { ...receipt, task: { ...receipt.task, description: "x".repeat(2_600_000) } },
  })
  const compact = ok<Receipt & { truncated: boolean }>(packet)
  assert.equal(compact.truncated, true)
  assert.deepEqual(compact.resolution, receipt.resolution)
  assert.ok(JSON.stringify(packet).length < 2048)
  let calls = 0
  let reply: unknown = packet
  setTaskDeps({
    fetch: async (_url, init) => {
      calls++
      assert.deepEqual(JSON.parse(String(init?.body)), body)
      return new Response(JSON.stringify(reply))
    },
  })
  t.after(() => setTaskDeps(null))
  for (const invalid of [
    args.slice(0, -1),
    [...args, "--handoff-request", "other"],
    [...args, "--dispatch-id", body.dispatch_id],
    args.map((a) => (a === body.dispatch_id ? f.original.message_id! : a)),
    args.map((a) => (a === body.decision ? "restore_previous" : a)),
  ])
    assert.equal((await taskRecover(invalid)).code, 2)
  assert.equal(calls, 0)
  assert.equal((await taskRecover(args)).code, 0)
  for (const invalid of [
    { ...compact, replayed: undefined },
    { ...compact, task_id: "tsk_" + "a".repeat(24) },
    { ...compact, resolution: { ...compact.resolution, decision: "cancel_unpublished" } },
    { ...compact, resolution: { ...compact.resolution, revision: body.expected_revision } },
  ]) {
    reply = { ...packet, data: invalid }
    const denied = await taskRecover(args)
    assert.notEqual(denied.code, 0)
    assert.equal(JSON.parse(denied.output).outcome, "uncertain")
  }
  assert.equal(calls, 5)
})
