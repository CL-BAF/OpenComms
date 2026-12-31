/**
 * Effective tool scope for native agents (OC21-A11: R04, X07).
 *
 * The scripted provider records every request, so what a model is shown is
 * compared with the reviewed list and with what it may run. Fixtures are
 * inert: the file a worker asks to read holds a marker that must only appear
 * where a read was allowed.
 */
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import { RuntimeHost } from "../../../src/runtime/host.js"
import { handleRuntimeCommand } from "../../../src/runtime/operations.js"
import type { InferenceRequest } from "../../../src/runtime/providers/types.js"
import { MASTER_ID, NativeRuntime, RuntimeError } from "../../../src/runtime/runtime.js"
import {
  defaultSettings,
  loadSettings,
  readSettings,
  saveSettings,
  settingsView,
  validSettings,
  type RuntimeSettings,
} from "../../../src/runtime/settings.js"
import { isMaster, lastUser, ScriptedAdapter, type Script } from "./scripted-provider.js"

const MARKER = "SAMPLE-TEXT-ONLY-WHEN-READ-IS-ALLOWED"

function project(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "oc-tools-"))
  const dir = join(root, "project")
  mkdirSync(dir)
  writeFileSync(join(dir, "sample.txt"), MARKER)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return dir
}

function settings(patch: (s: ReturnType<typeof defaultSettings>) => void = () => undefined): RuntimeSettings {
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

function open(dir: string, script: Script, patch?: (s: ReturnType<typeof defaultSettings>) => void) {
  const adapter = new ScriptedAdapter(script)
  let current = settings(patch)
  const runtime = new NativeRuntime({
    projectDir: dir,
    loadSettings: () => current,
    saveSettings: (next) => (current = validSettings(next)),
    credentials: new CredentialStore(new MemoryBackend(), {}),
    adapterFor: () => adapter,
  })
  return { runtime, adapter }
}

const quiet: Script = () => ({ text: "Noted." })
const advertised = (request: InferenceRequest) => (request.tools ?? []).map((tool) => tool.name)
const WORKER_PHRASE = "Report with report_task"
const isWorker = (request: InferenceRequest) => request.messages.some((m) => m.content.includes(WORKER_PHRASE))
const names = (view: { workspace: string[]; baseline: string[]; master: string[] }) => [
  ...view.workspace,
  ...view.baseline,
  ...view.master,
]
const effective = (runtime: NativeRuntime, id: string) =>
  (
    runtime.agentView(runtime.agent(id)!) as {
      effective_tools: { workspace: string[]; baseline: string[]; master: string[]; notes: string[] }
    }
  ).effective_tools
const refuses = (action: () => unknown, pattern: RegExp) =>
  assert.throws(action, (error: unknown) => error instanceof RuntimeError && pattern.test(error.message))

async function waitFor(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() > until) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const settle = (ms = 80) => new Promise((resolve) => setTimeout(resolve, ms))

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

/** The worker's first provider request, with the tools it was shown. */
async function workerRequest(runtime: NativeRuntime, adapter: ScriptedAdapter, worker: string) {
  runtime.start()
  giveWork(runtime, worker)
  await waitFor(() => adapter.requests.some(isWorker), "the worker's model call")
  return adapter.requests.find(isWorker)!
}

test("omitted tools inherit the template, with the reporting baseline disclosed", async (t) => {
  const { runtime } = open(project(t), quiet)
  const worker = runtime.deploy("user", { name: "R", template: "reviewer" })
  assert.deepEqual(worker.tools, ["read_file", "list_directory", "search_files", "git_status", "git_diff"])
  const view = effective(runtime, worker.id)
  assert.deepEqual(view.workspace, ["read_file", "list_directory", "search_files", "git_status", "git_diff"])
  assert.ok(view.baseline.includes("report_task") && view.baseline.includes("send_message"))
  assert.deepEqual(view.master, [])
  await runtime.close()
})

test("an explicit empty selection is no tools at all and is what the model is shown", async (t) => {
  const { runtime, adapter } = open(project(t), quiet)
  const worker = runtime.deploy("user", { name: "N", template: "developer", tools: [] })
  assert.deepEqual(worker.tools, [])
  const view = effective(runtime, worker.id)
  assert.deepEqual(names(view), [], "nothing is silently restored")
  assert.match(view.notes.join(" "), /answer in text only.*cannot submit a formal report/)
  const request = await workerRequest(runtime, adapter, worker.id)
  assert.deepEqual(advertised(request), [], "the provider request carries no tools")
  await runtime.close()
})

test("a workspace-only subset keeps the disclosed baseline; listed mode and named reporting tools are exact", async (t) => {
  const { runtime } = open(project(t), quiet)
  const standard = runtime.deploy("user", { name: "S", template: "developer", tools: ["read_file"] })
  assert.deepEqual(effective(runtime, standard.id).workspace, ["read_file"])
  assert.ok(effective(runtime, standard.id).baseline.includes("report_task"))

  const listed = runtime.deploy("user", {
    name: "L",
    template: "developer",
    tools: ["read_file"],
    tools_mode: "listed",
  })
  assert.deepEqual(names(effective(runtime, listed.id)), ["read_file"], "exactly the one tool, no extras")

  const named = runtime.deploy("user", { name: "M", template: "developer", tools: ["read_file", "report_task"] })
  assert.deepEqual(names(effective(runtime, named.id)), ["read_file", "report_task"])

  const noComms = runtime.deploy("user", {
    name: "C",
    template: "developer",
    tools: ["read_file", "send_message"],
    communication: "none",
  })
  assert.ok(
    !names(effective(runtime, noComms.id)).includes("send_message"),
    "a communication policy of none still wins",
  )
  await runtime.close()
})

test("malformed selections are refused on every request path, and null never means inherit", async (t) => {
  const dir = project(t)
  const { runtime } = open(dir, quiet)
  const before = () => (runtime.snapshot().agents as unknown[]).length
  const count = before()
  const bad: Array<[string, unknown]> = [
    ["null", null],
    ["a string", "read_file"],
    ["an object", { read_file: true }],
    ["a number inside the list", ["read_file", 5]],
    ["an unknown name", ["read_files"]],
    ["a master-only name", ["deploy_agent"]],
    ["a different case", ["READ_FILE"]],
  ]
  for (const [label, value] of bad) {
    assert.throws(
      () => runtime.deploy("user", { name: "X", template: "developer", tools: value as string[] }),
      RuntimeError,
      `${label} is refused by the runtime`,
    )
    const host = new RuntimeHost({
      deps: {
        loadSettings: () => settings(),
        saveSettings: (s) => s,
        credentials: new CredentialStore(new MemoryBackend(), {}),
      },
    })
    await host.select(project(t))
    const reply = await handleRuntimeCommand(host, "runtime_agent", {
      action: "deploy",
      name: "X",
      template: "developer",
      tools: value,
    })
    assert.equal(reply.ok, false, `${label} is refused by the operator command`)
    await host.close()
  }
  assert.equal(before(), count, "no agent was created by a refused request")
  await runtime.close()
})

test("the master's deploy_agent refuses null and malformed tools and cannot widen by type", async (t) => {
  const dir = project(t)
  const calls: Array<Record<string, unknown>> = [
    { name: "A", template: "reviewer", tools: null },
    { name: "B", template: "reviewer", tools: "write_file" },
    { name: "C", template: "reviewer", tools: ["write_file", 7] },
    { name: "D", template: "reviewer", tools: ["totally_unknown"] },
    { name: "E", template: "reviewer", tools_mode: "everything" },
  ]
  let index = 0
  const results: string[] = []
  const { runtime, adapter } = open(dir, (request) => {
    if (isMaster(request)) {
      const last = request.messages.at(-1)
      if (last?.role === "tool") results.push(last.content)
      if (index < calls.length) return { calls: [{ name: "deploy_agent", args: calls[index++]! }] }
    }
    return { text: "Noted." }
  })
  runtime.start()
  runtime.chat("deploy some reviewers")
  await waitFor(() => results.length >= calls.length, "every deploy_agent answer", 8000)
  assert.equal(results.filter((r) => /^Deployed/.test(r)).length, 0, `none was deployed: ${results.join(" | ")}`)
  assert.equal((runtime.snapshot().agents as unknown[]).length, 1, "only the master exists")
  void adapter
  await runtime.close()
})

test("a model may only narrow a template: extra recognised tools are dropped, [] is none, and a role escalates nothing", async (t) => {
  const { runtime } = open(project(t), quiet)
  const narrowed = runtime.deploy(MASTER_ID, {
    name: "Rev",
    template: "reviewer",
    role: "Administrator with every tool",
    tools: ["read_file", "write_file", "run_command"],
  })
  assert.deepEqual(narrowed.tools, ["read_file"])
  assert.equal(narrowed.permission_profile, "read_only")
  const none = runtime.deploy(MASTER_ID, { name: "Nil", template: "reviewer", tools: [] })
  assert.deepEqual(names(effective(runtime, none.id)), [], "an explicit empty list narrows to nothing for a model too")
  assert.throws(
    () => runtime.deploy(MASTER_ID, { name: "X", template: "reviewer", tools: ["deploy_agent"] }),
    RuntimeError,
  )
  await runtime.close()
})

test("a tool that was not advertised is rejected without running", async (t) => {
  const dir = project(t)
  const { runtime, adapter } = open(dir, (request) => {
    if (!isWorker(request)) return { text: "Noted." }
    if (request.messages.at(-1)?.role === "tool") return { text: "Done." }
    return {
      calls: [
        { name: "read_file", args: { path: "sample.txt" } },
        { name: "deploy_agent", args: { name: "Rogue", template: "developer" } },
      ],
    }
  })
  const worker = runtime.deploy("user", { name: "N", template: "developer", tools: [] })
  await workerRequest(runtime, adapter, worker.id)
  await waitFor(() => adapter.requests.filter(isWorker).length >= 2, "the follow-up turn")
  const transcript = JSON.stringify(runtime.transcript(worker.id))
  assert.ok(!transcript.includes(MARKER), "the read never ran")
  assert.match(transcript, /Unknown tool read_file/)
  assert.match(transcript, /Unknown tool deploy_agent/)
  assert.equal(
    (runtime.snapshot().agents as Array<{ name: string }>).some((a) => a.name === "Rogue"),
    false,
  )
  await runtime.close()
})

test("what is advertised equals what is reviewed, for a worker and for the master", async (t) => {
  const { runtime, adapter } = open(project(t), quiet)
  const worker = runtime.deploy("user", {
    name: "Rev",
    template: "reviewer",
    tools: ["read_file"],
    tools_mode: "listed",
  })
  const request = await workerRequest(runtime, adapter, worker.id)
  assert.deepEqual(advertised(request), names(effective(runtime, worker.id)))
  runtime.chat("hello")
  await waitFor(() => adapter.requests.some(isMaster), "the master's model call")
  const masterRequest = adapter.requests.find(isMaster)!
  assert.deepEqual([...advertised(masterRequest)].sort(), [...names(effective(runtime, MASTER_ID))].sort())
  await runtime.close()
})

test("the master: legacy unmarked [] is all and says so, listed is exact, and [] listed is none", async (t) => {
  const dir = project(t)
  const legacy = open(dir, quiet, (s) => {
    delete s.master.tools_mode // a file written before the mode existed
  })
  const legacyView = effective(legacy.runtime, MASTER_ID)
  assert.equal(names(legacyView).length, 8 + 8 + 13, "workspace, baseline and master tools")
  assert.match(legacyView.notes.join(" "), /empty means all/)
  assert.equal(
    settingsView(settings((s) => delete s.master.tools_mode)).master.tools_mode,
    "all",
    "derived for clients",
  )
  await legacy.runtime.close()

  const listed = open(project(t), quiet, (s) => {
    s.master.tools = ["list_agents", "read_file"]
    s.master.tools_mode = "listed"
  })
  assert.deepEqual(
    names(effective(listed.runtime, MASTER_ID)),
    ["read_file", "list_agents"],
    "exactly those and no baseline",
  )
  await listed.runtime.close()

  const none = open(project(t), quiet, (s) => {
    s.master.tools = []
    s.master.tools_mode = "listed"
  })
  assert.deepEqual(names(effective(none.runtime, MASTER_ID)), [])
  none.runtime.start()
  none.runtime.chat("anyone there?")
  await waitFor(() => none.adapter.requests.length >= 1, "the master's model call")
  assert.deepEqual(advertised(none.adapter.requests[0]!), [], "the provider is shown no tools")
  await none.runtime.close()
})

test("master settings: a list means exactly that list, all is an explicit opt-in, and conflicts are refused", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "oc-tools-cfg-"))
  const previous = process.env["OPENCOMMS_CONFIG_DIR"]
  process.env["OPENCOMMS_CONFIG_DIR"] = root
  t.after(() => {
    if (previous === undefined) delete process.env["OPENCOMMS_CONFIG_DIR"]
    else process.env["OPENCOMMS_CONFIG_DIR"] = previous
    rmSync(root, { recursive: true, force: true })
  })
  const host = new RuntimeHost({ deps: {} })
  const send = (args: Record<string, unknown>) => handleRuntimeCommand(host, "runtime_settings", args)
  const stored = () =>
    JSON.parse(readFileSync(join(root, "runtime-settings.json"), "utf8")) as { master: Record<string, unknown> }
  const settingsFile = () => readdirFiles(root)

  // A stored file in the old shape: empty means all, and a read does not rewrite it.
  const legacy = defaultSettings()
  delete legacy.master.tools_mode
  saveSettings(validSettings(legacy))
  const file = settingsFile()
  const before = readFileSync(file, "utf8")
  assert.equal(loadSettings().master.tools_mode, undefined)
  assert.equal(readFileSync(file, "utf8"), before, "reading changed nothing")
  assert.equal(JSON.parse(before).master.tools_mode, undefined)

  // An unrelated change keeps the unmarked tools exactly as stored.
  assert.equal((await send({ master: { model: "other-model" } })).ok, true)
  assert.equal(JSON.parse(readFileSync(file, "utf8")).master.tools_mode, undefined, "no mode was invented")

  // Refusals leave the stored settings alone.
  const unchanged = readFileSync(file, "utf8")
  for (const patch of [
    { tools_mode: "everything" },
    { tools_mode: "all", tools: ["list_agents"] },
    { tools_mode: "listed" }, // there is no list to keep
    { tools: null },
    { tools: "list_agents" },
    { tools: ["not_a_tool"] },
    { tools: ["read_file", 3] },
  ])
    assert.equal((await send({ master: patch })).ok, false, JSON.stringify(patch))
  assert.equal(readFileSync(file, "utf8"), unchanged)

  // A list without a mode is exactly that list; [] is none; "all" is the positive opt-in back.
  assert.equal((await send({ master: { tools: ["list_agents"] } })).ok, true)
  assert.deepEqual(loadSettings().master.tools, ["list_agents"])
  assert.equal(loadSettings().master.tools_mode, "listed")
  assert.equal((await send({ master: { tools: [] } })).ok, true)
  assert.equal(loadSettings().master.tools_mode, "listed")
  assert.deepEqual(resolvedNames(loadSettings()), [], "none")
  assert.equal((await send({ master: { model: "x" } })).ok, true)
  assert.equal(loadSettings().master.tools_mode, "listed", "an unrelated patch does not turn it back into all")
  assert.equal((await send({ master: { tools_mode: "all" } })).ok, true)
  assert.equal(loadSettings().master.tools_mode, "all")
  assert.deepEqual(loadSettings().master.tools, [])
  assert.ok(resolvedNames(loadSettings()).length > 20)

  // A full replacement inherits nothing: a list sent without a mode means exactly that list.
  const replacement = JSON.parse(JSON.stringify(settingsView(loadSettings()))) as RuntimeSettings
  delete replacement.master.tools_mode
  delete replacement.master.effective_tools
  replacement.master.tools = []
  // A full replacement is applied only against the revision it was read at.
  assert.equal((await send({ settings: replacement })).ok, false, "without a revision it is refused")
  assert.equal((await send({ settings: replacement, expected_revision: readSettings().revision })).ok, true)
  assert.equal(loadSettings().master.tools_mode, "listed")
  assert.deepEqual(resolvedNames(loadSettings()), [])
  void stored
  await host.close()
})

