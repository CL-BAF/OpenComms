/**
 * The native and project emergency-stop boundary (OC21-A09: R04, O1, U7, X06).
 *
 * Fixtures are inert. Provider calls are counted, the file the agent asks to
 * read holds a marker string that must never reach a transcript after a stop,
 * and nothing outside the disposable folders is touched.
 */
import assert from "node:assert/strict"
import type { ChildProcess } from "node:child_process"
import { randomUUID } from "node:crypto"
import { channel } from "node:diagnostics_channel"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { startGuiServer } from "../../../src/gui/server.js"
import { dispatchBridgeCommand } from "../../../src/orchestrator/bridge.js"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import { RuntimeHost } from "../../../src/runtime/host.js"
import { handleRuntimeCommand } from "../../../src/runtime/operations.js"
import { NativeRuntime, RuntimeError, type RuntimeDeps } from "../../../src/runtime/runtime.js"
import { defaultSettings, saveSettings, validSettings } from "../../../src/runtime/settings.js"
import { FakeProvider, finishChunk, sse, textChunk } from "./fake-provider.js"
import type { InferenceRequest } from "../../../src/runtime/providers/types.js"
import { ScriptedAdapter, type Script } from "./scripted-provider.js"

const MARKER = "SAMPLE-TEXT-MUST-NOT-LEAK"

function project(t: TestContext, withSample = true): string {
  const root = mkdtempSync(join(tmpdir(), "oc-stop-"))
  const dir = join(root, "project")
  mkdirSync(dir)
  if (withSample) writeFileSync(join(dir, "sample.txt"), MARKER)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return dir
}

function settings(patch: (s: ReturnType<typeof defaultSettings>) => void = () => undefined) {
  const s = defaultSettings()
  s.providers = [
    {
      id: "fake",
      kind: "openai-compatible",
      base_url: "http://127.0.0.1:9/v1",
      credential: { source: "none" },
      default_model: "scripted-model",
    },
  ]
  s.master.provider = "fake"
  s.master.model = "scripted-model"
  patch(s)
  return validSettings(s)
}

/** One runtime on a scripted provider; `projectStop` stands in for the persisted project stop. */
function makeRuntime(
  dir: string,
  script: Script,
  options: { projectStop?: { value: boolean }; patch?: (s: ReturnType<typeof defaultSettings>) => void } = {},
  extra: Partial<RuntimeDeps> = {},
) {
  const adapter = new ScriptedAdapter(script)
  const loaded = settings(options.patch)
  const runtime = new NativeRuntime({
    projectDir: dir,
    loadSettings: () => loaded,
    saveSettings: (next) => next,
    credentials: new CredentialStore(new MemoryBackend(), {}),
    adapterFor: () => adapter,
    ...(options.projectStop ? { isEmergencyStopped: () => options.projectStop!.value } : {}),
    ...extra,
  })
  return { runtime, adapter }
}

async function waitFor(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() > until) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const settle = (ms = 80) => new Promise((resolve) => setTimeout(resolve, ms))

/** The task dispatch every worker receives carries this phrase; the master never sees it. */
const WORKER_PHRASE = "Report with report_task"
const isWorker = (request: InferenceRequest) => request.messages.some((m) => m.content.includes(WORKER_PHRASE))
const workerCalls = (adapter: ScriptedAdapter) => adapter.requests.filter(isWorker).length

const isWorkerBody = (body: unknown) => JSON.stringify(body).includes(WORKER_PHRASE)
const workerRequests = (provider: FakeProvider) => provider.requests.filter((r) => isWorkerBody(r.body)).length

/** Answer by caller: the worker reads sample.txt on its first call, then finishes; the master only acknowledges. */
function answerByCaller(provider: FakeProvider, later: string): void {
  const readCall = sse([
    {
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "call_1",
                type: "function",
                function: { name: "read_file", arguments: JSON.stringify({ path: "sample.txt" }) },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    },
    finishChunk("tool_calls"),
  ])
  const text = (content: string) => sse([textChunk(content), finishChunk("stop")])
  const dynamic: Parameters<FakeProvider["queue"]>[0] = (req, res) => {
    if (!isWorkerBody(req.body)) return text("Noted.")(req, res)
    return workerRequests(provider) === 1 ? readCall(req, res) : text(later)(req, res)
  }
  provider.queue(...Array.from({ length: 60 }, () => dynamic))
}

/** A worker that asks to read sample.txt, then reports what it saw. The master only acknowledges. */
const reader: Script = (request) => {
  if (!isWorker(request)) return { text: "Noted." }
  const last = request.messages.at(-1)
  if (last?.role === "tool") return { text: "Done." }
  return { calls: [{ name: "read_file", args: { path: "sample.txt" } }] }
}

function deployWorker(runtime: NativeRuntime, supervised = true): string {
  return runtime.deploy("user", {
    name: "W",
    template: "general",
    ...(supervised ? { execution_mode: "supervised" } : {}),
  }).id
}

function giveWork(runtime: NativeRuntime, worker: string): void {
  runtime.createTask("user", {
    title: "read it",
    description: "Read sample.txt",
    criteria: [],
    priority: "normal",
    depends_on: [],
    assign_to: worker,
  })
}

const transcriptText = (runtime: NativeRuntime, id: string) => JSON.stringify(runtime.transcript(id))
const pending = (runtime: NativeRuntime) => runtime.permissions.pendingRequests()
const snap = (runtime: NativeRuntime) =>
  runtime.snapshot() as {
    emergency_stopped: boolean
    project_stop: boolean
    runtime_stop: { active: boolean; agent_ids: string[]; durable: boolean; unsettled: string[]; at: number | null }
    agents: Array<{ id: string; status: string }>
  }
const busy = (error: unknown) => error instanceof RuntimeError && error.code === "busy"

/** Bring a worker to a pending read request. */
async function toPendingRequest(runtime: NativeRuntime, adapter: ScriptedAdapter) {
  const worker = deployWorker(runtime)
  runtime.start()
  giveWork(runtime, worker)
  await waitFor(() => pending(runtime).length === 1, "the permission request")
  assert.equal(workerCalls(adapter), 1)
  return worker
}

test("control: an approved read runs, and a denied read never does", async (t) => {
  for (const decision of ["once", "deny"] as const) {
    const dir = project(t)
    const { runtime, adapter } = makeRuntime(dir, reader)
    const worker = await toPendingRequest(runtime, adapter)
    runtime.decidePermission(pending(runtime)[0]!.id, decision, {})
    await waitFor(() => workerCalls(adapter) === 2, "the follow-up turn")
    const read = transcriptText(runtime, worker).includes(MARKER)
    assert.equal(read, decision === "once", decision === "once" ? "the approved read ran" : "the denied read did not")
    await runtime.close()
  }
})

