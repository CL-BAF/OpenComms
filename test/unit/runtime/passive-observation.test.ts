/**
 * Looking at a native runtime never starts it (OC21-A22: O2, L2/L4 reads, ARCH-04).
 *
 * Everything is synthetic: disposable projects and config folders, hand-written stored documents, a spy for provider
 * adapters (which must never be asked for), and a memory credential backend. No real provider, credential or service.
 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import { RuntimeHost } from "../../../src/runtime/host.js"
import { handleRuntimeCommand } from "../../../src/runtime/operations.js"
import { inspectRuntime } from "../../../src/runtime/passive.js"
import { RuntimeLease } from "../../../src/runtime/ownership.js"
import { NativeRuntime } from "../../../src/runtime/runtime.js"

const MARKER = "SYNTH-STORED-TEXT-12345"

/** A project and a config folder, both private and disposable; the config folder is the only settings location used. */
function sandbox(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "oc-passive-"))
  const project = join(root, "project")
  mkdirSync(project)
  const previous = process.env["OPENCOMMS_CONFIG_DIR"]
  process.env["OPENCOMMS_CONFIG_DIR"] = join(root, "config")
  mkdirSync(join(root, "config"))
  const hosts: RuntimeHost[] = []
  t.after(async () => {
    for (const host of hosts) await host.close().catch(() => undefined)
    if (previous === undefined) delete process.env["OPENCOMMS_CONFIG_DIR"]
    else process.env["OPENCOMMS_CONFIG_DIR"] = previous
    rmSync(root, { recursive: true, force: true })
  })
  const adapterAsks: string[] = []
  const host = (options: ConstructorParameters<typeof RuntimeHost>[0] = {}) => {
    const created = new RuntimeHost({
      ...options,
      deps: {
        credentials: new CredentialStore(new MemoryBackend(), {}),
        adapterFor: (config) => {
          adapterAsks.push(config.id)
          throw new Error("a provider adapter must not be asked for during a read")
        },
        ...options.deps,
      },
    })
    hosts.push(created)
    return created
  }
  const runtimeDir = join(project, ".opencomms", "runtime")
  return { root, project, config: join(root, "config"), host, adapterAsks, runtimeDir }
}