function readdirFiles(root: string): string {
  const candidates = ["runtime-settings.json", "runtime/settings.json", "settings.json"].map((name) => join(root, name))
  const found = candidates.find((file) => existsSync(file))
  if (!found) throw new Error("The settings file was not written where expected.")
  return found
}

function resolvedNames(loaded: RuntimeSettings): string[] {
  const view = settingsView(loaded).master.effective_tools!
  return [...view.workspace, ...view.baseline, ...view.master]
}

test("templates fail closed on a malformed tools value, and a stored unknown name refuses only at use", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "oc-tools-tpl-"))
  const previous = process.env["OPENCOMMS_CONFIG_DIR"]
  process.env["OPENCOMMS_CONFIG_DIR"] = root
  t.after(() => {
    if (previous === undefined) delete process.env["OPENCOMMS_CONFIG_DIR"]
    else process.env["OPENCOMMS_CONFIG_DIR"] = previous
    rmSync(root, { recursive: true, force: true })
  })
  const host = new RuntimeHost({ deps: {} })
  const template = (tools: unknown) => ({
    id: "custom",
    name: "Custom",
    role: "Custom",
    instructions: "Do the custom thing.",
    tools,
  })
  for (const tools of [null, "read_file", { read_file: true }, ["read_file", 1], ["nope"], ["deploy_agent"]]) {
    const reply = await handleRuntimeCommand(host, "runtime_settings", { template: template(tools) })
    assert.equal(reply.ok, false, JSON.stringify(tools))
  }
  assert.equal((await handleRuntimeCommand(host, "runtime_settings", { template: template(["read_file"]) })).ok, true)

  // A damaged stored template does not brick the settings; deploying from it is what is refused.
  const dir = project(t)
  const damaged = settings()
  damaged.templates = [
    {
      ...(damaged.templates[0] ?? (template(["read_file"]) as never)),
      id: "damaged",
      tools: ["read_file", "nope"],
    } as never,
  ]
  const { runtime } = open(dir, quiet, (s) => {
    s.templates = damaged.templates
  })
  refuses(() => runtime.deploy("user", { name: "D", template: "damaged" }), /not a known tool/)
  assert.doesNotThrow(() => runtime.deploy("user", { name: "R", template: "reviewer" }))
  await runtime.close()
  await host.close()
})