for (const kind of ["runtime", "project"] as const)
  test(kind + " stop still interrupts the worker when the permission audit cannot be written", async (t) => {
    const dir = project(t)
    const { runtime, adapter } = makeRuntime(dir, reader)
    const worker = await toPendingRequest(runtime, adapter)
    const extra = runtime.permissions.request(
      { id: worker, name: "W", profile: "standard", execution_mode: "supervised" },
      "read_file",
      "read",
      { operation: "read_file", scope: "sample.txt", resources: ["sample.txt"], summary: "Read." },
      { path: "sample.txt" },
      "",
    )
    const store = runtime.permissions as unknown as { auditFile: string }
    const file = store.auditFile
    store.auditFile = dir
    const outcome = kind === "runtime" ? runtime.emergencyStop() : runtime.stopProject()
    store.auditFile = file
    assert.equal(outcome.cancelled_requests, 2)
    assert.ok(outcome.in_flight.includes(worker))
    assert.equal(pending(runtime).length, 0)
    assert.deepEqual(await extra.decision, { allowed: false, kind: "cancelled" })
    assert.equal(snap(runtime).emergency_stopped, true)
    assert.match(JSON.stringify(runtime.snapshot()), /Permission record incomplete/)
    assert.doesNotMatch(JSON.stringify(runtime.snapshot()), /EISDIR|EPERM|EACCES/)
    await settle()
    assert.equal(workerCalls(adapter), 1)
    assert.ok(!transcriptText(runtime, worker).includes(MARKER))
    if (kind === "runtime") {
      assert.equal(snap(runtime).runtime_stop.durable, true)
      await runtime.close()
      const next = makeRuntime(dir, reader)
      assert.equal(snap(next.runtime).runtime_stop.active, true)
      assert.equal(pending(next.runtime).length, 0)
      await next.runtime.close()
    } else await runtime.close()
  })

// Suppress only the close receipt from this fixture's shell. It still receives
// the real cancellation signal, and exits even if that signal was ineffective.
for (const action of ["stop", "restart", "emergency_stop", "project"] as const)
  test(action + " reports a command whose exit cannot be confirmed", async (t) => {
    const dir = project(t)
    writeFileSync(
      join(dir, "short.cjs"),
      "require('node:fs').writeFileSync('ready.txt','ready'); setTimeout(()=>{},4000)",
    )
    const windows = process.platform === "win32"
    const command =
      (windows ? "& " : "") + "'" + process.execPath.replaceAll("'", windows ? "''" : "'\\''") + "' ./short.cjs"
    const adapter = new ScriptedAdapter((request) =>
      isWorker(request) && request.messages.at(-1)?.role !== "tool"
        ? { calls: [{ name: "run_command", args: { command } }] }
        : { text: "done" },
    )
    const host = new RuntimeHost({
      deps: {
        loadSettings: () => settings(),
        saveSettings: (next) => next,
        credentials: new CredentialStore(new MemoryBackend(), {}),
        adapterFor: () => adapter,
      },
    })
    await host.select(dir)
    const runtime = host.get()
    try {
      const worker = runtime.deploy("user", {
        template: "developer",
        name: "Worker",
        tools: ["run_command"],
        execution_mode: "supervised",
      }).id
      giveWork(runtime, worker)
      await waitFor(() => pending(runtime).length === 1, "one command approval")
      const children: ChildProcess[] = []
      const events = channel("child_process")
      const observe = (data: unknown) => {
        const child = (data as { process: ChildProcess }).process
        children.push(child)
      }
      events.subscribe(observe)
      try {
        runtime.decidePermission(pending(runtime)[0]!.id, "once", {})
        await waitFor(() => existsSync(join(dir, "ready.txt")), "launched shell", 15000)
      } finally {
        events.unsubscribe(observe)
      }
      const child = children.find((c) => /[/\\](?:powershell\.exe|sh)$/i.test(c.spawnfile))
      assert.ok(child)
      const emit = child.emit.bind(child) as (event: string, ...args: unknown[]) => boolean
      let missed = false
      t.mock.method(child, "emit", (event: string, ...args: unknown[]) => {
        if (event !== "close") return emit(event, ...args)
        missed = true
        return true
      })
      const control = (kind: string) => handleRuntimeCommand(host, "runtime_agent", { action: kind, agent_id: worker })
      if (action === "stop" || action === "restart") {
        const response = await control(action)
        assert.equal(response.code, "outcome_uncertain", JSON.stringify(response))
        assert.equal(response.ok, false)
        assert.match(response.message, /command.*exit|exit.*command/i)
        assert.equal((response.data as { command_exit_unconfirmed: boolean }).command_exit_unconfirmed, true)
      } else {
        const status =
          action === "project"
            ? host.stopProject()
            : (await handleRuntimeCommand(host, "runtime_control", { action })).data
        assert.deepEqual((status as { command_exit_pending: string[] }).command_exit_pending, [worker])
        assert.ok(runtime.runner(worker)?.busy, "emergency controls do not wait for the command")
      }
      await waitFor(() => !runtime.runner(worker)?.busy, "bounded wait", 3000)
      assert.equal(missed, true)
      const view = runtime.snapshot() as { notifications: Array<{ title: string; detail: string; agent_id: string }> }
      const warnings = view.notifications.filter((n) => n.agent_id === worker && n.title === "Command exit unconfirmed")
      assert.equal(warnings.length, 1)
      assert.doesNotMatch(warnings[0]!.detail, /short\.cjs/)
      assert.equal(workerCalls(adapter), 1, "no second call on an unresolved exit")
      assert.equal(savedControl(dir, worker).status, action === "stop" ? "terminated" : "paused")
      if (action === "project") host.resumeProject()
      await host.close()
      if (action !== "stop") {
        const reopened = host.get()
        assert.equal(snap(reopened).agents.find((a) => a.id === worker)?.status, "paused")
        assert.throws(() => reopened.setPaused("master", worker, false), /operator/i)
        assert.equal((await control("restart")).ok, false)
        assert.equal((await control("resume")).ok, true)
        assert.equal((await control("restart")).ok, true)
      }
    } finally {
      await host.close()
    }
  })