/** Every file and folder under `dir` with its size and modification time, to prove that nothing changed. */
function snapshot(dir: string): string {
  const lines: string[] = []
  const walk = (path: string, label: string) => {
    for (const entry of readdirSync(path, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = join(path, entry.name)
      const stat = statSync(full)
      lines.push(`${label}/${entry.name} ${entry.isDirectory() ? "dir" : stat.size} ${stat.mtimeMs}`)
      if (entry.isDirectory()) walk(full, `${label}/${entry.name}`)
    }
  }
  walk(dir, "")
  return lines.join("\n")
}

const usage = {
  input_tokens: 10,
  output_tokens: 5,
  cost: null,
  estimated: false,
  tool_calls: 2,
  tool_failures: 0,
  runtime_ms: 100,
  turns: 1,
  model_calls: 1,
  last_context_tokens: null,
}
const limits = { max_tokens: 1000, max_cost: null, max_tool_calls: 10, max_runtime_ms: 1000, max_steps_per_turn: 5 }
const agent = (extra: Record<string, unknown> = {}) => ({
  id: "master",
  name: "Master",
  role: "Master AI",
  is_master: true,
  template_id: null,
  provider: "fake",
  model: "scripted-model",
  reasoning_effort: null,
  instructions: "PRIVATE-INSTRUCTIONS-" + MARKER,
  tools: [],
  mcp_servers: [],
  permission_profile: "standard",
  communication: "team",
  execution_mode: "autonomous",
  limits,
  workspace: "C:\\private\\workspace-path",
  parent: null,
  depth: 0,
  status: "idle",
  status_detail: null,
  objective: null,
  created_at: 1,
  updated_at: 2,
  restart_count: 0,
  usage,
  warned: [],
  ...extra,
})
const message = (extra: Record<string, unknown> = {}) => ({
  id: "msg_1",
  from: "user",
  to: "master",
  content: "please do the thing",
  priority: "normal",
  created_at: 3,
  hops: 0,
  reply_to: null,
  task_id: null,
  requires_ack: false,
  status: "queued",
  delivered_at: null,
  acked_at: null,
  ...extra,
})

/** Write a stored runtime document the way a previous owner would have left it. */
function store(runtimeDir: string, document: Record<string, unknown>) {
  mkdirSync(runtimeDir, { recursive: true })
  writeFileSync(
    join(runtimeDir, "state.json"),
    JSON.stringify({
      schema_version: 1,
      agents: [agent()],
      tasks: [],
      messages: [message()],
      notes: [],
      notifications: [],
      stats: { tools: {}, models: {}, providers: {}, messages_sent: 7, messages_by_priority: { normal: 5, urgent: 2 } },
      ...document,
    }),
  )
}

const digest = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex")
const send = (host: RuntimeHost, cmd: string, args: Record<string, unknown> = {}) =>
  handleRuntimeCommand(host, cmd, args)
const data = (reply: { data?: unknown }) => reply.data as Record<string, any>

test("reads create nothing: no folder, lock, file or provider request for a project that has no runtime", async (t) => {
  const box = sandbox(t)
  const host = box.host()
  host.select(box.project)
  const before = [snapshot(box.project), snapshot(box.config)]
  for (let i = 0; i < 5; i++) {
    const state = await send(host, "runtime_state")
    assert.equal(state.ok, true)
    assert.deepEqual(
      [data(state)["available"], data(state)["active"], data(state)["ready"], data(state)["activation"]],
      [false, false, false, "inactive"],
    )
    const events = await send(host, "runtime_events", { since: 0, wait_ms: 20_000 }) // no long poll against nothing
    assert.deepEqual(
      [data(events)["events"], data(events)["seq"], data(events)["reset"], data(events)["active"]],
      [[], 0, false, false],
    )
    assert.equal(
      (await send(host, "runtime_transcript", { agent_id: "master" })).ok,
      false,
      "no stored agent: not found",
    )
  }
  assert.deepEqual([snapshot(box.project), snapshot(box.config)], before, "nothing was created or touched")
  assert.equal(existsSync(join(box.project, ".opencomms")), false)
  assert.equal(host.open, null)
  assert.deepEqual(box.adapterAsks, [])
})

test("a stored queue is shown, not consumed: a hundred read cycles leave the state byte-identical and ask nothing", async (t) => {
  const box = sandbox(t)
  store(box.runtimeDir, {})
  const file = join(box.runtimeDir, "state.json")
  const bytes = digest(file)
  const before = snapshot(box.project)
  const host = box.host()
  host.select(box.project)
  for (let i = 0; i < 100; i++) {
    const state = data(await send(host, "runtime_state"))
    assert.equal(state["activation"], "inactive")
    assert.equal(state["ready"], false)
    assert.equal(state["messages"][0]["status"], "queued", "still queued")
    assert.equal(state["messages"][0]["content"], "please do the thing")
    assert.equal((await send(host, "runtime_events", { since: 0 })).ok, true)
    const history = data(await send(host, "runtime_transcript", { agent_id: "master" }))
    assert.deepEqual(history["items"], [])
  }
  assert.equal(digest(file), bytes)
  assert.equal(snapshot(box.project), before, "no lock, folder or file appeared or changed")
  assert.equal(host.open, null)
  assert.deepEqual(box.adapterAsks, [], "no provider was ever asked for")
})

test("another process's runtime is seen as owned elsewhere, never opened, and the owner's exit is seen too", async (t) => {
  const box = sandbox(t)
  store(box.runtimeDir, { messages: [] })
  const owner = box.host()
  owner.select(box.project)
  await send(owner, "runtime_control", { action: "activate" })
  assert.ok(owner.open, "the owner opened it explicitly")
  const second = box.host()
  second.select(box.project)
  const file = join(box.runtimeDir, "state.json")
  for (let i = 0; i < 100; i++) {
    const state = data(await send(second, "runtime_state"))
    assert.equal(state["activation"], "owned_elsewhere", `cycle ${i}`)
    assert.equal(state["available"], false)
    assert.equal(state["ready"], false)
    // An owner may be mid-work: the stored status is stale, and nothing is claimed about what the owner is doing.
    for (const a of [...(state["agents"] as any[])]) assert.ok(!("interrupted_unconfirmed" in a))
    assert.equal(second.open, null)
  }
  assert.ok(existsSync(join(box.runtimeDir, "runtime.lock")), "the owner's lease was left alone")
  // The owner leaves: the next look says inactive, still without opening anything.
  await owner.close()
  const after = data(await send(second, "runtime_state"))
  assert.equal(after["activation"], "inactive")
  assert.equal(second.open, null)
  void file
})

test("stop flags are shown, and a stopped project is never activated, whichever authority stopped it", async (t) => {
  // The host's own stop of the root.
  const a = sandbox(t)
  store(a.runtimeDir, { messages: [] })
  const hostA = a.host()
  hostA.select(a.project)
  hostA.stopProject()
  const viewA = data(await send(hostA, "runtime_state"))
  assert.equal(viewA["emergency_stopped"], true)
  assert.equal(viewA["project_stop"], true)
  assert.equal(viewA["ready"], false)
  const refusedA = await send(hostA, "runtime_control", { action: "activate" })
  assert.equal(refusedA.ok, false)
  assert.equal(existsSync(join(a.runtimeDir, "runtime.lock")), false, "refused before anything was acquired")
  assert.equal(hostA.open, null)
  // The coordinator's project stop, read through the callback.
  const b = sandbox(t)
  store(b.runtimeDir, { messages: [] })
  let stopped = true
  const hostB = b.host({ isEmergencyStopped: () => stopped })
  hostB.select(b.project)
  assert.equal(data(await send(hostB, "runtime_state"))["project_stop"], true)
  const refusedB = await send(hostB, "runtime_control", { action: "activate" })
  assert.equal(refusedB.ok, false)
  assert.equal(existsSync(join(b.runtimeDir, "runtime.lock")), false)
  assert.equal(hostB.open, null)
  // One authorized resume, then an explicit activation works.
  stopped = false
  assert.equal((await send(hostB, "runtime_control", { action: "activate" })).ok, true)
  assert.ok(hostB.open)
  // The emergency stop itself never activates anything.
  const c = sandbox(t)
  const hostC = c.host()
  hostC.select(c.project)
  const stop = await send(hostC, "runtime_control", { action: "emergency_stop" })
  assert.equal(stop.ok, true)
  assert.equal(data(stop)["open"], false)
  assert.equal(existsSync(join(c.project, ".opencomms")), false)
})

test("ok is not ready: an active runtime without a master is active but not ready, and activation is the only way to open an idle project", async (t) => {
  const box = sandbox(t)
  const host = box.host()
  host.select(box.project)
  assert.equal(data(await send(host, "runtime_state"))["active"], false)
  const activated = await send(host, "runtime_control", { action: "activate" })
  assert.equal(activated.ok, true)
  const state = data(await send(host, "runtime_state"))
  assert.deepEqual(
    [state["available"], state["active"], state["activation"], state["configured"], state["ready"], state["passive"]],
    [true, true, "active", false, false, false],
  )
  // Events from a runtime that is open keep the same shape a pre-chat cursor expects.
  const events = data(await send(host, "runtime_events", { since: 0 }))
  assert.equal(typeof events["seq"], "number")
  assert.equal(events["reset"], false)
  // A busy root is refused: nothing starts on top of an owner.
  const other = box.host()
  other.select(box.project)
  const refused = await send(other, "runtime_control", { action: "activate" })
  assert.equal(refused.ok, false)
  assert.match(String(refused.message), /already running in another OpenComms process/)
  assert.equal(other.open, null)
})

test("the lease is judged exactly as the writer would judge it: a lease the writer refuses is never reported free", async (t) => {
  const box = sandbox(t)
  const live = process.pid
  const dead = 2 ** 22 + 1
  const cases: Array<[string, string | Buffer | null]> = [
    ["absent", null],
    ["complete record of a gone process", JSON.stringify({ pid: dead, nonce: "n-old", at: 1 })],
    ["complete record of a live process", JSON.stringify({ pid: live, nonce: "n-live", at: 1 })],
    ["a gone pid but no time", JSON.stringify({ pid: dead, nonce: "n" })],
    ["a gone pid but no nonce", JSON.stringify({ pid: dead, at: 1 })],
    ["a gone pid and a null nonce", JSON.stringify({ pid: dead, nonce: null, at: 1 })],
    ["a gone pid and the time as text", JSON.stringify({ pid: dead, nonce: "n", at: "1" })],
    ["a gone pid and an extra field", JSON.stringify({ pid: dead, nonce: "n", at: 1, extra: true })],
    ["only a gone pid", JSON.stringify({ pid: dead })],
    ["not json", "{ nope"],
    ["empty", ""],
    ["oversize", JSON.stringify({ pid: dead, nonce: "n", at: 1, pad: "x".repeat(5000) })],
  ]
  for (const [label, content] of cases) {
    const project = join(box.root, "lease-" + Math.random().toString(16).slice(2, 8))
    const runtime = join(project, ".opencomms", "runtime")
    mkdirSync(runtime, { recursive: true })
    if (content !== null) writeFileSync(join(runtime, "runtime.lock"), content)
    const seen = inspectRuntime(project).activation
    // The same record in a copy of the folder: can the writer take it?
    const copy = join(box.root, "writer-" + Math.random().toString(16).slice(2, 8))
    mkdirSync(copy, { recursive: true })
    if (content !== null) writeFileSync(join(copy, "runtime.lock"), content)
    let acquired = false
    try {
      new RuntimeLease(copy).acquire()
      acquired = true
    } catch {
      /* refused: busy or ambiguous */
    }
    assert.equal(
      seen === "inactive",
      acquired,
      `${label}: seen as ${seen}, writer ${acquired ? "can" : "cannot"} take it`,
    )
    if (content !== null)
      assert.equal(readFileSync(join(runtime, "runtime.lock"), "utf8"), content, `${label}: not touched`)
    else assert.equal(existsSync(join(runtime, "runtime.lock")), false, `${label}: nothing created`)
  }
})

test("only validated, whitelisted facts are shown; what cannot be validated is counted, never echoed", async (t) => {
  const box = sandbox(t)
  store(box.runtimeDir, {
    agents: [
      agent(),
      agent({ id: "agt_bad1", status: "teleporting", name: "Bad status" }), // not a known status
      agent({ id: "agt_bad2", usage: "lots" }), // malformed usage
      agent({ id: "../../escape", name: "Bad id" }), // not a safe id
      agent({
        id: "agt_ok1",
        name: "Worker",
        role: "Reviewer",
        is_master: false,
        secret_field: "SHOULD-NOT-APPEAR",
        status: "running",
      }),
    ],
    tasks: [
      {
        id: "tsk_1",
        title: "Title",
        description: "d",
        criteria: [],
        priority: "normal",
        status: "queued",
        assignee: null,
        created_by: "user",
        depends_on: [],
        progress: null,
        result: null,
        verification: { status: "not_requested", verifier: null, notes: null },
        history: [{ at: 1, actor: "x", change: "RAW-HISTORY" }],
        created_at: 1,
        updated_at: 2,
        internal: "SHOULD-NOT-APPEAR",
      },
      { id: "tsk_2", title: "No status" },
    ],
    messages: [message(), message({ id: "msg_bad", priority: "shout" })],
    notifications: [
      { id: "n1", at: 1, level: "info", title: "t", detail: "d", extra: "SHOULD-NOT-APPEAR" },
      { id: "n2" },
    ],
  })
  const host = box.host()
  host.select(box.project)
  const state = data(await send(host, "runtime_state"))
  const text = JSON.stringify(state)
  for (const forbidden of [
    "SHOULD-NOT-APPEAR",
    "RAW-HISTORY",
    "PRIVATE-INSTRUCTIONS",
    "private\\\\workspace-path",
    "escape",
    "teleporting",
  ])
    assert.equal(text.includes(forbidden), false, `${forbidden} must not appear`)
  assert.deepEqual(
    (state["agents"] as any[]).map((a) => a.id).sort(),
    ["agt_ok1", "master"],
    "only the valid agents are shown",
  )
  assert.deepEqual(state["omitted_records"], { agents: 3, tasks: 1, messages: 1, notes: 0, notifications: 1 })
  assert.equal(state["stored_state"], "partial")
  assert.equal(state["usage"]["partial"], true)
  const worker = (state["agents"] as any[]).find((a) => a.id === "agt_ok1")
  assert.equal(worker.status_as_saved, true)
  assert.equal(
    worker.interrupted_unconfirmed,
    true,
    "a mid-work status with a free lease is an unconfirmed interruption",
  )
  assert.ok(!("instructions" in worker) && !("workspace" in worker) && !("secret_field" in worker))
  assert.equal(state["tasks"].length, 1)
  assert.ok(!("history" in state["tasks"][0]))
})

test("saved message statistics are shown as stored, and absent ones are left out rather than reported as zero", async (t) => {
  const box = sandbox(t)
  store(box.runtimeDir, {})
  const host = box.host()
  host.select(box.project)
  const stored = data(await send(host, "runtime_state"))["usage"]
  assert.equal(stored["messages_sent"], 7)
  assert.deepEqual(stored["messages_by_priority"], { normal: 5, urgent: 2 })
  assert.equal(stored["partial"], false)
  assert.equal(
    data(await send(host, "runtime_state"))["permissions"]["unavailable"],
    true,
    "waiting requests are not known here",
  )
  // No statistics stored: nothing is invented.
  store(box.runtimeDir, { stats: {} })
  const none = data(await send(host, "runtime_state"))["usage"]
  assert.ok(!("messages_sent" in none) && !("messages_by_priority" in none))
})

test("history: missing and torn lines are fine, a damaged or linked folder is unavailable, an unstored agent is not found", async (t) => {
  const box = sandbox(t)
  store(box.runtimeDir, { agents: [agent(), agent({ id: "agt_a1", is_master: false, name: "A1" })] })
  const host = box.host()
  host.select(box.project)
  // Missing history: empty.
  assert.deepEqual(data(await send(host, "runtime_transcript", { agent_id: "master" }))["items"], [])
  // Valid history with a torn last line: the valid entries are shown, the torn one skipped.
  const dir = join(box.runtimeDir, "agents", "master")
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, "conversation.jsonl"),
    JSON.stringify({ at: 1, message: { role: "user", content: "hello" }, source: "user" }) +
      "\n" +
      JSON.stringify({ at: 2, message: { role: "assistant", content: "hi" } }) +
      "\n{ torn",
  )
  const items = data(await send(host, "runtime_transcript", { agent_id: "master" }))["items"] as any[]
  assert.deepEqual(
    items.map((i) => i.text),
    ["hello", "hi"],
  )
  // Not a stored agent, and not a safe id.
  assert.equal((await send(host, "runtime_transcript", { agent_id: "agt_zzz" })).ok, false)
  assert.equal((await send(host, "runtime_transcript", { agent_id: "../x" })).ok, false)
  // The agent's folder is a plain file: unavailable, not empty.
  mkdirSync(join(box.runtimeDir, "agents"), { recursive: true })
  writeFileSync(join(box.runtimeDir, "agents", "agt_a1"), "not a folder")
  const damaged = await send(host, "runtime_transcript", { agent_id: "agt_a1" })
  assert.equal(damaged.ok, false)
  assert.ok(!JSON.stringify(damaged).includes(box.project), "no path in the refusal")
  // A link where a folder belongs is unavailable too (where links can be made here).
  try {
    rmSync(join(box.runtimeDir, "agents", "agt_a1"))
    symlinkSync(box.config, join(box.runtimeDir, "agents", "agt_a1"), "junction")
    assert.equal((await send(host, "runtime_transcript", { agent_id: "agt_a1" })).ok, false)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error
  }
})