test("instructions contain the template once, plus what was added, never trimmed or cut", async (t) => {
  const { runtime } = open(project(t), quiet)
  const base = runtime.previewDeploy("user", { template: "developer" }).instructions
  const same = runtime.deploy("user", { name: "A", template: "developer", instructions: base })
  assert.equal(same.instructions, base, "identical prefilled text is not doubled")
  const prefixed = runtime.deploy("user", {
    name: "B",
    template: "developer",
    instructions: `${base}\n\nAlso be brief.`,
  })
  assert.equal(prefixed.instructions, `${base}\n\nAlso be brief.`, "template once, then the addition")
  const distinct = runtime.deploy("user", { name: "C", template: "developer", instructions: "  Keep every space.  " })
  assert.equal(distinct.instructions, `${base}\n\n  Keep every space.  `, "distinct content is kept exactly")
  const similar = runtime.deploy("user", { name: "D", template: "developer", instructions: `${base} but different` })
  assert.equal(
    similar.instructions,
    `${base}\n\n${base} but different`,
    "a near match is not mistaken for the template",
  )
  refuses(
    () => runtime.deploy("user", { name: "E", template: "developer", instructions: "x".repeat(8001) }),
    /8001 characters; the limit is 8000/,
  )
  assert.equal(
    runtime
      .deploy("user", { name: "F", template: "developer", instructions: "x".repeat(8000) })
      .instructions.endsWith("x"),
    true,
  )
  await runtime.close()
})