test("the worker sees a failing test and records one failed command", async (t) => {
  const dir = project(t)
  writeFileSync(
    join(dir, "check.cjs"),
    "require('node:test')('fails locally', () => { throw Error('sample failure') })",
  )
  const windows = process.platform === "win32"
  // The parent Node test runner otherwise suppresses nested test execution.
  const launch = windows
    ? "Remove-Item Env:NODE_TEST_CONTEXT -ErrorAction SilentlyContinue; & "
    : "unset NODE_TEST_CONTEXT; "
  const command = launch + "'" + process.execPath.replaceAll("'", windows ? "''" : "'\\''") + "' --test ./check.cjs"
  const { runtime, adapter } = makeRuntime(dir, (request) => {
    if (!isWorker(request) || request.messages.at(-1)?.role === "tool") return { text: "done" }
    return { calls: [{ name: "run_command", args: { command } }] }
  })
  try {
    const worker = runtime.deploy("user", {
      template: "developer",
      name: "Worker",
      tools: ["run_command"],
      execution_mode: "supervised",
    }).id
    runtime.start()
    giveWork(runtime, worker)
    await waitFor(() => pending(runtime).length === 1, "the test command")
    assert.equal(pending(runtime)[0]!.tool, "run_command")
    runtime.decidePermission(pending(runtime)[0]!.id, "once", {})
    await waitFor(() => workerCalls(adapter) === 2, "the test result", 15000)
    const result = adapter.requests.filter(isWorker)[1]!.messages.at(-1)!
    assert.equal(result.role, "tool")
    assert.match(result.content, /exit code 1\b[\s\S]*sample failure/)
    assert.equal(runtime.runner(worker)!.agent.usage.tool_failures, 1)
  } finally {
    await runtime.close()
  }
})

for (const action of ["emergency stop", "worker stop", "restart", "project stop"]) {
  test(action + " interrupts an approved command and its nested process", async (t) => {
    const dir = project(t)
    const ready = join(dir, "child-ready.txt")
    const late = join(dir, "child-finished.txt")
    writeFileSync(
      join(dir, "fixture.cjs"),
      "const fs=require('node:fs');fs.writeFileSync(__dirname+'/child-ready.txt','ready');setTimeout(()=>fs.writeFileSync(__dirname+'/child-finished.txt','late'),1800)",
    )
    const windows = process.platform === "win32"
    const command =
      (windows ? "& " : "") + "'" + process.execPath.replaceAll("'", windows ? "''" : "'\\''") + "' ./fixture.cjs"
    let asked = false
    const { runtime, adapter } = makeRuntime(dir, (request) => {
      if (!isWorker(request)) return { text: "noted" }
      if (asked) return { text: "done" }
      asked = true
      return { calls: [{ name: "run_command", args: { command } }] }
    })
    t.after(() => runtime.close())
    const worker = runtime.deploy("user", {
      template: "developer",
      name: "Worker",
      tools: ["run_command"],
      execution_mode: "supervised",
    }).id
    runtime.start()
    giveWork(runtime, worker)
    await waitFor(() => pending(runtime).length === 1, "one command approval")
    assert.equal(existsSync(ready), false)
    assert.equal(pending(runtime)[0]!.tool, "run_command")
    runtime.decidePermission(pending(runtime)[0]!.id, "once", {})
    await waitFor(() => existsSync(ready), "the approved child process", 10000)
    const start = Date.now()
    if (action === "emergency stop") assert.ok(runtime.emergencyStop().in_flight.includes(worker))
    if (action === "project stop") assert.ok(runtime.stopProject().in_flight.includes(worker))
    if (action === "worker stop") await runtime.terminate(worker, "test completed")
    if (action === "restart") await runtime.restart(worker)
    await waitFor(() => !runtime.runner(worker)?.busy, "released command", 3500)
    const elapsed = Date.now() - start
    await settle(Math.max(0, 2100 - elapsed))
    assert.equal(existsSync(late), false)
    assert.ok(elapsed < 1600, "the particular command took " + elapsed + "ms to stop")
    assert.equal(workerCalls(adapter), 1)
    if (action === "emergency stop") assert.equal(snap(runtime).agents.find((a) => a.id === worker)?.status, "paused")
    if (action === "worker stop") assert.equal(runtime.runner(worker), undefined)
  })
}

test("all workers are fenced before an emergency stop announces its first pause", async (t) => {
  const dir = project(t)
  const { runtime, adapter } = makeRuntime(dir, reader)
  const worker = await toPendingRequest(runtime, adapter)
  const id = pending(runtime)[0]!.id
  let answer: string | null | undefined
  const off = runtime.subscribe((event) => {
    if (event.type === "agent_status" && answer === undefined) answer = runtime.permissions.decide(id, "once")
  })
  const outcome = runtime.emergencyStop()
  off()
  assert.ok(answer, "An announcement must not let another client answer the next request as the stop starts.")
  assert.equal(outcome.cancelled_requests, 1)
  assert.equal(snap(runtime).runtime_stop.durable, true)
  assert.ok(!transcriptText(runtime, worker).includes(MARKER))
  await runtime.close()
})

test("a runtime stop cancels the waiting request, refuses a late approval and reads nothing", async (t) => {
  const dir = project(t)
  const { runtime, adapter } = makeRuntime(dir, reader)
  const worker = await toPendingRequest(runtime, adapter)
  const requestId = pending(runtime)[0]!.id
  const started = performance.now()
  const outcome = runtime.emergencyStop()
  assert.ok(performance.now() - started < 500, "the stop was acknowledged promptly")
  assert.deepEqual(outcome.paused.sort(), [...outcome.paused].sort())
  assert.ok(outcome.paused.includes(worker))
  assert.equal(outcome.cancelled_requests, 1)
  assert.equal(outcome.durable, true)
  assert.equal(pending(runtime).length, 0)
  assert.throws(() => runtime.decidePermission(requestId, "once", {}), RuntimeError)
  const total = adapter.requests.length
  await settle()
  assert.equal(workerCalls(adapter), 1, "no further worker inference")
  assert.equal(adapter.requests.length, total, "no inference of any kind after the stop")
  assert.ok(!transcriptText(runtime, worker).includes(MARKER), "the file was never read")
  const view = snap(runtime)
  assert.equal(view.emergency_stopped, true)
  assert.equal(view.project_stop, false, "a runtime stop is not a project stop")
  assert.equal(view.runtime_stop.active, true)
  assert.ok(view.runtime_stop.agent_ids.includes(worker))
  await runtime.close()
})

test("a project stop cancels the waiting request, refuses a late approval and reads nothing", async (t) => {
  const dir = project(t)
  const { runtime, adapter } = makeRuntime(dir, reader)
  const worker = await toPendingRequest(runtime, adapter)
  const requestId = pending(runtime)[0]!.id
  const outcome = runtime.stopProject()
  assert.equal(outcome.cancelled_requests, 1)
  assert.equal(pending(runtime).length, 0)
  assert.throws(() => runtime.decidePermission(requestId, "once", {}), RuntimeError)
  const total = adapter.requests.length
  await settle()
  assert.equal(workerCalls(adapter), 1)
  assert.equal(adapter.requests.length, total, "no inference of any kind after the stop")
  assert.ok(!transcriptText(runtime, worker).includes(MARKER))
  const view = snap(runtime)
  assert.equal(view.project_stop, true)
  assert.equal(view.emergency_stopped, true)
  assert.equal(view.runtime_stop.active, false, "the project stop leaves the runtime record alone")
  await runtime.close()
})

