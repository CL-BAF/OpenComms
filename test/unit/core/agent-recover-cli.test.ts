/** Local operation metadata only. No provider is started, invoked or resumed. */
import assert from "node:assert/strict"
import { execFile, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { runAgentCommand, setAgentCommandDeps } from "../../../src/cli/agent.js"
import { StateStore } from "../../../src/core/store.js"
import { exposeConsoleKey } from "../../../src/gui/access.js"
import { startGuiServer } from "../../../src/gui/server.js"
import { newAgentId, OrchestratorStore } from "../../../src/orchestrator/state.js"

const id = "agt_" + "1".repeat(24)
const identity = "a".repeat(64)
const revision = "b".repeat(64)
const command = ["recover", id, "--expected-agent", identity, "--expected-operation", revision, "--confirm"]
const interrupted = {
  kind: "create",
  operation_id: "attempt_1",
  at: 1234,
  revision,
  eligible: true,
  reason: "Inspect the original host before proceeding.",
}
const record = {
  id,
  name: "Reader",
  host: "acp",
  role: "Reviewer",
  node_id: "local",
  status: "starting",
  created_at: interrupted.at,
  identity_revision: identity,
  lifecycle_recovery: interrupted,
}
const receipt = {
  agent_id: id,
  operation_id: interrupted.operation_id,
  kind: "create",
  status: "failed",
  recovered: true,
}
const read = (data: unknown) => Response.json({ ok: true, message: "ok", data })

function stub(t: TestContext, inspect: (path: string) => Response, submit: () => Response = () => read(receipt)) {
  const calls: Array<{ path: string; method: string; body?: unknown }> = []
  setAgentCommandDeps({
    fetch: async (url, init) => {
      const path = new URL(url).pathname
      calls.push({ path, method: init?.method ?? "GET", body: init?.body ? JSON.parse(init.body) : undefined })
      return init?.method === "POST" ? submit() : inspect(path)
    },
  })
  t.after(() => setAgentCommandDeps(null))
  return calls
}

test("agent recovery requires the exact three selectors and explicit confirmation before any request", async (t) => {
  const calls = stub(t, () => read(record))
  for (const args of [
    command.slice(0, -1),
    command.filter((x) => x !== id),
    command.map((x) => (x === id ? "../alias" : x)),
    command.map((x) => (x === identity ? x.toUpperCase() : x)),
    command.map((x) => (x === revision ? x.slice(1) : x)),
    ["recover", id, "--confirm"],
    [...command, "--force"],
    [...command, id],
    [...command, "--confirm"],
    [...command, "--expected-operation", revision],
    [...command, "--project", " "],
    [...command, "--project", join(tmpdir(), "absent-" + newAgentId())],
  ]) {
    const result = await runAgentCommand([...args, "--json"])
    assert.equal(result.code, 2, result.output)
    assert.equal(JSON.parse(result.output).ok, false)
  }
  assert.equal(calls.length, 0)
})

test("managed list and status offer exact recovery guidance only for an eligible interruption", async (t) => {
  let agent = record
  const calls = stub(t, (path) => read(path.endsWith("/agents") ? { agents: [agent] } : agent))
  for (const args of [["status", id], ["list"]]) {
    agent = record
    const view = await runAgentCommand(args)
    assert.equal(view.code, 0)
    assert.ok(view.output.includes("opencomms agent " + command.join(" ")), view.output)
    assert.match(view.output, /inspect.*host/i)
    assert.match(view.output, /failed/i)
    assert.match(view.output, /never contacts.*replays/i)
    const json = JSON.parse((await runAgentCommand([...args, "--json"])).output)
    assert.deepEqual((json.data.agents?.[0] ?? json.data).lifecycle_recovery, interrupted)
    agent = { ...record, lifecycle_recovery: { ...interrupted, eligible: false, reason: "Owner exit is unverified." } }
    const held = await runAgentCommand(args)
    assert.match(held.output, /Owner exit is unverified/)
    assert.doesNotMatch(held.output, /opencomms agent recover/)
  }
  assert.ok(calls.every((call) => call.method === "GET"))
})

test("stale, untrusted, missing, changed or held recovery observations cannot reach POST", async (t) => {
  let agent: unknown
  const calls = stub(t, () => read(agent))
  for (agent of [
    { ...record, id: newAgentId() },
    { ...record, identity_revision: revision },
    { ...record, mode: "linked" },
    { ...record, status: "running" },
    { ...record, operation_id: "another" },
    { ...record, created_at: interrupted.at + 1 },
    {
      ...record,
      lifecycle_operation: { kind: "stop", id: "another", at: interrupted.at },
      lifecycle_recovery: { ...interrupted, kind: "stop" },
    },
    { ...record, lifecycle_recovery: null },
    ...[
      { revision: identity },
      { eligible: false },
      { kind: "resume" },
      { at: -1 },
      { eligible: "false" },
      { operation_id: "\ncommand" },
      { reason: null },
    ].map((change) => ({ ...record, lifecycle_recovery: { ...interrupted, ...change } })),
  ]) {
    const response = await runAgentCommand([...command, "--json"])
    assert.notEqual(response.code, 0, response.output)
    assert.equal(JSON.parse(response.output).ok, false)
  }
  assert.ok(calls.every((call) => call.method === "GET"))
})

test("changing the selected console port during preflight invalidates the inspection", async (t) => {
  const previous = process.env.OPENCOMMS_ORCH_API_PORT
  t.after(() => {
    if (previous === undefined) delete process.env.OPENCOMMS_ORCH_API_PORT
    else process.env.OPENCOMMS_ORCH_API_PORT = previous
  })
  process.env.OPENCOMMS_ORCH_API_PORT = "12345"
  const calls = stub(t, () => {
    process.env.OPENCOMMS_ORCH_API_PORT = "54321"
    return read(record)
  })
  const result = await runAgentCommand([...command, "--json"])
  assert.equal(result.code, 3, result.output)
  assert.deepEqual(
    calls.map((c) => c.method),
    ["GET"],
  )
})

test("a verified create, stop or restart decision submits exactly one local recovery and no runtime command", async (t) => {
  for (const kind of ["create", "stop", "restart"]) {
    const info = { ...interrupted, kind }
    const data = { ...receipt, kind }
    const calls = stub(
      t,
      () =>
        read({
          ...record,
          status: kind === "create" ? "starting" : "stopped",
          lifecycle_recovery: info,
          operation_id: kind === "create" ? info.operation_id : "earlier_create",
          lifecycle_operation: kind === "create" ? null : { kind, id: info.operation_id, at: info.at },
        }),
      () => read(data),
    )
    const result = await runAgentCommand([...command, "--json"])
    assert.equal(result.code, 0, result.output)
    assert.deepEqual(JSON.parse(result.output).data, data)
    assert.deepEqual(calls, [
      { method: "GET", path: "/api/orchestrator/agents/" + id, body: undefined },
      {
        method: "POST",
        path: "/api/orchestrator/agents/recover",
        body: { agent_id: id, expected_agent: identity, expected_operation: revision, confirm: true },
      },
    ])
  }
})

test("stale recovery at submit returns a conflict without retrying or claiming success", async (t) => {
  const calls = stub(
    t,
    () => read(record),
    () => Response.json({ ok: false, code: "snapshot_changed", message: "Reload the agent." }, { status: 409 }),
  )
  const result = await runAgentCommand([...command, "--json"])
  assert.equal(result.code, 3, result.output)
  assert.equal(JSON.parse(result.output).code, "snapshot_changed")
  assert.deepEqual(
    calls.map((c) => c.method),
    ["GET", "POST"],
  )
})

test("lost, contradictory or unrelated recovery receipts are uncertain, redacted and never retried", async (t) => {
  for (const submit of [
    ...[
      { agent_id: newAgentId() },
      { operation_id: "other" },
      { kind: "restart" },
      { status: "stopped" },
      { recovered: false },
    ].map((change) => () => read({ ...receipt, ...change, detail: "raw-secret" })),
    () => read(null),
    () => Response.json({ ok: true, data: receipt, request_id: "raw-secret" }),
    () => Response.json({ ok: true, data: receipt, outcome: "uncertain" }),
    () => Response.json({ ok: false, message: "raw-secret" }, { status: 500 }),
    () => {
      throw new Error("raw-secret")
    },
  ]) {
    const calls = stub(t, () => read(record), submit)
    const response = await runAgentCommand([...command, "--json"])
    assert.notEqual(response.code, 0, response.output)
    const result = JSON.parse(response.output)
    assert.equal(result.ok, false)
    assert.equal(result.outcome, "uncertain", response.output)
    assert.match(result.message, /inspect|status/i)
    assert.doesNotMatch(response.output, /raw-secret/)
    assert.deepEqual(
      calls.map((c) => c.method),
      ["GET", "POST"],
    )
  }
})

test("compiled recovery uses the authenticated project and an exited owner and cannot repeat the decision", async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "oc-recover-")))
  const project = join(root, "project")
  const config = join(root, "prefs")
  const other = join(root, "other")
  mkdirSync(project)
  mkdirSync(other)
  const previous = process.env.OPENCOMMS_CONFIG_DIR
  process.env.OPENCOMMS_CONFIG_DIR = config
  const close: Array<() => void | Promise<void>> = []
  t.after(async () => {
    try {
      for (const done of close.reverse()) await done()
    } finally {
      if (previous === undefined) delete process.env.OPENCOMMS_CONFIG_DIR
      else process.env.OPENCOMMS_CONFIG_DIR = previous
      rmSync(root, { recursive: true, force: true, maxRetries: 4 })
    }
  })
  const exited = spawnSync(process.execPath, ["-e", "process.exit(0)"], { windowsHide: true })
  assert.equal(exited.status, 0)
  const queue = new StateStore(project)
  const store = new OrchestratorStore(project, queue)
  const work = store.load()
  const agent = {
    id: newAgentId(),
    role: "Reader",
    name: "Fixture",
    role_prompt: "Read local examples",
    model: null,
    host: "acp",
    runtime: "acp",
    worktree: project,
    node_id: work.local_node_id,
    status: "starting" as const,
    host_session_id: null,
    channel_ids: [],
    designated: null,
    spawn_cmd_redacted: "fixture",
    created_at: Date.now(),
    last_heartbeat: null,
    restart_count: 0,
    lifecycle_owner_pid: exited.pid,
  }
  work.agents.push(agent)
  work.coordination = { stopped: true, emergency_paused_channels: [] }
  store.save(work)
  const server = await startGuiServer({ projectDir: project, hostname: "127.0.0.1", port: 0 })
  close.push(() => server.close())
  const key = exposeConsoleKey(server.port, server.token)
  close.push(() => key.close())
  const entry = fileURLToPath(new URL("../../../src/cli/main.js", import.meta.url))
  async function cli(...args: string[]) {
    const result = await promisify(execFile)(process.execPath, [entry, "agent", ...args], {
      cwd: project,
      windowsHide: true,
      timeout: 15000,
      env: {
        SystemRoot: process.env.SystemRoot,
        PATH: "",
        HOME: root,
        USERPROFILE: root,
        OPENCOMMS_NO_SPAWN: "1",
        OPENCOMMS_NO_WIZARD: "1",
        OPENCOMMS_CONFIG_DIR: config,
        OPENCOMMS_ORCH_API_PORT: String(server.port),
      },
    }).then(
      ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
      (err: { code: number; signal?: string; stdout: string; stderr: string }) => {
        if (err.signal) throw err
        return err
      },
    )
    assert.equal(result.stderr.trim(), "")
    assert.ok(!result.stdout.includes(server.token))
    return result
  }
  const view = await cli("status", agent.id, "--json")
  assert.equal(view.code, 0, view.stdout)
  const { data } = JSON.parse(view.stdout)
  assert.equal(data.lifecycle_recovery?.kind, "create")
  assert.equal(data.lifecycle_recovery.operation_id, agent.id)
  assert.equal(data.lifecycle_recovery.eligible, true, data.lifecycle_recovery.reason)
  assert.equal(data.lifecycle_owner_pid, undefined)
  const args = [
    "recover",
    agent.id,
    "--expected-agent",
    data.identity_revision,
    "--expected-operation",
    data.lifecycle_recovery.revision,
    "--confirm",
  ]
  assert.equal((await cli(...args.slice(0, -1), "--json")).code, 2)
  assert.equal((await cli(...args, "--expected-operation", data.lifecycle_recovery.revision, "--json")).code, 2)
  const wrong = await cli(...args, "--project", other, "--json")
  assert.equal(wrong.code, 3, wrong.stdout)
  assert.equal(store.load().agents[0]?.status, "starting")
  const result = await cli(...args, "--project", project)
  assert.equal(result.code, 0, result.stdout)
  assert.match(result.stdout, /marked failed/i)
  assert.match(result.stdout, /unknown/i)
  const after = store.load()
  assert.equal(after.agents[0]?.status, "failed")
  assert.equal(after.coordination?.stopped, true)
  assert.equal(after.events.filter((event) => event.type === "agent_lifecycle_recovered").length, 1)
  const repeat = await cli(...args, "--json")
  assert.equal(repeat.code, 3, repeat.stdout)
  assert.equal(store.load().events.filter((event) => event.type === "agent_lifecycle_recovered").length, 1)
})