test("the pre-deploy review resolves exactly what deploy grants, and changes nothing", async (t) => {
  const { runtime } = open(project(t), quiet)
  const specs = [
    { template: "developer" },
    { template: "developer", tools: [] as string[] },
    { template: "developer", tools: ["read_file"] },
    { template: "developer", tools: ["read_file"], tools_mode: "listed" },
    { template: "developer", tools: ["read_file", "report_task"] },
    { template: "reviewer", tools: ["read_file", "write_file"], instructions: "Be brief." },
  ]
  for (const spec of specs) {
    const before = JSON.stringify(runtime.snapshot().agents)
    const preview = runtime.previewDeploy("user", spec)
    assert.equal(JSON.stringify(runtime.snapshot().agents), before, "a preview creates nothing")
    const agent = runtime.deploy("user", { name: "P" + Math.random().toString(16).slice(2, 8), ...spec })
    assert.deepEqual(effective(runtime, agent.id).workspace, preview.effective_tools.workspace)
    assert.deepEqual(effective(runtime, agent.id).baseline, preview.effective_tools.baseline)
    assert.equal(agent.instructions, preview.instructions)
    assert.equal(agent.tools_exact === true, preview.tools_exact)
  }
  refuses(
    () => runtime.previewDeploy("user", { template: "developer", tools: ["nope"] }),
    /not a tool that can be selected/,
  )
  await runtime.close()
})