test("an approval decided before a stop cannot run after the stop and a resume (stale epoch)", async (t) => {
  const dir = project(t)
  const flag = { value: false }
  // The decision wakes the agent asynchronously; stop and resume before it can run its tool.
  const { runtime, adapter } = makeRuntime(dir, reader, { projectStop: flag })
  const worker = await toPendingRequest(runtime, adapter)
  runtime.decidePermission(pending(runtime)[0]!.id, "once", {})
  runtime.stopProject()
  runtime.resumeProject()
  await settle(150)
  assert.ok(!transcriptText(runtime, worker).includes(MARKER), "the pre-stop approval did not authorise a read")
  await runtime.close()
})

test("grants are refused while a stop is in force; a deny rule still works; all return after resume", async (t) => {
  const dir = project(t)
  const { runtime } = makeRuntime(dir, () => ({ text: "ok" }))
  runtime.stopProject()
  assert.throws(() => runtime.permissions.addRule({ agent: "*", tool: "read_file", scope: "*", effect: "allow" }))
  assert.doesNotThrow(() => runtime.permissions.addRule({ agent: "*", tool: "write_file", scope: "*", effect: "deny" }))
  runtime.resumeProject()
  assert.doesNotThrow(() => runtime.permissions.addRule({ agent: "*", tool: "read_file", scope: "*", effect: "allow" }))
  await runtime.close()
})

test("new admissions are refused while stopped: chat, deploy, assignment and verification", async (t) => {
  const dir = project(t)
  const { runtime } = makeRuntime(dir, () => ({ text: "ok" }))
  const worker = deployWorker(runtime, false)
  runtime.stopProject()
  assert.throws(() => runtime.chat("hello"), busy)
  assert.throws(() => runtime.deploy("user", { name: "X", template: "general" }), busy)
  assert.throws(
    () =>
      runtime.createTask("user", {
        title: "t",
        description: "t",
        criteria: [],
        priority: "normal",
        depends_on: [],
        assign_to: worker,
      }),
    busy,
  )
  assert.throws(() => runtime.assignTask("user", "task_missing", worker, ""), RuntimeError)
  const before = (runtime.snapshot().messages as unknown[]).length
  runtime.resumeProject()
  assert.doesNotThrow(() => runtime.chat("hello"))
  assert.ok((runtime.snapshot().messages as unknown[]).length > before)
  await runtime.close()
})

test("a queued admission never starts inference after a stop", async (t) => {
  const dir = project(t)
  // One slot: the first worker holds it with a hanging model call; the second waits behind it.
  const { runtime, adapter } = makeRuntime(
    dir,
    (request) => (isWorker(request) ? { hang: true } : { text: "Noted." }),
    {
      patch: (s) => {
        s.runtime.max_concurrent_turns = 1
      },
    },
  )
  const first = deployWorker(runtime, false)
  const second = runtime.deploy("user", { name: "B", template: "general" }).id
  runtime.start()
  giveWork(runtime, first)
  await waitFor(() => workerCalls(adapter) === 1, "the first model call")
  giveWork(runtime, second)
  await settle(100)
  assert.equal(workerCalls(adapter), 1, "the second worker is queued behind the slot")
  const outcome = runtime.emergencyStop()
  assert.ok(outcome.in_flight.length >= 1, "the running call is reported as in flight")
  await waitFor(() => snap(runtime).runtime_stop.unsettled.length === 0, "in-flight work to settle")
  await settle(100)
  assert.equal(workerCalls(adapter), 1, "the queued worker never reached the provider")
  await runtime.close()
})

test("an in-flight model call is cancelled by a project stop and no new call follows", async (t) => {
  const dir = project(t)
  const { runtime, adapter } = makeRuntime(dir, (request) => (isWorker(request) ? { hang: true } : { text: "Noted." }))
  const worker = deployWorker(runtime, false)
  runtime.start()
  giveWork(runtime, worker)
  await waitFor(() => workerCalls(adapter) === 1, "the model call")
  const outcome = runtime.stopProject()
  assert.ok(outcome.in_flight.includes(worker))
  await waitFor(
    () =>
      !runtime.snapshot().agents ||
      (runtime.snapshot().agents as Array<{ status: string }>).every((a) => a.status !== "running"),
    "the call to end",
  )
  await settle(100)
  assert.equal(workerCalls(adapter), 1, "no retry or follow-up after the cancel")
  await runtime.close()
})

test("repeating a stop changes nothing further and keeps one record", async (t) => {
  const dir = project(t)
  const { runtime } = makeRuntime(dir, () => ({ text: "ok" }))
  const worker = deployWorker(runtime, false)
  const first = runtime.emergencyStop()
  const at = snap(runtime).runtime_stop.at
  const second = runtime.emergencyStop()
  assert.ok(first.paused.includes(worker))
  assert.deepEqual(second.paused, [], "nothing new was paused")
  assert.ok(second.already_paused.includes(worker))
  assert.equal(snap(runtime).runtime_stop.at, at)
  assert.equal(second.durable, true)
  await runtime.close()
})

test("a runtime stop survives close and reopen, starts nothing, and clears agent by agent", async (t) => {
  const dir = project(t)
  const first = makeRuntime(dir, reader)
  const a = deployWorker(first.runtime, false)
  const b = first.runtime.deploy("user", { name: "B", template: "general" }).id
  giveWork(first.runtime, a) // queued work that must not run after the reopen
  first.runtime.emergencyStop()
  await first.runtime.close()

  const second = makeRuntime(dir, reader)
  second.runtime.start()
  await settle(150)
  assert.equal(second.adapter.requests.length, 0, "opening a stopped runtime starts nothing")
  const view = snap(second.runtime)
  assert.equal(view.runtime_stop.active, true)
  assert.deepEqual(
    [...view.runtime_stop.agent_ids].sort(),
    [a, b, "master"].filter((id) => view.runtime_stop.agent_ids.includes(id)).sort(),
  )
  assert.equal(view.runtime_stop.durable, true)
  assert.ok(view.agents.filter((x) => [a, b].includes(x.id)).every((x) => x.status === "paused"))

  // Deployment is refused until the stop is over; resuming one agent leaves the others paused.
  assert.throws(() => second.runtime.deploy("user", { name: "C", template: "general" }), busy)
  second.runtime.setPaused("user", b, false)
  assert.ok(!snap(second.runtime).runtime_stop.agent_ids.includes(b))
  assert.equal(snap(second.runtime).agents.find((x) => x.id === a)!.status, "paused", "the others stay paused")
  for (const id of snap(second.runtime).runtime_stop.agent_ids) second.runtime.setPaused("user", id, false)
  assert.equal(snap(second.runtime).runtime_stop.active, false)
  assert.doesNotThrow(() => second.runtime.deploy("user", { name: "C", template: "general" }))
  await second.runtime.close()

  const third = makeRuntime(dir, reader)
  assert.equal(snap(third.runtime).runtime_stop.active, false, "the cleared stop stays cleared across a reopen")
  await third.runtime.close()
})