test("unreadable storage is reported without its content, whatever is wrong with it", async (t) => {
  for (const make of [
    (runtime: string) => {
      mkdirSync(runtime, { recursive: true })
      writeFileSync(join(runtime, "state.json"), "{ not json MARKER-" + MARKER)
    },
    (runtime: string) => {
      mkdirSync(runtime, { recursive: true })
      writeFileSync(join(runtime, "state.json"), JSON.stringify({ schema_version: 9, agents: [] }))
    },
    (runtime: string) => {
      mkdirSync(runtime, { recursive: true })
      writeFileSync(join(runtime, "state.json"), JSON.stringify({ schema_version: 1, agents: "no" }))
    },
    (runtime: string) => {
      mkdirSync(join(runtime, "state.json"), { recursive: true }) // a folder where the file belongs
    },
  ]) {
    const box = sandbox(t)
    make(box.runtimeDir)
    const host = box.host()
    host.select(box.project)
    const reply = await send(host, "runtime_state")
    assert.equal(reply.ok, true)
    assert.equal(data(reply)["activation"], "unreadable")
    assert.equal(data(reply)["ready"], false)
    assert.ok(!JSON.stringify(reply).includes(MARKER), "no stored text in the answer")
    assert.equal(data(reply)["project"], null)
    const encodedPath = JSON.stringify(box.project).slice(1, -1)
    assert.ok(!JSON.stringify(reply).includes(encodedPath), "no path in the answer")
    assert.equal(existsSync(join(box.runtimeDir, "runtime.lock")), false)
  }
  // A link where the runtime folder belongs.
  const box = sandbox(t)
  mkdirSync(join(box.project, ".opencomms"), { recursive: true })
  try {
    symlinkSync(box.config, join(box.project, ".opencomms", "runtime"), "junction")
    const host = box.host()
    host.select(box.project)
    assert.equal(data(await send(host, "runtime_state"))["activation"], "unreadable")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error
  }
})