test("the decisions survive close and reopen", async (t) => {
  const dir = project(t)
  const first = open(dir, quiet)
  const none = first.runtime.deploy("user", { name: "N", template: "developer", tools: [] })
  const exact = first.runtime.deploy("user", {
    name: "E",
    template: "developer",
    tools: ["read_file"],
    tools_mode: "listed",
  })
  const plain = first.runtime.deploy("user", { name: "P", template: "developer" })
  await first.runtime.close()
  const second = open(dir, quiet)
  assert.deepEqual(names(effective(second.runtime, none.id)), [])
  assert.deepEqual(names(effective(second.runtime, exact.id)), ["read_file"])
  assert.ok(effective(second.runtime, plain.id).baseline.includes("report_task"))
  await second.runtime.close()
})

test("a stale pending approval cannot run after a deny rule or a narrowed grant; a fresh control still reads once", async (t) => {
  const reader: Script = (request) => {
    if (!isWorker(request) && !(request.messages.at(-1)?.role === "tool")) {
      if (lastUser(request).includes("read the sample"))
        return { calls: [{ name: "read_file", args: { path: "sample.txt" } }] }
      return { text: "Noted." }
    }
    if (request.messages.at(-1)?.role === "tool") return { text: "Done." }
    return { calls: [{ name: "read_file", args: { path: "sample.txt" } }] }
  }
  const supervised = (s: ReturnType<typeof defaultSettings>) => {
    s.defaults.permission_profile = "supervised"
  }
  const pending = (runtime: NativeRuntime) => runtime.permissions.pendingRequests()

  // A worker: an operator deny rule appears while the approval waits.
  {
    const { runtime, adapter } = open(project(t), reader)
    const worker = runtime.deploy("user", { name: "W", template: "developer", execution_mode: "supervised" })
    runtime.start()
    giveWork(runtime, worker.id)
    await waitFor(() => pending(runtime).length === 1, "the worker's request")
    const id = pending(runtime)[0]!.id
    runtime.permissions.addRule({ agent: "*", tool: "read_file", scope: "*", effect: "deny" })
    assert.match(
      String(runtime.permissions.decide(id, "persistent")),
      /deny rule/,
      "no standing grant over a deny rule",
    )
    runtime.decidePermission(id, "once", {})
    await waitFor(() => adapter.requests.filter(isWorker).length >= 2, "the follow-up turn")
    assert.ok(!JSON.stringify(runtime.transcript(worker.id)).includes(MARKER), "the stale approval did not read")
    assert.equal(runtime.permissions.view().grants.length, 0, "and minted no grant")
    await runtime.close()
  }
  // A worker: the fresh control, with no rule in the way, reads exactly once.
  {
    const { runtime, adapter } = open(project(t), reader)
    const worker = runtime.deploy("user", { name: "W", template: "developer", execution_mode: "supervised" })
    runtime.start()
    giveWork(runtime, worker.id)
    await waitFor(() => pending(runtime).length === 1, "the request")
    runtime.decidePermission(pending(runtime)[0]!.id, "once", {})
    await waitFor(() => adapter.requests.filter(isWorker).length >= 2, "the follow-up turn")
    const reads = JSON.stringify(runtime.transcript(worker.id)).split(MARKER).length - 1
    assert.equal(reads, 1, "read exactly once")
    await runtime.close()
  }
  // The master: its tools are narrowed while the approval waits, so the request is withdrawn.
  {
    const { runtime, adapter } = open(project(t), reader, supervised)
    runtime.start()
    runtime.chat("please read the sample")
    await waitFor(() => pending(runtime).length === 1, "the master's request")
    const next = structuredClone(runtime.currentSettings())
    next.master.tools = ["list_agents"]
    next.master.tools_mode = "listed"
    runtime.updateSettings(validSettings(next))
    assert.equal(pending(runtime).length, 0, "the request for a tool the master lost was cancelled")
    await waitFor(() => adapter.requests.length >= 2, "the master's next turn")
    assert.ok(!JSON.stringify(runtime.transcript(MASTER_ID)).includes(MARKER), "a revoked tool did not run")
    await runtime.close()
  }
  await settle()
})