test("an intentional pause is kept: it is not part of the stop and stays after the stop ends", async (t) => {
  const dir = project(t)
  const { runtime } = makeRuntime(dir, () => ({ text: "ok" }))
  const kept = deployWorker(runtime, false)
  const other = runtime.deploy("user", { name: "O", template: "general" }).id
  runtime.setPaused("user", kept, true) // the operator paused this one on purpose
  runtime.emergencyStop()
  assert.ok(!snap(runtime).runtime_stop.agent_ids.includes(kept))
  assert.ok(snap(runtime).runtime_stop.agent_ids.includes(other))
  for (const id of [...snap(runtime).runtime_stop.agent_ids]) runtime.setPaused("user", id, false)
  assert.equal(snap(runtime).runtime_stop.active, false, "the stop ends when its own agents are resumed")
  assert.equal(snap(runtime).agents.find((x) => x.id === kept)!.status, "paused")
  await runtime.close()
})

test("a stop never becomes unreachable when its agents are removed", async (t) => {
  const dir = project(t)
  const { runtime } = makeRuntime(dir, () => ({ text: "ok" }))
  const worker = deployWorker(runtime, false)
  runtime.emergencyStop()
  await runtime.terminate(worker, "removed")
  const record = snap(runtime).runtime_stop
  assert.ok(!record.agent_ids.includes(worker))
  for (const id of [...record.agent_ids]) runtime.setPaused("user", id, false)
  assert.equal(snap(runtime).runtime_stop.active, false)
  await runtime.close()
})

test("resuming an agent never clears a project stop, and the project resume wakes queued work", async (t) => {
  const dir = project(t)
  const { runtime, adapter } = makeRuntime(dir, () => ({ text: "ok" }))
  const worker = deployWorker(runtime, false)
  giveWork(runtime, worker) // queued, not started yet
  runtime.stopProject()
  runtime.start()
  runtime.setPaused("user", worker, true)
  runtime.setPaused("user", worker, false) // an explicit agent resume
  await settle(150)
  assert.equal(adapter.requests.length, 0, "the resumed agent does not run under a project stop")
  assert.equal(snap(runtime).project_stop, true, "resuming an agent did not clear the project stop")
  runtime.resumeProject()
  await waitFor(() => adapter.requests.length >= 1, "queued work to wake after the project resume")
  assert.equal(snap(runtime).project_stop, false)
  await runtime.close()
})

function savedControl(dir: string, worker: string) {
  const doc = JSON.parse(readFileSync(join(dir, ".opencomms", "runtime", "state.json"), "utf8"))
  const agent = doc.agents.find((a: { id: string }) => a.id === worker)
  return {
    status: agent?.status,
    restarts: agent?.restart_count,
    held: (doc.runtime_stop?.agent_ids ?? []).includes(worker),
  }
}

for (const action of ["pause", "resume", "restart", "stop"] as const) {
  test(`worker durability: ${action} is on disk by the time it is acknowledged`, async (t) => {
    const dir = project(t)
    const { runtime } = makeRuntime(dir, () => ({ text: "ok" }))
    const id = deployWorker(runtime, false)
    try {
      if (action === "resume") runtime.emergencyStop()
      else if (action === "restart") runtime.setPaused("user", id, true)
      runtime.flush()
      if (action === "stop") await runtime.terminate(id, "finished")
      else if (action === "restart") await runtime.restart(id)
      else runtime.setPaused("user", id, action === "pause")
      assert.deepEqual(savedControl(dir, id), {
        status: action === "stop" ? "terminated" : action === "pause" ? "paused" : "idle",
        restarts: action === "restart" ? 1 : 0,
        held: false,
      })
      if (action === "resume") assert.equal(savedControl(dir, "master").held, true)
    } finally {
      await runtime.close()
    }
  })

  test(`worker durability: a blocked ${action} save reports failure and never releases work`, async (t) => {
    const dir = project(t)
    const { runtime, adapter } = makeRuntime(dir, () => ({ text: "ok" }))
    const id = deployWorker(runtime, false)
    const lock = join(dir, ".opencomms", "runtime", ".state.lock")
    try {
      if (action === "resume" || action === "restart") {
        runtime.setPaused("user", id, true)
        giveWork(runtime, id)
        if (action === "resume") {
          runtime.setPaused("user", id, false)
          runtime.emergencyStop()
        }
      }
      runtime.flush()
      const before = savedControl(dir, id)
      writeFileSync(lock, `${process.pid}@${Date.now()}@${"a".repeat(32)}`, { flag: "wx" })
      try {
        if (action === "stop") await assert.rejects(runtime.terminate(id, "finished"), /in memory|in force/i)
        else if (action === "restart") await assert.rejects(runtime.restart(id), RuntimeError)
        else
          assert.throws(
            () => runtime.setPaused("user", id, action === "pause"),
            action === "pause" ? /in memory|in force/i : RuntimeError,
          )
        assert.deepEqual(savedControl(dir, id), before)
        if (action === "stop") assert.equal(runtime.runner(id), undefined)
        else assert.equal(snap(runtime).agents.find((a) => a.id === id)?.status, "paused")
        if (action === "resume") assert.ok(snap(runtime).runtime_stop.agent_ids.includes(id))
      } finally {
        rmSync(lock)
      }
      runtime.start()
      await settle(100)
      assert.equal(workerCalls(adapter), 0)
      if (action === "pause") runtime.setPaused("user", id, true)
      else runtime.flush()
      assert.equal(savedControl(dir, id).status, action === "stop" ? "terminated" : "paused")
      assert.equal(savedControl(dir, id).restarts, 0)
    } finally {
      await runtime.close()
    }
  })
}

test("failure to save a runtime stop is visible, the stop holds, and a repeat saves it", async (t) => {
  const dir = project(t)
  const { runtime } = makeRuntime(dir, () => ({ text: "ok" }))
  const worker = deployWorker(runtime, false)
  runtime.flush()
  const state = join(dir, ".opencomms", "runtime", "state.json")
  rmSync(state)
  mkdirSync(state) // every write now fails
  const outcome = runtime.emergencyStop()
  assert.equal(outcome.durable, false, "the result says the stop is not saved")
  assert.equal(snap(runtime).runtime_stop.durable, false)
  assert.equal(snap(runtime).agents.find((x) => x.id === worker)!.status, "paused", "the stop still holds in memory")
  assert.throws(() => runtime.chat("still refused"), RuntimeError)
  rmSync(state, { recursive: true })
  const repeat = runtime.emergencyStop()
  assert.equal(repeat.durable, true, "repeating the stop retries the save")
  assert.equal(snap(runtime).runtime_stop.durable, true)
  await runtime.close()
})