test("a state read that finishes after the workspace changed is refused, not returned as current", async (t) => {
  const box = sandbox(t)
  const other = join(box.root, "other")
  mkdirSync(other)
  for (const change of ["select another", "there and back", "close"] as const) {
    let release: () => void = () => undefined
    let started: () => void = () => undefined
    const began = new Promise<void>((resolve) => (started = resolve))
    const gate = new Promise<void>((resolve) => (release = resolve))
    const backend = new MemoryBackend()
    const list = backend.list.bind(backend)
    backend.list = async () => {
      started()
      await gate // the credential listing is held until the workspace has changed
      return list()
    }
    const project = join(box.root, "project-" + change.replaceAll(" ", "-"))
    mkdirSync(project)
    const host = box.host({ deps: { credentials: new CredentialStore(backend, {}) } })
    host.select(project)
    assert.equal((await send(host, "runtime_control", { action: "activate" })).ok, true)
    const pending = send(host, "runtime_state")
    await began
    if (change === "select another") host.select(other)
    else if (change === "there and back") {
      host.select(other)
      host.select(project)
    } else await host.close()
    release()
    const reply = await pending
    assert.equal(reply.ok, false, change)
    assert.match(String(reply.message), /workspace changed/i, change)
  }
})

test("an explicit activation opens the runtime, and the first read after it reports what is true", async (t) => {
  const box = sandbox(t)
  store(box.runtimeDir, { messages: [] })
  const host = box.host()
  host.select(box.project)
  assert.equal(data(await send(host, "runtime_state"))["active"], false)
  assert.equal((await send(host, "runtime_control", { action: "activate" })).ok, true)
  assert.ok(host.open instanceof NativeRuntime)
  const state = data(await send(host, "runtime_state"))
  assert.deepEqual([state["active"], state["activation"], state["passive"]], [true, "active", false])
  assert.ok(existsSync(join(box.runtimeDir, "runtime.lock")))
})