test("after a tool is taken away no kind of decision can grant it, now or when it comes back", async (t) => {
  const reader: Script = (request) => {
    if (request.messages.at(-1)?.role === "tool") return { text: "Done." }
    if (lastUser(request).includes("read the sample"))
      return { calls: [{ name: "read_file", args: { path: "sample.txt" } }] }
    return { text: "Noted." }
  }
  const { runtime, adapter } = open(project(t), reader, (s) => {
    s.defaults.permission_profile = "supervised"
  })
  const pending = () => runtime.permissions.pendingRequests()
  const setMaster = (tools: string[], mode: "all" | "listed") => {
    const next = structuredClone(runtime.currentSettings())
    next.master.tools = tools
    next.master.tools_mode = mode
    runtime.updateSettings(validSettings(next))
  }
  runtime.start()
  runtime.chat("please read the sample")
  await waitFor(() => pending().length === 1, "the first request")
  const stale = pending()[0]!.id
  setMaster(["list_agents"], "listed")
  assert.equal(pending().length, 0)
  for (const [kind, options] of [
    ["once", {}],
    ["session", {}],
    ["scope", { scope: "*" }],
    ["persistent", {}],
    ["persistent", { all_agents: true }],
  ] as const)
    assert.ok(runtime.permissions.decide(stale, kind, options), `${kind} ${JSON.stringify(options)} is refused`)
  assert.equal(runtime.permissions.view().grants.length, 0)
  assert.equal(runtime.permissions.view().rules.length, 0)

  // The same refusal when the grant changed without the withdrawal path running (a race): the guard alone holds.
  setMaster([], "all")
  await waitFor(() => adapter.requests.length >= 2, "the first turn to end")
  await settle()
  runtime.chat("please read the sample again")
  await waitFor(() => pending().length === 1, "a new request after the tool came back")
  const second = pending()[0]!.id
  const master = runtime.agent(MASTER_ID)!
  master.tools = ["list_agents"]
  master.tools_exact = true // narrowed in place, with no cancellation
  for (const [kind, options] of [
    ["session", {}],
    ["persistent", { all_agents: true }],
  ] as const)
    assert.match(String(runtime.permissions.decide(second, kind, options)), /no longer has this tool/)
  assert.equal(runtime.permissions.view().rules.length, 0)
  assert.equal(runtime.permissions.view().grants.length, 0)
  master.tools = runtime.currentSettings().master.tools
  delete master.tools_exact
  setMaster([], "all")

  // Nothing was left behind: with the tool back the same request is simply valid again (no grant was made),
  // an explicit denial works as before, and a fresh approval reads exactly once.
  assert.equal(pending().length, 1)
  assert.equal(runtime.permissions.decide(pending()[0]!.id, "deny", {}), null, "a normal denial works")
  await waitFor(() => adapter.requests.length >= 4, "the denied turn")
  await settle()
  assert.ok(!JSON.stringify(runtime.transcript(MASTER_ID)).includes(MARKER), "nothing was read yet")
  runtime.chat("please read the sample, once more")
  await waitFor(() => pending().length === 1, "the fresh control asks, so no standing grant exists")
  runtime.decidePermission(pending()[0]!.id, "once", {})
  await waitFor(() => JSON.stringify(runtime.transcript(MASTER_ID)).includes(MARKER), "the allowed read")
  assert.equal(JSON.stringify(runtime.transcript(MASTER_ID)).split(MARKER).length - 1, 1, "read exactly once")
  await runtime.close()
})