test("stopping one root has no effect on another", async (t) => {
  const first = project(t)
  const second = project(t)
  const a = makeRuntime(first, reader)
  const b = makeRuntime(second, reader)
  const workerA = await toPendingRequest(a.runtime, a.adapter)
  const workerB = await toPendingRequest(b.runtime, b.adapter)
  a.runtime.stopProject()
  a.runtime.emergencyStop()
  assert.equal(pending(a.runtime).length, 0)
  assert.equal(pending(b.runtime).length, 1, "the other root still waits for its operator")
  assert.equal(snap(b.runtime).emergency_stopped, false)
  b.runtime.decidePermission(pending(b.runtime)[0]!.id, "once", {})
  await waitFor(() => workerCalls(b.adapter) === 2, "the other root to continue")
  assert.ok(transcriptText(b.runtime, workerB).includes(MARKER), "the other root read normally")
  assert.ok(!transcriptText(a.runtime, workerA).includes(MARKER))
  await a.runtime.close()
  await b.runtime.close()
})

test("the host fences a project before any runtime exists, and a switch neither clears nor moves it", async (t) => {
  const first = project(t)
  const second = project(t)
  const loaded = settings()
  const adapter = new ScriptedAdapter(() => ({ text: "ok" }))
  const host = new RuntimeHost({
    deps: {
      loadSettings: () => loaded,
      saveSettings: (next) => next,
      credentials: new CredentialStore(new MemoryBackend(), {}),
      adapterFor: () => adapter,
    },
  })
  await host.select(first)
  const outcome = host.stopProject()
  assert.equal(outcome.open, false)
  assert.equal(host.open, null, "a runtime is never started just to be stopped")
  assert.equal(host.isFenced(first), true)
  const opened = host.get() // a first open during the commit, or after a failed one
  assert.equal(snap(opened).project_stop, true, "it opens already stopped")
  await host.select(second)
  assert.equal(host.isFenced(first), true, "a project switch does not clear the fence")
  assert.equal(host.isFenced(second), false, "and does not apply it to another root")
  assert.equal(snap(host.get()).project_stop, false)
  await host.select(first)
  assert.equal(snap(host.get()).project_stop, true, "returning to the stopped root reopens it stopped")
  host.resumeProject(first)
  assert.equal(snap(host.get()).project_stop, false)
  await host.close()
})

test("through the real bridge: a project stop and a runtime stop both leave a pending read unread (X06)", async () => {
  for (const scope of ["project", "runtime"] as const) {
    const provider = await new FakeProvider().start()
    const root = mkdtempSync(join(tmpdir(), "oc-stop-bridge-"))
    const dir = join(root, "project")
    mkdirSync(dir)
    writeFileSync(join(dir, "sample.txt"), MARKER)
    const previous = process.env["OPENCOMMS_CONFIG_DIR"]
    process.env["OPENCOMMS_CONFIG_DIR"] = join(root, "config")
    const loaded = settings((s) => {
      s.providers[0]!.base_url = provider.base
    })
    saveSettings(loaded)
    answerByCaller(provider, "Should not happen.")
    const handle = await startGuiServer({ projectDir: dir, port: 0, hostname: "127.0.0.1" })
    try {
      const call = async (cmd: string, args: Record<string, unknown> = {}) => {
        const deps = handle.bridgeDeps()
        assert.ok(deps)
        return dispatchBridgeCommand(deps, { id: randomUUID(), cmd, args })
      }
      const deployed = await call("runtime_agent", {
        action: "deploy",
        name: "W",
        template: "general",
        execution_mode: "supervised",
      })
      assert.equal(deployed.ok, true, deployed.message)
      const worker = (deployed.data as { agent: { id: string } }).agent.id
      const created = await call("runtime_task", {
        action: "create",
        title: "read it",
        description: "Read sample.txt",
        assign_to: worker,
      })
      assert.equal(created.ok, true, created.message)
      const state = async () =>
        (await call("runtime_state")).data as {
          emergency_stopped: boolean
          project_stop: boolean
          runtime_stop: { active: boolean }
          permissions: { pending: Array<{ id: string }> }
        }
      await waitFor(() => workerRequests(provider) === 1, "the provider call")
      let view = await state()
      for (let i = 0; i < 200 && view.permissions.pending.length !== 1; i++) {
        await settle(10)
        view = await state()
      }
      assert.equal(view.permissions.pending.length, 1, "the read is waiting for a decision")
      const requestId = view.permissions.pending[0]!.id

      const stopped =
        scope === "project"
          ? await call("emergency_stop", {})
          : await call("runtime_control", { action: "emergency_stop" })
      assert.equal(stopped.ok, true, stopped.message)
      view = await state()
      assert.equal(view.emergency_stopped, true)
      assert.equal(view.project_stop, scope === "project")
      assert.equal(view.runtime_stop.active, scope === "runtime")
      assert.equal(view.permissions.pending.length, 0, "the waiting request was cancelled")

      const late = await call("runtime_permission", { action: "decide", request_id: requestId, decision: "once" })
      assert.equal(late.ok, false, "the late approval was refused")
      await settle(150)
      assert.equal(workerRequests(provider), 1, "no further worker provider call")
      const transcript = await call("runtime_transcript", { agent_id: worker })
      assert.ok(!JSON.stringify(transcript.data).includes(MARKER), "the file was never read")
    } finally {
      await handle.close()
      await provider.stop()
      if (previous === undefined) delete process.env["OPENCOMMS_CONFIG_DIR"]
      else process.env["OPENCOMMS_CONFIG_DIR"] = previous
      rmSync(root, { recursive: true, force: true })
    }
  }
})