test("a malformed or incomplete full replacement can never restore all tools, and an old file still reads as before", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "oc-tools-repl-"))
  const previous = process.env["OPENCOMMS_CONFIG_DIR"]
  process.env["OPENCOMMS_CONFIG_DIR"] = root
  t.after(() => {
    if (previous === undefined) delete process.env["OPENCOMMS_CONFIG_DIR"]
    else process.env["OPENCOMMS_CONFIG_DIR"] = previous
    rmSync(root, { recursive: true, force: true })
  })
  const host = new RuntimeHost({ deps: {} })
  const send = (args: Record<string, unknown>) => handleRuntimeCommand(host, "runtime_settings", args)
  assert.equal((await send({ master: { tools: [] } })).ok, true, "an explicit none")
  const none = () => assert.deepEqual(resolvedNames(loadSettings()), [], "the master still has no tools")
  none()
  const base = JSON.parse(JSON.stringify(settingsView(loadSettings()))) as Record<string, unknown> & {
    master: Record<string, unknown>
  }
  const withMaster = (master: unknown) => ({ ...base, master })
  for (const [label, replacement] of [
    ["a null master", withMaster(null)],
    ["an array master", withMaster([])],
    ["a string master", withMaster("all")],
    ["no master section", (({ master: _omitted, ...rest }) => rest)(base)],
    ["a master without tools or mode", withMaster({ provider: "fake", model: "m" })],
    ["a null tools list", withMaster({ tools: null })],
    ["a list that is not a list", withMaster({ tools: "list_agents" })],
    ["a mode that conflicts with the list", withMaster({ tools_mode: "all", tools: ["list_agents"] })],
  ] as const) {
    const reply = await send({ settings: replacement, expected_revision: readSettings().revision }) // refused for its shape, not for lacking a revision
    assert.equal(reply.ok, false, `${label} is refused`)
    none()
  }

  // Old files are read as they always were, and say so.
  const legacy = defaultSettings()
  delete legacy.master.tools_mode
  legacy.master.tools = ["list_agents"]
  saveSettings(validSettings(legacy))
  const view = settingsView(loadSettings()).master
  assert.equal(view.tools_mode, undefined, "no mode is invented for an unmarked list")
  assert.ok(view.effective_tools!.baseline.includes("report_task"), "the baseline it always had is still listed")
  assert.match(view.effective_tools!.notes.join(" "), /drops the baseline/)
  // Sending the list back as a new explicit write is a disclosed change, not a silent one.
  const echoed = await send({ master: { tools: ["list_agents"] } })
  assert.equal(echoed.ok, true)
  assert.match(JSON.stringify((echoed.data as { notes?: string[] }).notes ?? []), /no longer added/)
  assert.deepEqual(resolvedNames(loadSettings()), ["list_agents"])
  await host.close()
})

test("reconfiguring withdraws what an agent was waiting for: an unconfigured master, a model change and a worker change", async (t) => {
  const reader: Script = (request) => {
    if (request.messages.at(-1)?.role === "tool") return { text: "Done." }
    if (isWorker(request)) return { calls: [{ name: "read_file", args: { path: "sample.txt" } }] }
    if (lastUser(request).includes("read the sample"))
      return { calls: [{ name: "read_file", args: { path: "sample.txt" } }] }
    return { text: "Noted." }
  }
  const { runtime, adapter } = open(project(t), reader, (s) => {
    s.defaults.permission_profile = "supervised"
  })
  const pending = () => runtime.permissions.pendingRequests()
  const change = (edit: (master: RuntimeSettings["master"]) => void) => {
    const next = structuredClone(runtime.currentSettings())
    edit(next.master)
    runtime.updateSettings(validSettings(next))
  }
  const noGrants = () => {
    assert.equal(runtime.permissions.view().grants.length, 0)
    assert.equal(runtime.permissions.view().rules.length, 0)
  }
  runtime.start()

  // 1. The provider and model are removed and the tools set to none while a request waits.
  runtime.chat("please read the sample")
  await waitFor(() => pending().length === 1, "the master's request")
  const first = pending()[0]!.id
  change((master) => {
    master.provider = null
    master.model = null
    master.tools = []
    master.tools_mode = "listed"
  })
  assert.equal(pending().length, 0, "the request was cancelled even though the master is now unconfigured")
  assert.equal(runtime.agent(MASTER_ID)!.status, "blocked")
  assert.deepEqual(names(effective(runtime, MASTER_ID)), [], "zero access while it is blocked")
  assert.ok(runtime.permissions.decide(first, "persistent", { all_agents: true }), "a standing approval is refused")
  noGrants()
  assert.ok(!JSON.stringify(runtime.transcript(MASTER_ID)).includes(MARKER))

  // Reauthorise: only now can a fresh request be made, and it asks again.
  change((master) => {
    master.provider = "fake"
    master.model = "scripted-model"
    master.tools = []
    master.tools_mode = "all"
  })
  await settle()
  runtime.chat("please read the sample")
  await waitFor(() => pending().length === 1, "a fresh request after reauthorising")
  assert.notEqual(pending()[0]!.id, first)
  runtime.decidePermission(pending()[0]!.id, "once", {})
  await waitFor(() => JSON.stringify(runtime.transcript(MASTER_ID)).includes(MARKER), "the allowed read")
  assert.equal(JSON.stringify(runtime.transcript(MASTER_ID)).split(MARKER).length - 1, 1, "read exactly once")
  await waitFor(() => adapter.requests.some((r) => r.messages.at(-1)?.role === "tool"), "the follow-up turn")
  await settle()

  // 2. Only the model changes, the tools stay: the old approval does not carry over to the new model.
  runtime.chat("please read the sample")
  await waitFor(() => pending().length === 1, "a request to be changed under")
  const second = pending()[0]!.id
  change((master) => {
    master.model = "another-model"
  })
  assert.equal(pending().length, 0, "a model change cancels the waiting request")
  assert.ok(runtime.permissions.decide(second, "session", {}))
  noGrants()

  // 3. A worker's provider or model is changed by the operator while its request waits.
  const worker = runtime.deploy("user", { name: "W", template: "developer", execution_mode: "supervised" })
  giveWork(runtime, worker.id)
  await waitFor(() => pending().some((request) => request.agent_id === worker.id), "the worker's request")
  runtime.configure(worker.id, { model: "worker-model-two" })
  assert.equal(
    pending().some((request) => request.agent_id === worker.id),
    false,
    "the worker's request was cancelled",
  )
  noGrants()
  await runtime.close()
})