test("existing allow and deny controls still work through the real bridge", async () => {
  for (const decision of ["once", "deny"] as const) {
    const provider = await new FakeProvider().start()
    const root = mkdtempSync(join(tmpdir(), "oc-stop-ctl-"))
    const dir = join(root, "project")
    mkdirSync(dir)
    writeFileSync(join(dir, "sample.txt"), MARKER)
    const previous = process.env["OPENCOMMS_CONFIG_DIR"]
    process.env["OPENCOMMS_CONFIG_DIR"] = join(root, "config")
    saveSettings(
      settings((s) => {
        s.providers[0]!.base_url = provider.base
      }),
    )
    answerByCaller(provider, "Finished.")
    const handle = await startGuiServer({ projectDir: dir, port: 0, hostname: "127.0.0.1" })
    try {
      const call = async (cmd: string, args: Record<string, unknown> = {}) =>
        dispatchBridgeCommand(handle.bridgeDeps()!, { id: randomUUID(), cmd, args })
      const deployed = await call("runtime_agent", {
        action: "deploy",
        name: "W",
        template: "general",
        execution_mode: "supervised",
      })
      const worker = (deployed.data as { agent: { id: string } }).agent.id
      await call("runtime_task", { action: "create", title: "read it", description: "Read", assign_to: worker })
      let pendingId = ""
      await waitFor(() => workerRequests(provider) === 1, "the provider call")
      for (let i = 0; i < 200 && !pendingId; i++) {
        const view = (await call("runtime_state")).data as { permissions: { pending: Array<{ id: string }> } }
        pendingId = view.permissions.pending[0]?.id ?? ""
        if (!pendingId) await settle(10)
      }
      assert.ok(pendingId)
      const decided = await call("runtime_permission", { action: "decide", request_id: pendingId, decision })
      assert.equal(decided.ok, true, decided.message)
      await waitFor(() => workerRequests(provider) === 2, "the follow-up call")
      const transcript = JSON.stringify((await call("runtime_transcript", { agent_id: worker })).data)
      assert.equal(transcript.includes(MARKER), decision === "once")
    } finally {
      await handle.close()
      await provider.stop()
      if (previous === undefined) delete process.env["OPENCOMMS_CONFIG_DIR"]
      else process.env["OPENCOMMS_CONFIG_DIR"] = previous
      rmSync(root, { recursive: true, force: true })
    }
  }
})

test("no passive startup: a stopped project opens without starting or changing any agent", async (t) => {
  const dir = project(t)
  const seed = makeRuntime(dir, reader)
  const worker = deployWorker(seed.runtime, false)
  giveWork(seed.runtime, worker)
  await seed.runtime.close()
  const flag = { value: true }
  const reopened = makeRuntime(dir, reader, { projectStop: flag })
  reopened.runtime.start()
  await settle(150)
  assert.equal(reopened.adapter.requests.length, 0)
  assert.equal(existsSync(join(dir, ".opencomms", "runtime", "state.json")), true)
  assert.equal(snap(reopened.runtime).project_stop, true)
  await reopened.runtime.close()
})

for (const overlap of [
  "stop then restart",
  "restart then stop",
  "restart then pause",
  "restart then emergency stop",
  "restart then project stop",
  "restart twice",
  "restart then master stop",
]) {
  test("overlapping worker controls: " + overlap, async (t) => {
    const dir = project(t)
    let release!: () => void
    const hold = new Promise<void>((r) => {
      release = r
    })
    const projectStop = { value: false }
    const { runtime, adapter } = makeRuntime(
      dir,
      async (request) => {
        if (!isWorker(request)) return { text: "noted" }
        await hold
        return { text: "late" }
      },
      { projectStop },
    )
    const worker = deployWorker(runtime, false)
    const other = deployWorker(runtime, false)
    runtime.start()
    t.after(async () => {
      release()
      await runtime.close()
    })
    giveWork(runtime, worker)
    await waitFor(() => workerCalls(adapter) === 1, "busy worker")
    const result = async (promise: Promise<void>) =>
      promise.then(
        () => "accepted",
        (error) => (error instanceof RuntimeError ? error.code : "unexpected"),
      )
    const first = result(
      overlap === "stop then restart" ? runtime.terminate(worker, "stop first") : runtime.restart(worker),
    )
    let second: Promise<string> | undefined
    switch (overlap) {
      case "stop then restart":
      case "restart twice":
        second = result(runtime.restart(worker))
        break
      case "restart then stop":
        second = result(runtime.terminate(worker, "stop second"))
        break
      case "restart then master stop":
        second = result(Promise.resolve(runtime.stopAgent("master", worker, "master stop")))
        break
      case "restart then pause":
        runtime.setPaused("user", worker, true)
        break
      case "restart then emergency stop":
        runtime.emergencyStop()
        break
      case "restart then project stop":
        projectStop.value = true
        runtime.stopProject()
        break
    }
    if (!overlap.includes("emergency") && !overlap.includes("project")) await runtime.restart(other)
    release()
    const outcomes = [await first, await second]
    const removed =
      overlap === "stop then restart" || overlap === "restart then stop" || overlap === "restart then master stop"
    const kept = snap(runtime).agents.find((a) => a.id === worker)
    if (removed) {
      assert.equal(kept, undefined, "a stopped worker cannot reappear")
      assert.throws(
        () => runtime.setPaused("user", worker, true),
        (e) => e instanceof RuntimeError && e.code === "not_found",
      )
      assert.deepEqual(outcomes, overlap === "stop then restart" ? ["accepted", "conflict"] : ["conflict", "accepted"])
    } else if (overlap === "restart twice") {
      assert.deepEqual(outcomes, ["accepted", "conflict"])
    } else {
      if (overlap === "restart then project stop") assert.equal(snap(runtime).project_stop, true)
      else assert.equal(kept?.status, "paused")
      assert.equal(outcomes[0], "conflict")
      if (overlap === "restart then emergency stop") assert.ok(snap(runtime).runtime_stop.agent_ids.includes(worker))
    }
    assert.equal(workerCalls(adapter), 1)
    await runtime.close()
    const again = makeRuntime(dir, reader, { projectStop })
    try {
      const read = snap(again.runtime).agents.find((a) => a.id === worker)
      if (removed) assert.equal(read, undefined)
      else if (overlap !== "restart twice" && overlap !== "restart then project stop")
        assert.equal(read?.status, "paused")
    } finally {
      await again.runtime.close()
    }
  })
}

test("a model cannot lift an operator stop, pause itself, or restart a stopped agent, and the barrier survives a stale status", async (t) => {
  const dir = project(t)
  const first = makeRuntime(dir, () => ({ text: "ok" }))
  const worker = deployWorker(first.runtime, false)
  first.runtime.emergencyStop()
  const forbidden = (error: unknown) => error instanceof RuntimeError && error.code === "forbidden"
  assert.throws(
    () => first.runtime.setPaused("master", worker, false),
    forbidden,
    "the master cannot resume a stopped agent",
  )
  assert.throws(() => first.runtime.setPaused("master", "master", true), forbidden, "the master cannot pause itself")
  await assert.rejects(
    first.runtime.restart(worker),
    (error: unknown) => error instanceof RuntimeError && error.code === "conflict",
  )
  assert.equal(
    snap(first.runtime).agents.find((a) => a.id === worker)!.status,
    "paused",
    "a restart did not un-pause it",
  )
  await first.runtime.close()

  // A stale status on disk must not reopen the barrier.
  const file = join(dir, ".opencomms", "runtime", "state.json")
  const doc = JSON.parse(readFileSync(file, "utf8")) as { agents: Array<{ id: string; status: string }> }
  doc.agents.find((a) => a.id === worker)!.status = "idle"
  writeFileSync(file, JSON.stringify(doc) + "\n")
  const second = makeRuntime(dir, reader)
  assert.equal(snap(second.runtime).agents.find((a) => a.id === worker)!.status, "paused")
  assert.ok(snap(second.runtime).runtime_stop.agent_ids.includes(worker))
  await assert.rejects(second.runtime.restart(worker))
  second.runtime.setPaused("user", worker, false) // only the operator ends it
  assert.ok(!snap(second.runtime).runtime_stop.agent_ids.includes(worker))
  await second.runtime.close()
})

test("a provider that ignores the abort and answers after a stop and resume gets no stale effect", async (t) => {
  const dir = project(t)
  const flag = { value: false }
  let answered = 0
  const slow: Script = async (request) => {
    if (!isWorker(request)) return { text: "Noted." }
    if (request.messages.at(-1)?.role === "tool") return { text: "Done." }
    await new Promise((resolve) => setTimeout(resolve, 250)) // never looks at the abort signal
    answered++
    return {
      calls: [
        { name: "read_file", args: { path: "sample.txt" } },
        { name: "read_file", args: { path: "sample.txt" } },
      ],
    }
  }
  const { runtime, adapter } = makeRuntime(dir, slow, { projectStop: flag })
  const worker = deployWorker(runtime, false)
  runtime.start()
  giveWork(runtime, worker)
  await waitFor(() => workerCalls(adapter) === 1, "the slow model call")
  runtime.stopProject()
  runtime.resumeProject() // the stop is already over when the old answer arrives
  await waitFor(() => answered === 1, "the late answer")
  await settle(150)
  assert.ok(!transcriptText(runtime, worker).includes(MARKER), "neither call from the previous generation ran")
  await runtime.close()
})

test("new tasks while every agent is stopped are refused, but a committed retry still replays", async (t) => {
  const dir = project(t)
  const { runtime } = makeRuntime(dir, () => ({ text: "ok" }))
  const worker = deployWorker(runtime, false)
  const spec = (title: string, assign_to: string | null) => ({
    title,
    description: "",
    criteria: [] as string[],
    priority: "normal" as const,
    depends_on: [] as string[],
    assign_to,
  })
  const reply = runtime.createTask("user", spec("before", null), { operation_id: "op-before" })
  runtime.emergencyStop() // the master and the worker are every agent there is
  assert.throws(() => runtime.createTask("user", spec("unassigned", null)), busy)
  assert.throws(() => runtime.createTask("user", spec("assigned", worker)), busy)
  assert.equal(
    runtime.createTask("user", spec("before", null), { operation_id: "op-before" }),
    reply,
    "a replay is safe",
  )
  assert.throws(
    () => runtime.createTask("user", spec("changed", null), { operation_id: "op-before" }),
    (error: unknown) => error instanceof RuntimeError && error.code === "conflict",
  )
  runtime.setPaused("user", worker, false) // one agent is running again
  assert.doesNotThrow(() => runtime.createTask("user", spec("now fine", null)))
  await runtime.close()
})

test("a resume that finishes after a project switch clears only its own project, and a failed stop keeps the fence", async () => {
  const root = mkdtempSync(join(tmpdir(), "oc-stop-switch-"))
  const first = join(root, "a")
  const second = join(root, "b")
  mkdirSync(first)
  mkdirSync(second)
  const previous = process.env["OPENCOMMS_CONFIG_DIR"]
  process.env["OPENCOMMS_CONFIG_DIR"] = join(root, "config")
  saveSettings(settings())
  const handle = await startGuiServer({ projectDir: first, port: 0, hostname: "127.0.0.1" })
  try {
    const call = async (cmd: string, args: Record<string, unknown> = {}) =>
      dispatchBridgeCommand(handle.bridgeDeps()!, { id: randomUUID(), cmd, args })
    const ok = async (cmd: string, args: Record<string, unknown> = {}) => {
      const result = await call(cmd, args)
      assert.equal(result.ok, true, `${cmd}: ${result.message}`)
      return result
    }
    const view = async () =>
      (await call("runtime_state")).data as { project: string; project_stop: boolean; emergency_stopped: boolean }
    const block = (dir: string) => {
      const lock = join(dir, ".opencomms", ".state.lock")
      writeFileSync(lock, `${process.pid}@${Date.now()}@${"b".repeat(32)}`)
      return () => rmSync(lock, { force: true })
    }

    assert.equal((await ok("emergency_stop", {})).ok, true) // stop A
    assert.equal((await ok("workspace_select", { path: second })).ok, true)
    assert.equal((await ok("emergency_stop", {})).ok, true) // stop B
    assert.equal((await ok("workspace_select", { path: first })).ok, true)
    assert.equal((await view()).project_stop, true)

    // Resume A while its store is busy. The server refuses a switch while that operation is pending, and
    // the resume stays bound to A, so B's stop cannot be touched either way.
    const unblock = block(first)
    const pendingResume = call("emergency_stop", { resume: true })
    await settle(100)
    const refusedSwitch = await call("workspace_select", { path: second })
    assert.equal(refusedSwitch.ok, false)
    assert.match(refusedSwitch.message, /still pending/)
    unblock()
    const resumed = await pendingResume
    assert.equal(resumed.ok, true, resumed.message)
    assert.equal((await ok("workspace_select", { path: second })).ok, true)
    const onB = await view()
    assert.equal(onB.project_stop, true, "B stayed stopped: the resume was bound to A")
    assert.equal(onB.project, second)
    assert.equal((await ok("workspace_select", { path: first })).ok, true)
    assert.equal((await view()).project_stop, false, "A itself was resumed")

    // A stop that cannot be committed still holds, visibly, until an explicit resume.
    const unblockAgain = block(first)
    const failed = await call("emergency_stop", {})
    unblockAgain()
    assert.equal(failed.ok, false)
    assert.match(failed.message, /in force in this process but could not be saved/)
    assert.equal((await view()).project_stop, true, "the fence outlived the failed commit")
    assert.equal((await ok("emergency_stop", { resume: true })).ok, true)
    assert.equal((await view()).project_stop, false)
  } finally {
    await handle.close()
    if (previous === undefined) delete process.env["OPENCOMMS_CONFIG_DIR"]
    else process.env["OPENCOMMS_CONFIG_DIR"] = previous
    rmSync(root, { recursive: true, force: true })
  }
})
