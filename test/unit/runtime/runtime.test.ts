import assert from "node:assert/strict"
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import { MASTER_ID, NativeRuntime, RuntimeError } from "../../../src/runtime/runtime.js"
import { taskStateIssue } from "../../../src/runtime/task-assignment.js"
import { defaultSettings, validSettings, type RuntimeSettings } from "../../../src/runtime/settings.js"
import { owned, type Gate } from "./native-budget-reservation-resolve-console-fixture.js"
import { isMaster, lastToolResult, lastUser, ScriptedAdapter, type Script } from "./scripted-provider.js"

/** Runtimes opened by a test, closed (newest first) before its project folder is removed. */
const openRuntimes = new WeakMap<TestContext, NativeRuntime[]>()

function project(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "oc-rt-"))
  const dir = join(root, "project")
  mkdirSync(dir)
  t.after(async () => {
    const runtimes = openRuntimes.get(t) ?? []
    try {
      for (const runtime of runtimes.reverse()) await runtime.close()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  return dir
}

function settings(patch: (s: RuntimeSettings) => void = () => undefined): RuntimeSettings {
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

function make(t: TestContext, dir: string, script: Script, patch?: (s: RuntimeSettings) => void, start = true) {
  const adapter = new ScriptedAdapter(script)
  let current = settings(patch)
  const runtime = new NativeRuntime({
    projectDir: dir,
    loadSettings: () => current,
    saveSettings: (s) => (current = validSettings(s)),
    credentials: new CredentialStore(new MemoryBackend(), {}),
    adapterFor: () => adapter,
  })
  if (start) runtime.start()
  openRuntimes.set(t, [...(openRuntimes.get(t) ?? []), runtime])
  return { runtime, adapter }
}

async function waitFor(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() > until) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

/** Master deploys a developer, assigns it a task; the developer writes a file
 * and reports. Used by several tests. */
const delegation: Script = (req) => {
  const last = lastToolResult(req)
  if (isMaster(req)) {
    if (last.startsWith("Deployed")) {
      const id = /as (agt_[0-9a-f]+)/.exec(last)![1]!
      return {
        calls: [
          {
            name: "create_task",
            args: {
              title: "Write out.txt",
              description: "Write hi to out.txt",
              criteria: ["out.txt contains hi"],
              assign_to: id,
            },
          },
        ],
      }
    }
    if (last.startsWith("Created")) return { text: "Assigned the work." }
    if (lastUser(req).includes("build it") && !last)
      return { calls: [{ name: "deploy_agent", args: { name: "Dev", template: "developer" } }] }
    return { text: "Noted." }
  }
  if (!last) return { calls: [{ name: "write_file", args: { path: "out.txt", content: "hi" } }] }
  if (last.startsWith("Wrote")) {
    const task = /Task (task_[0-9a-f]+)/.exec(req.messages.map((m) => m.content).join("\n"))![1]!
    return {
      calls: [
        {
          name: "report_task",
          args: { task_id: task, status: "completed", summary: "Wrote the file.", evidence: "out.txt" },
        },
      ],
    }
  }
  if (last.includes("denied")) return { text: "I could not write the file." }
  return { text: "Finished." }
}

test("the master replies to the user and the reply streams as events", async (t) => {
  const dir = project(t)
  const { runtime } = make(t, dir, () => ({ text: "Hello, operator." }))
  const deltas: string[] = []
  runtime.subscribe((e) => {
    if (e.type === "text_delta" && e.agent_id === MASTER_ID) deltas.push(String(e.data.delta))
  })
  runtime.chat("hi")
  await waitFor(() => runtime.transcript(MASTER_ID).some((i) => i.kind === "assistant"), "master reply")
  assert.equal(deltas.join(""), "Hello, operator.")
  assert.deepEqual(
    runtime.transcript(MASTER_ID).map((i) => i.kind),
    ["user", "assistant"],
  )
})

test("delegated work waits for permission, runs only after approval and reports back", async (t) => {
  const dir = project(t)
  const { runtime } = make(t, dir, delegation)
  runtime.chat("build it")
  await waitFor(() => runtime.permissions.pendingRequests().length === 1, "permission request")
  const [request] = runtime.permissions.pendingRequests()
  assert.equal(request!.tool, "write_file")
  assert.equal(request!.scope, "out.txt")
  const worker = runtime.agent(request!.agent_id)!
  assert.equal(worker.status, "waiting_permission")
  assert.equal(existsSync(join(dir, "out.txt")), false, "nothing is written before the decision")
  runtime.decidePermission(request!.id, "once", {})
  await waitFor(
    () => (runtime.snapshot().tasks as Array<{ status: string }>).some((x) => x.status === "completed"),
    "task completion",
  )
  assert.equal(readFileSync(join(dir, "out.txt"), "utf8"), "hi")
  await waitFor(
    () => runtime.transcript(MASTER_ID).some((i) => i.kind === "peer" && String(i.text).includes("completed")),
    "report to master",
  )
  const audit = runtime.permissions.auditTail()
  assert.ok(audit.some((a) => a.type === "decided" && a.detail === "once"))
  assert.ok(audit.some((a) => a.type === "executed" && a.tool === "write_file"))
  assert.throws(
    () => runtime.decidePermission(request!.id, "once", {}),
    /already approved/,
    "a second decision is refused",
  )
})

test("a worker cannot spend an approval after a policy restore before the file operation", async (t) => {
  const dir = project(t)
  const { runtime } = make(t, dir, delegation)
  runtime.chat("build it")
  await waitFor(() => runtime.permissions.pendingRequests().length === 1, "permission request")
  const request = runtime.permissions.pendingRequests()[0]!
  runtime.decidePermission(request.id, "once", {})
  // The worker resumes on the next turn. Restore a policy in this interval.
  const file = join(dir, ".opencomms", "runtime", "permissions.json")
  const restored = JSON.stringify({
    schema_version: 1,
    rules: [{ id: "rule_restore", agent: "*", tool: "write_file", scope: "*", effect: "deny", created_at: 1 }],
  })
  writeFileSync(file, restored)
  await waitFor(
    () => runtime.permissions.auditTail().some((row) => row.type === "refused" && row.tool === "write_file"),
    "call withheld after restore",
  )
  assert.equal(existsSync(join(dir, "out.txt")), false)
  assert.equal(runtime.permissions.view().storage_unverified, true)
  assert.equal(readFileSync(file, "utf8"), restored)
})

test("a denied workspace path gives the worker the same refusal regardless of existence or type", async (t) => {
  const dir = project(t)
  mkdirSync(join(dir, "Private"))
  mkdirSync(join(dir, "Private", "folder"))
  writeFileSync(join(dir, "Private", "regular.txt"), "synthetic contents")
  writeFileSync(join(dir, "Private", "linked.txt"), "second synthetic file")
  linkSync(join(dir, "Private", "linked.txt"), join(dir, "extra-link"))
  const calls = [
    ...["regular.txt", "absent.txt", "folder", "linked.txt"].map((file) => ({
      name: "edit_file",
      args: { path: "Private/" + file, old_text: "synthetic", new_text: "change" },
    })),
    { name: "read_file", args: { path: "Private/linked.txt" } },
    { name: "write_file", args: { path: "Private/folder", content: "refused" } },
    { name: "search_files", args: { path: "Private/linked.txt", pattern: "synthetic" } },
    { name: "git_diff", args: { path: "Private/linked.txt" } },
  ]
  const { runtime, adapter } = make(t, dir, (req) =>
    isMaster(req) ? { text: "noted" } : lastToolResult(req) ? { text: "done" } : { calls },
  )
  const id = runtime.deploy("user", {
    template: "developer",
    name: "Worker",
    tools: [...new Set(calls.map((c) => c.name))],
  }).id
  runtime.permissions.addRule({ agent: id, tool: "*", scope: "private/*", effect: "deny" })
  runtime.sendMessage(MASTER_ID, id, "check the denial boundary", "normal", null, null)
  await waitFor(
    () => runtime.transcript(id).some((i) => i.kind === "assistant" && i.text === "done"),
    "worker finished",
  )
  const replies = runtime.transcript(id).filter((i) => i.kind === "tool_result")
  assert.equal(replies.length, calls.length)
  for (const result of replies) {
    assert.match(String(result.text), /denied by policy/)
    assert.equal(result.text, replies[0]!.text)
  }
  assert.equal(runtime.permissions.pendingRequests().length, 0)
  assert.equal(
    runtime.permissions.auditTail().filter((e) => e.agent_id === id && e.type === "refused").length,
    calls.length,
  )
  assert.doesNotMatch(
    JSON.stringify(adapter.requests.map((r) => r.messages)),
    /synthetic contents|second synthetic file|existing regular file|Links are not available/,
  )
  assert.equal(readFileSync(join(dir, "Private", "regular.txt"), "utf8"), "synthetic contents")
})

for (const scope of ["private/record.txt", "private/*"]) {
  test("workspace policy protects aggregate reads and individual tool results for " + scope, async (t) => {
    const dir = project(t)
    const file = join(dir, "private", "record.txt")
    mkdirSync(join(dir, "private"))
    writeFileSync(file, "before")
    writeFileSync(join(dir, "public.txt"), "before")
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", dir, "-c", "core.autocrlf=false", ...args], { windowsHide: true, stdio: "pipe" })
    git("init", "-q")
    git("add", "private/record.txt", "public.txt")
    writeFileSync(file, "fixture restricted-body")
    writeFileSync(join(dir, "public.txt"), "fixture visible-body")
    const calls = [
      { name: "read_file", args: { path: "private/record.txt" } },
      { name: "search_files", args: { pattern: "fixture" } },
      { name: "list_directory", args: { recursive: true } },
      { name: "git_diff", args: {} },
      { name: "git_status", args: {} },
      { name: "git_diff", args: { path: "public.txt" } },
      { name: "search_files", args: { pattern: "fixture", path: "private" } },
      { name: "git_diff", args: { path: "private" } },
    ]
    const { runtime, adapter } = make(t, dir, (req) =>
      isMaster(req) ? { text: "noted" } : lastToolResult(req) ? { text: "done" } : { calls },
    )
    const id = runtime.deploy("user", {
      name: "Reader",
      template: "reviewer",
      tools: [...new Set(calls.map((c) => c.name))],
    }).id
    runtime.permissions.addRule({ agent: "*", tool: "*", scope, effect: "deny" })
    runtime.sendMessage(MASTER_ID, id, "inspect the workspace", "normal", null, null)
    await waitFor(
      () => runtime.transcript(id).some((i) => i.kind === "assistant" && i.text === "done"),
      "the completed review",
    )
    const replies = runtime.transcript(id).filter((i) => i.kind === "tool_result")
    assert.equal(replies.length, calls.length)
    for (const [i, r] of replies.entries()) assert.doesNotMatch(String(r.text), /restricted-body/, calls[i]!.name)
    assert.match(String(replies[0]!.text), /denied/)
    assert.match(String(replies[1]!.text), /visible-body/)
    assert.match(String(replies[2]!.text), /public.txt/)
    assert.doesNotMatch(String(replies[2]!.text), /record.txt/)
    for (const index of [3, 4, 7]) assert.match(String(replies[index]!.text), /denied/)
    assert.match(String(replies[5]!.text), /visible-body/)
    assert.equal(runtime.permissions.pendingRequests().length, 0)
    assert.doesNotMatch(JSON.stringify(adapter.requests.map((r) => r.messages)), /restricted-body/)
  })
}

test("a worker given one-time folder approvals cannot list or search a file requiring its own approval", async (t) => {
  const dir = project(t)
  mkdirSync(join(dir, "docs"))
  writeFileSync(join(dir, "docs", "notes.txt"), "fixture visible-content")
  writeFileSync(join(dir, "docs", "draft.txt"), "fixture separate-approval")
  const calls = [
    { name: "list_directory", args: { path: "docs", recursive: true } },
    { name: "search_files", args: { path: "docs", pattern: "fixture" } },
  ]
  const { runtime, adapter } = make(t, dir, (req) =>
    isMaster(req) ? { text: "noted" } : lastToolResult(req) ? { text: "done" } : { calls },
  )
  const id = runtime.deploy("user", { name: "Reader", template: "reviewer", tools: calls.map((c) => c.name) }).id
  runtime.permissions.addRule({ agent: "*", tool: "*", scope: "docs/*", effect: "ask" })
  runtime.permissions.addRule({ agent: id, tool: "*", scope: "docs/draft.txt", effect: "ask" })
  runtime.sendMessage(MASTER_ID, id, "inspect docs", "normal", null, null)
  for (const call of calls) {
    await waitFor(() => runtime.permissions.pendingRequests().length === 1, call.name)
    const pending = runtime.permissions.pendingRequests()[0]!
    assert.equal(pending.scope, "docs")
    assert.equal(pending.tool, call.name)
    runtime.decidePermission(pending.id, "once", {})
  }
  await waitFor(
    () => runtime.transcript(id).some((i) => i.kind === "assistant" && i.text === "done"),
    "worker finished",
  )
  const results = runtime.transcript(id).filter((i) => i.kind === "tool_result")
  assert.equal(results.length, 2)
  assert.match(String(results[0]!.text), /notes\.txt/)
  assert.match(String(results[1]!.text), /visible-content/)
  assert.doesNotMatch(JSON.stringify(results), /draft\.txt|separate-approval/)
  assert.doesNotMatch(JSON.stringify(adapter.requests.map((r) => r.messages)), /draft\.txt|separate-approval/)
})

test("large reviewed worker writes execute once without putting a partial body in operator events or history", async (t) => {
  const dir = project(t)
  const file = join(dir, "test-file.txt")
  const content = "HEAD-ONLY-IN-REVIEW\n" + "line αβγ\n".repeat(2000) + "TAIL-ONLY-IN-REVIEW"
  const { runtime } = make(t, dir, (req) =>
    isMaster(req)
      ? { text: "Noted." }
      : lastToolResult(req)
        ? { text: "Finished." }
        : {
            text: "Plan.\nWrite an example.",
            calls: [{ name: "write_file", args: { path: "test-file.txt", content } }],
          },
  )
  const events: unknown[] = []
  runtime.subscribe((e) => events.push(e))
  const id = runtime.deploy("user", { template: "developer", name: "Writer", permission_profile: "standard" }).id
  runtime.sendMessage(MASTER_ID, id, "Write the fixture.", "normal", null, null)
  await waitFor(() => runtime.permissions.pendingRequests().length === 1, "file operation")
  const req = runtime.permissions.pendingRequests()[0]!
  assert.equal(req.review_required, true)
  assert.equal(existsSync(file), false)
  assert.throws(() => runtime.decidePermission(req.id, "once", {}), /review/i)
  const details = runtime.permissions.review(req.id)!
  assert.equal(JSON.parse(details.arguments).content, content)
  assert.equal(existsSync(file), false)
  const surface = () =>
    JSON.stringify([events, runtime.snapshot(), runtime.transcript(id), runtime.transcript(MASTER_ID)])
  assert.doesNotMatch(surface(), /HEAD-ONLY-IN-REVIEW|TAIL-ONLY-IN-REVIEW/)
  runtime.decidePermission(req.id, "once", { review_id: details.review_id })
  await runtime.idle(4000)
  assert.equal(readFileSync(file, "utf8"), content)
  assert.equal(runtime.permissions.review(req.id), null)
  assert.throws(() => runtime.decidePermission(req.id, "once", { review_id: details.review_id }))
  assert.equal(runtime.transcript(id).filter((item) => item.kind === "tool_result").length, 1)
  assert.deepEqual(runtime.permissions.view().grants, [])
  assert.doesNotMatch(surface(), /HEAD-ONLY-IN-REVIEW|TAIL-ONLY-IN-REVIEW/)
})

for (const change of ["create", "replace", "edit"] as const) {
  for (const timing of ["during", "after", "unchanged"] as const) {
    test(`workspace file effect ${change} checks the target ${timing} review`, async (t) => {
      const dir = project(t)
      const path = "document.txt"
      const file = join(dir, path)
      const content = "content ".repeat(280)
      const name = change === "edit" ? "edit_file" : "write_file"
      const args = change === "edit" ? { path, old_text: "original", new_text: content } : { path, content }
      if (change !== "create") writeFileSync(file, "original text")
      const { runtime } = make(t, dir, (req) =>
        isMaster(req) || lastToolResult(req) ? { text: "done" } : { calls: [{ name, args }] },
      )
      const id = runtime.deploy("user", { name: "Writer", template: "developer", permission_profile: "standard" }).id
      runtime.sendMessage(MASTER_ID, id, "Update the file.", "normal", null, null)
      await waitFor(() => runtime.permissions.pendingRequests().length === 1, "file review")
      const request = runtime.permissions.pendingRequests()[0]!
      const data = runtime.permissions.review(request.id)!
      assert.equal(request.file_change, change)
      assert.ok(data?.review_id)
      const other = "original copy"
      if (timing === "during") {
        writeFileSync(file, other)
        assert.throws(
          () => runtime.decidePermission(request.id, "persistent", { review_id: data.review_id }),
          /file changed/i,
        )
        assert.equal(runtime.permissions.review(request.id), null)
        const pending = runtime.permissions.pendingRequests()[0]!
        assert.equal(pending.review_required, undefined)
        assert.equal(pending.incomplete, true)
        assert.equal(runtime.permissions.view().rules.length, 0)
        assert.throws(() => runtime.decidePermission(request.id, "once", { review_id: data.review_id }))
        runtime.decidePermission(request.id, "deny", {})
      } else {
        runtime.decidePermission(request.id, "once", { review_id: data.review_id })
        if (timing === "after") writeFileSync(file, other)
      }
      await runtime.idle(4000)
      assert.equal(
        readFileSync(file, "utf8"),
        timing === "unchanged" ? content + (change === "edit" ? " text" : "") : other,
      )
      if (timing === "after")
        assert.match(String(runtime.transcript(id).find((item) => item.kind === "tool_result")?.text), /changed/)
      assert.deepEqual(runtime.permissions.view().grants, [])
    })
  }
}

test("a denied call never runs and the agent is told so", async (t) => {
  const dir = project(t)
  const { runtime } = make(t, dir, delegation)
  runtime.chat("build it")
  await waitFor(() => runtime.permissions.pendingRequests().length === 1, "permission request")
  const [request] = runtime.permissions.pendingRequests()
  runtime.decidePermission(request!.id, "deny", {})
  await waitFor(
    () =>
      runtime.transcript(request!.agent_id).some((i) => i.kind === "assistant" && String(i.text).includes("could not")),
    "denial handled",
  )
  assert.equal(existsSync(join(dir, "out.txt")), false)
  const result = runtime.transcript(request!.agent_id).find((i) => i.kind === "tool_result")
  assert.match(String(result!.text), /denied/)
})

test("a call denied by the agent's profile is refused without asking and never runs", async (t) => {
  const dir = project(t)
  let reviewer = ""
  const { runtime } = make(t, dir, (req) => {
    if (isMaster(req)) return { text: "ok" }
    return lastToolResult(req)
      ? { text: "done" }
      : { calls: [{ name: "write_file", args: { path: "x.txt", content: "no" } }] }
  })
  // The operator gives a read-only reviewer the write tool; its profile still forbids writing.
  reviewer = runtime.deploy("user", { name: "Rev", template: "reviewer", tools: ["read_file", "write_file"] }).id
  assert.equal(runtime.agent(reviewer)!.permission_profile, "read_only")
  runtime.sendMessage(MASTER_ID, reviewer, "write x.txt", "normal", null, null)
  await waitFor(
    () => runtime.transcript(reviewer).some((i) => i.kind === "assistant" && i.text === "done"),
    "denied call handled",
  )
  assert.equal(existsSync(join(dir, "x.txt")), false)
  assert.equal(runtime.permissions.view().history.length, 0, "no request was created")
  const result = runtime.transcript(reviewer).find((i) => i.kind === "tool_result")!
  assert.match(String(result.text), /denied by policy/)
})

test("no tool available to any agent can decide permissions, change policy or raise limits", async (t) => {
  const dir = project(t)
  const { runtime } = make(t, dir, () => ({ text: "ok" }))
  const worker = runtime.deploy("user", { name: "W", template: "general" })
  const names = (id: string) =>
    (runtime as unknown as { toolsFor(a: unknown): Array<{ name: string }> })
      .toolsFor(runtime.agent(id))
      .map((tool) => tool.name)
  const all = [...names(MASTER_ID), ...names(worker.id)]
  assert.ok(all.includes("deploy_agent") && all.includes("write_file"), "sanity: tools are listed")
  for (const name of all)
    assert.doesNotMatch(name, /permission|approve|grant|polic|revoke|setting|limit|credential|decide/i, name)
  assert.ok(!names(worker.id).includes("deploy_agent"), "workers cannot deploy agents")
})

test("the master cannot deploy a worker more permissive than the operator's defaults", async (t) => {
  const dir = project(t)
  const { runtime } = make(t, dir, () => ({ text: "ok" }))
  const capped = runtime.deploy(MASTER_ID, {
    name: "Rev",
    template: "reviewer",
    permission_profile: "trusted",
    tools: ["read_file", "write_file", "run_command"],
  })
  assert.equal(capped.permission_profile, "read_only", "a template's own profile stands when it is stricter")
  assert.deepEqual(capped.tools, ["read_file"], "tools outside the template are dropped for the master")
  const dev = runtime.deploy(MASTER_ID, { name: "Dev", template: "developer", permission_profile: "trusted" })
  assert.equal(dev.permission_profile, "standard", "capped to the operator default")
  const op = runtime.deploy("user", { name: "Op", template: "developer", permission_profile: "trusted" })
  assert.equal(op.permission_profile, "trusted", "the operator may choose any profile")
})

test("token budgets are enforced: the agent is blocked once the limit is reached", async (t) => {
  const dir = project(t)
  const { runtime, adapter } = make(
    t,
    dir,
    () => ({ calls: [{ name: "list_agents", args: {} }], usage: [900, 200] }),
    (s) => {
      s.master.limits = { ...s.master.limits, max_tokens: 1000 }
    },
  )
  runtime.chat("loop")
  await waitFor(() => runtime.agent(MASTER_ID)!.status === "blocked", "blocked by budget")
  assert.match(runtime.agent(MASTER_ID)!.status_detail!, /tokens limit/)
  assert.equal(adapter.requests.length, 1, "no model call after the limit")
})

test("the tool call limit blocks the agent before another step", async (t) => {
  const dir = project(t)
  const { runtime, adapter } = make(
    t,
    dir,
    () => ({ calls: [{ name: "list_agents", args: {} }] }),
    (s) => {
      s.master.limits = { ...s.master.limits, max_tool_calls: 2 }
    },
  )
  runtime.chat("go")
  await waitFor(() => runtime.agent(MASTER_ID)!.status === "blocked", "blocked at the limit")
  assert.match(runtime.agent(MASTER_ID)!.status_detail!, /tool calls limit/)
  assert.equal(runtime.agent(MASTER_ID)!.usage.tool_calls, 2)
  assert.equal(adapter.requests.length, 2)
})

type Row = {
  id: string
  content: string
  requires_ack: boolean
  status: string
  delivered_at: number | null
  acked_at: number | null
}
const rowsOf = (runtime: NativeRuntime, content: string) =>
  (runtime.snapshot().messages as Row[]).filter((m) => m.content === content)
const occurrences = (runtime: NativeRuntime, agent: string, text: string) =>
  (JSON.stringify(runtime.conversations.messages(agent)).match(new RegExp(text, "g")) ?? []).length

test("an urgent message interrupts a model call and is delivered at once", async (t) => {
  // The worker's request hangs under the default token limit, so the abort leaves its attempt UNKNOWN and the capped worker is fenced.
  // The root is owned by the console's own runtime, and the operator acts only through the console's authenticated route.
  const dir = project(t)
  let worker = ""
  const owner = await owned(t, dir, (req, n) => {
    if (isMaster(req)) return { text: "ok" }
    return req.messages.some((m) => m.content.includes("STOP NOW"))
      ? { text: "Stopping." }
      : n > 0
        ? { hang: true }
        : { text: "x" }
  })
  const { runtime, adapter } = { runtime: owner.runtime, adapter: owner.adapter }
  const workerCalls = () => adapter.requests.filter((r) => !isMaster(r)).length
  worker = runtime.deploy("user", { name: "W", template: "general" }).id
  runtime.sendMessage(MASTER_ID, worker, "start the job", "normal", null, null)
  await waitFor(
    () => runtime.agent(worker)!.status === "running" && adapter.requests.some((r) => !isMaster(r)),
    "worker busy",
  )
  const hung = adapter.requests.find((r) => !isMaster(r))!
  const urgentId = runtime.sendMessage(MASTER_ID, worker, "STOP NOW", "urgent", null, null)
  // The active request is aborted at once, and the worker's turn is then HELD behind the unknown attempt.
  await waitFor(() => hung.signal?.aborted === true, "the active request to be aborted", 2000)
  await waitFor(() => runtime.agent(worker)!.status === "blocked", "the interrupted turn to be held")
  await new Promise((r) => setTimeout(r, 400))
  // The exact input is retained once, queued with its acknowledgement required, never delivered and never acknowledged, and no
  // further model request was made for the worker.
  assert.deepEqual(
    rowsOf(runtime, "STOP NOW").map((m) => [m.id, m.status, m.requires_ack, m.delivered_at, m.acked_at]),
    [[urgentId, "queued", true, null, null]],
    "the urgent input was lost, duplicated, delivered or acknowledged",
  )
  assert.equal(workerCalls(), 1, "a request was made behind the unknown attempt")
  assert.equal(
    runtime.transcript(worker).some((i) => i.kind === "assistant" && i.text === "Stopping."),
    false,
  )
  const interrupted = (
    runtime.snapshot()["agents"] as Array<{ id: string; interruptions?: Array<{ id: string; decision: unknown }> }>
  ).find((a) => a.id === worker)!.interruptions!
  assert.equal(interrupted.length, 1)
  assert.equal(interrupted[0]!.decision, null, "the interruption was decided without the operator")
  // Denied to every path but the console, then decided through it: the separate accounting decision, which wakes nothing.
  assert.equal((await owner.denied(worker)).fence.active, true)
  assert.equal((await owner.reconcile(worker)).decision, "no_charge")
  await new Promise((r) => setTimeout(r, 400))
  assert.equal(workerCalls(), 1, "the accounting decision woke the worker")
  assert.equal(rowsOf(runtime, "STOP NOW")[0]!.status, "queued", "the accounting decision consumed the input")
  assert.equal(runtime.agent(worker)!.status, "blocked")
  // Then the explicit interruption choice, and only then the resume, in that order. The choice alone starts nothing.
  runtime.recoverInterruption(worker, interrupted[0]!.id, "decline")
  await new Promise((r) => setTimeout(r, 300))
  assert.equal(workerCalls(), 1, "the interruption choice dispatched a request")
  runtime.setPaused("user", worker, true)
  runtime.setPaused("user", worker, false)
  await waitFor(
    () => runtime.transcript(worker).some((i) => i.kind === "assistant" && i.text === "Stopping."),
    "interrupt handled",
  )
  const urgent = (runtime.snapshot().messages as Array<{ content: string; requires_ack: boolean }>).find(
    (m) => m.content === "STOP NOW",
  )!
  assert.equal(urgent.requires_ack, true, "urgent messages need an acknowledgement")
  // The real queued input reaches the worker exactly once, is still not acknowledged on anyone's behalf, and a real owner
  // replacement neither repeats it nor sends anything.
  const delivered = rowsOf(runtime, "STOP NOW")
  assert.deepEqual([delivered.length, delivered[0]!.id, delivered[0]!.status], [1, urgentId, "delivered"])
  assert.notEqual(delivered[0]!.delivered_at, null)
  assert.equal(delivered[0]!.acked_at, null, "an acknowledgement was inferred")
  assert.equal(occurrences(runtime, worker, "STOP NOW"), 1, "the urgent input is not in the history exactly once")
  assert.equal(workerCalls(), 2, "exactly one more request, for the urgent input")
  const restarted = await owner.restart()
  await new Promise((r) => setTimeout(r, 500))
  assert.notEqual(restarted, runtime)
  assert.equal(workerCalls(), 2, "a restart sent a request")
  assert.equal(rowsOf(restarted, "STOP NOW").length, 1, "a restart duplicated the urgent input")
  assert.equal(occurrences(restarted, worker, "STOP NOW"), 1, "a restart duplicated the history entry")
  assert.equal(rowsOf(restarted, "STOP NOW")[0]!.status, "delivered")
  await owner.close()
})

test("an urgent message to a provider that ignores the abort: the attempt is known, nothing waits for an operator, and the input is delivered at once", async (t) => {
  // The control. The same urgent interrupt, but the request completes with usage after the abort (the provider ignored it), so the
  // attempt ends known and settled. No accounting decision and no interruption choice is needed, and nothing is fenced.
  const dir = project(t)
  let worker = ""
  let gate!: Gate
  const owner = await owned(t, dir, async (req) => {
    if (isMaster(req)) return { text: "ok" }
    if (req.messages.some((m) => m.content.includes("STOP NOW"))) return { text: "Stopping." }
    await gate.wait()
    return { text: "x" }
  })
  gate = owner.gate()
  const { runtime, adapter } = { runtime: owner.runtime, adapter: owner.adapter }
  const workerCalls = () => adapter.requests.filter((r) => !isMaster(r)).length
  worker = runtime.deploy("user", { name: "W", template: "general" }).id
  runtime.sendMessage(MASTER_ID, worker, "start the job", "normal", null, null)
  await waitFor(
    () => runtime.agent(worker)!.status === "running" && adapter.requests.some((r) => !isMaster(r)),
    "worker busy",
  )
  const first = adapter.requests.find((r) => !isMaster(r))!
  const urgentId = runtime.sendMessage(MASTER_ID, worker, "STOP NOW", "urgent", null, null)
  await waitFor(() => first.signal?.aborted === true, "the active request to be aborted", 2000)
  gate.release() // the provider ignored the abort and now completes
  await waitFor(
    () => runtime.transcript(worker).some((i) => i.kind === "assistant" && i.text === "Stopping."),
    "interrupt handled",
  )
  const urgent = rowsOf(runtime, "STOP NOW")
  assert.deepEqual([urgent.length, urgent[0]!.id, urgent[0]!.requires_ack], [1, urgentId, true])
  assert.equal(urgent[0]!.status, "delivered")
  assert.equal(urgent[0]!.acked_at, null, "an acknowledgement was inferred")
  assert.equal(occurrences(runtime, worker, "STOP NOW"), 1)
  assert.equal(workerCalls(), 2)
  // Nothing was waiting for an operator: no unknown attempt, no fence, no interruption to decide, and no receipt.
  const seen = await owner.review(worker)
  assert.deepEqual(
    [seen.fence.holds, seen.fence.active, seen.attempts.filter((a: any) => a.state === "unknown").length],
    [0, false, 0],
  )
  assert.equal(seen.receipts_kept, 0)
  const open = (
    runtime.snapshot()["agents"] as Array<{ id: string; interruptions?: Array<{ decision: unknown }> }>
  ).find((a) => a.id === worker)!.interruptions
  assert.ok(!open || open.every((r) => r.decision !== null), "an interruption is waiting for the operator")
  await owner.close()
})

test("replies past the hop limit are dropped to stop message loops", async (t) => {
  const dir = project(t)
  const { runtime } = make(
    t,
    dir,
    () => ({ text: "ack" }),
    (s) => {
      s.runtime.max_message_hops = 2
    },
  )
  const w = runtime.deploy("user", { name: "W", template: "general" }).id
  const m1 = runtime.sendMessage(MASTER_ID, w, "one", "normal", null, null)
  const m2 = runtime.sendMessage(w, MASTER_ID, "two", "normal", m1, null)
  const m3 = runtime.sendMessage(MASTER_ID, w, "three", "normal", m2, null)
  const m4 = runtime.sendMessage(w, MASTER_ID, "four", "normal", m3, null)
  const messages = runtime.snapshot().messages as Array<{ id: string; status: string; drop_reason?: string }>
  assert.notEqual(messages.find((m) => m.id === m3)!.status, "dropped")
  const dropped = messages.find((m) => m.id === m4)!
  assert.equal(dropped.status, "dropped")
  assert.match(dropped.drop_reason!, /Hop limit/)
})

test("communication policy: a master-only worker cannot message another worker", async (t) => {
  const dir = project(t)
  const { runtime } = make(t, dir, () => ({ text: "ok" }))
  const a = runtime.deploy("user", { name: "A", template: "general" }).id
  const b = runtime.deploy("user", { name: "B", template: "general" }).id
  assert.throws(() => runtime.sendMessage(a, b, "hi", "normal", null, null), /master only/)
  assert.ok(runtime.sendMessage(a, MASTER_ID, "hi", "normal", null, null))
})

test("an output-truncated turn never runs its tool calls", async (t) => {
  const dir = project(t)
  const { runtime } = make(t, dir, (req) =>
    lastToolResult(req).startsWith("Not run")
      ? { text: "understood" }
      : { calls: [{ name: "write_file", args: { path: "cut.txt", content: "partial" } }], stop: "max_tokens" },
  )
  runtime.chat("go")
  await waitFor(
    () => runtime.transcript(MASTER_ID).some((i) => i.kind === "assistant" && i.text === "understood"),
    "recovery",
  )
  assert.equal(existsSync(join(dir, "cut.txt")), false)
  assert.equal(runtime.permissions.pendingRequests().length, 0, "no permission was even requested")
})

test("after a crash an unfinished tool call is recorded as unknown, never re-run", async (t) => {
  const dir = project(t)
  const first = make(t, dir, () => ({ text: "ok" }), undefined, false)
  const worker = first.runtime.deploy("user", { name: "W", template: "general" }).id
  first.runtime.conversations.append(worker, { at: 1, message: { role: "user", content: "do it" }, source: MASTER_ID })
  first.runtime.conversations.append(worker, {
    at: 2,
    message: {
      role: "assistant",
      content: "",
      tool_calls: [{ id: "c1", name: "run_command", arguments: '{"command":"echo hi"}' }],
    },
  })
  first.runtime.agent(worker)!.status = "running"
  first.runtime.flush()
  first.runtime.discard() // leave the interrupted state on disk without an orderly close
  const second = make(t, dir, () => ({ text: "ok" }), undefined, false)
  const agent = second.runtime.agent(worker)!
  assert.equal(agent.status, "idle")
  assert.match(agent.status_detail!, /Interrupted/)
  const last = second.runtime.transcript(worker).at(-1)!
  assert.equal(last.kind, "tool_result")
  assert.equal(last.ok, false)
  assert.match(String(last.text), /outcome is unknown/)
  assert.equal(second.adapter.requests.length, 0)
})

test("only one process can run a project's agents", async (t) => {
  const dir = project(t)
  make(t, dir, () => ({ text: "ok" }))
  assert.throws(
    () => make(t, dir, () => ({ text: "ok" })),
    (e: unknown) => e instanceof RuntimeError && e.code === "busy",
  )
})

/** Run both reports through the real tool loop, with the queue stopped until preconditions are checked. */
function reportingProject(t: TestContext, title: string, evidence: string, verdicts = [true], reports: string[] = []) {
  const script: Script = (request) => {
    if (isMaster(request) || lastToolResult(request)) return { text: "ok" }
    const review = /Verify task (task_[0-9a-f]+)/.exec(lastUser(request))
    if (review && verdicts.length) {
      const args = { task_id: review[1], passed: verdicts.shift(), notes: "Re-ran the acceptance check." }
      return { calls: [{ name: "report_verification", args }] }
    }
    const dispatch = /Task (task_[0-9a-f]+): ([^\n]+)/.exec(lastUser(request))
    if (dispatch?.[2] !== title) return { text: "ok" }
    const args = { task_id: dispatch[1], status: reports.shift() ?? "completed", summary: "done", evidence }
    return { calls: [{ name: "report_task", args }] }
  }
  const { runtime } = make(t, project(t), script, undefined, false)
  const tasks = () =>
    runtime.snapshot().tasks as Array<{ id: string; status: string; verification: { status: string } }>
  const complete = async (id: string) => {
    runtime.start()
    await waitFor(() => tasks().some((task) => task.id === id && task.status === "completed"), "the worker report")
  }
  return { runtime, tasks, complete, script }
}

test("a dependent waits through submission and failed review, then dispatches exactly once on approval", async (t) => {
  const { runtime, tasks, complete } = reportingProject(t, "A", "submitted", [false, true])
  const w1 = runtime.deploy("user", { name: "One", template: "general" }).id
  const w2 = runtime.deploy("user", { name: "Two", template: "general" }).id
  const reviewer = runtime.deploy("user", { name: "Reviewer", template: "verifier" }).id
  const a = /task_[0-9a-f]+/.exec(
    runtime.createTask(MASTER_ID, {
      title: "A",
      description: "a",
      criteria: [],
      priority: "normal",
      depends_on: [],
      assign_to: w1,
    }),
  )![0]
  const b = /task_[0-9a-f]+/.exec(
    runtime.createTask(MASTER_ID, {
      title: "B",
      description: "b",
      criteria: [],
      priority: "normal",
      depends_on: [a],
      assign_to: w2,
    }),
  )![0]
  assert.equal(tasks().find((x) => x.id === b)!.status, "blocked")
  assert.ok(!(runtime.snapshot().messages as Array<{ to: string }>).some((m) => m.to === w2), "nothing dispatched yet")
  await complete(a)
  assert.equal(tasks().find((x) => x.id === b)!.status, "blocked")
  runtime.requestVerification(MASTER_ID, a, reviewer)
  await waitFor(() => tasks().find((x) => x.id === a)?.verification.status === "failed", "the rejection")
  assert.equal(tasks().find((x) => x.id === b)!.status, "blocked")
  assert.ok(!(runtime.snapshot().messages as Array<{ to: string }>).some((m) => m.to === w2))
  const firstVerdict = structuredClone(tasks().find((x) => x.id === a)!.verification)
  runtime.requestVerification("user", a, reviewer)
  await waitFor(() => tasks().find((x) => x.id === a)?.verification.status === "passed", "the second review")
  assert.deepEqual((tasks().find((x) => x.id === a) as { prior_verifications?: unknown[] }).prior_verifications, [
    firstVerdict,
  ])
  assert.equal(tasks().find((x) => x.id === b)!.status, "active")
  assert.throws(() => runtime.requestVerification(MASTER_ID, a, reviewer), /already has a verified result/)
  const messages = runtime.snapshot().messages as Array<{ to: string; task_id: string }>
  assert.equal(messages.filter((m) => m.to === w2 && m.task_id === b).length, 1)
  assert.throws(() => runtime.reportTask(w1, b, "completed", "x", ""), /assigned to you/)
})

test("verification must be independent of the assignee", async (t) => {
  const { runtime, complete, tasks } = reportingProject(t, "T", "evidence")
  const dev = runtime.deploy("user", { name: "Dev", template: "developer" }).id
  const ver = runtime.deploy("user", { name: "Ver", template: "verifier" }).id
  const id = /task_[0-9a-f]+/.exec(
    runtime.createTask(MASTER_ID, {
      title: "T",
      description: "t",
      criteria: ["c"],
      priority: "normal",
      depends_on: [],
      assign_to: dev,
    }),
  )![0]
  assert.throws(() => runtime.requestVerification(MASTER_ID, id, ver), /Only a completed task/)
  await complete(id)
  assert.throws(() => runtime.requestVerification(MASTER_ID, id, dev), /independent/)
  runtime.requestVerification(MASTER_ID, id, ver)
  assert.throws(() => runtime.reportVerification(dev, id, true, "trust me"), /not asked/)
  assert.throws(() => runtime.reportVerification(ver, id, true, "no turn"), /claiming turn/)
  assert.throws(() => runtime.requestVerification(MASTER_ID, id, ver), /already queued/)
  await waitFor(() => tasks().find((x) => x.id === id)?.verification.status === "passed", "the independent verdict")
  const task = (runtime.snapshot().tasks as Array<{ id: string; verification: { status: string } }>).find(
    (x) => x.id === id,
  )!
  assert.equal(task.verification.status, "passed")
})

test("a saved review survives a restart and all prerequisites need a verdict before pickup", async (t) => {
  const { runtime, tasks, complete, script } = reportingProject(t, "Build", "artifact", [true, true])
  const deploy = (name: string) => runtime.deploy("user", { name, template: "general" }).id
  const dev1 = deploy("First")
  const dev2 = deploy("Second")
  const next = deploy("Next")
  const reviewer = deploy("Verifier")
  const create = (assign_to: string, depends_on: string[] = []) =>
    /task_[0-9a-f]+/.exec(
      runtime.createTask(MASTER_ID, {
        title: depends_on.length ? "Check" : "Build",
        description: "Check the artifact",
        criteria: ["passes"],
        priority: "normal",
        depends_on,
        assign_to,
      }),
    )![0]
  const first = create(dev1),
    second = create(dev2)
  const dependent = create(next, [first, second])
  await complete(first)
  await waitFor(() => tasks().some((x) => x.id === second && x.status === "completed"), "second worker submission")
  runtime.requestVerification(MASTER_ID, first, reviewer)
  await waitFor(
    () => tasks().some((x) => x.id === first && x.verification.status === "passed"),
    "first independent verdict",
  )
  assert.equal(tasks().find((x) => x.id === dependent)?.status, "blocked")
  const dir = String(runtime.snapshot().project)
  await runtime.close()
  const reopened = make(t, dir, script).runtime
  const current = () =>
    (reopened.snapshot().tasks as Array<{ id: string; status: string; claim?: { actor: string } }>).find(
      (x) => x.id === dependent,
    )
  assert.equal(current()?.status, "blocked")
  reopened.requestVerification(MASTER_ID, second, reviewer)
  await waitFor(() => current()?.claim?.actor === next, "real pickup for the released task")
  assert.equal(current()?.status, "active")
  const rows = reopened.snapshot().messages as Array<{ to: string; dispatch?: { task: string } }>
  assert.equal(rows.filter((m) => m.to === next && m.dispatch?.task === dependent).length, 1)
})

test("a reader rejects broken replacement links and unrecognized prior verdicts", () => {
  const old = { id: "before", status: "failed", verification: { status: "not_requested", replaced_by: "after" } }
  const next = {
    id: "after",
    rework_of: "before",
    prior_verifications: [{ status: "failed", verifier: "dev", notes: "Needs changes." }],
  }
  const check = (...tasks: unknown[]) =>
    taskStateIssue({ schema_version: 4, ledger_expected: false, assign_receipts: [], task_ops: [], tasks })
  assert.equal(check(old, next), null)
  assert.match(String(check(old)), /replacement/)
  assert.match(String(check(next)), /replacement/)
  assert.match(String(check(next, old)), /replacement/)
  assert.match(String(check(old, { ...next, rework_of: "other" })), /replacement/)
  assert.match(
    String(check(old, { ...next, prior_verifications: [{ status: "passed", notes: "unknown" }] })),
    /verdict/,
  )
})
test("rework preserves the failed claim and moves only unstarted dependents to a separately reviewed replacement", async (t) => {
  const { runtime, complete, tasks, script } = reportingProject(t, "Build", "artifact", [false, true])
  const worker = runtime.deploy("user", { name: "Dev", template: "general" }).id
  const reviewer = runtime.deploy("user", { name: "Review", template: "verifier" }).id
  const create = (title: string, depends_on: string[]) =>
    /task_[0-9a-f]+/.exec(
      runtime.createTask(MASTER_ID, {
        title,
        description: "Complete and check",
        criteria: ["passes"],
        priority: "normal",
        depends_on,
        assign_to: worker,
      }),
    )![0]
  const original = create("Build", [])
  const after = create("Ship", [original])
  await complete(original)
  runtime.requestVerification(MASTER_ID, original, reviewer)
  await waitFor(() => tasks().find((t) => t.id === original)?.verification.status === "failed", "rejection")
  assert.throws(() => runtime.requestVerification(MASTER_ID, original, reviewer), /rework=true/)
  const options = { operation_id: "rework-001", rework: true }
  const issue = (r: NativeRuntime) => r.assignTask(MASTER_ID, original, worker, "Correct the failure", options)
  const receipt = issue(runtime)
  const child = /task_[0-9a-f]+/.exec(receipt)![0]
  assert.notEqual(child, original)
  assert.equal(issue(runtime), receipt)
  assert.throws(() => runtime.requestVerification("user", original, reviewer), /replaced/)
  await waitFor(() => tasks().find((t) => t.id === child)?.status === "completed", "replacement submission")
  const dir = String(runtime.snapshot().project)
  await runtime.close()
  const reopened = make(t, dir, script).runtime
  assert.equal(issue(reopened), receipt)
  type Row = {
    id: string
    status: string
    claim?: { dispatch: string }
    depends_on: string[]
    verification: { status: string; replaced_by?: string }
  }
  const row = (id: string) => (reopened.snapshot().tasks as Row[]).find((v) => v.id === id)!
  assert.equal(row(original).verification.status, "failed")
  assert.equal(row(original).verification.replaced_by, child)
  assert.notEqual(row(original).claim?.dispatch, row(child).claim?.dispatch)
  assert.deepEqual(row(after).depends_on, [child])
  assert.equal(row(after).status, "blocked")
  reopened.requestVerification(MASTER_ID, child, reviewer)
  await waitFor(() => !!row(after).claim, "pickup after approved replacement")
  assert.equal(row(child).verification.status, "passed")
})

for (const cause of ["reported failure", "cancelled", "operator failed"] as const)
  test("a " + cause + " replacement can be superseded safely across a restart", async (t) => {
    const { runtime, complete, tasks, script } = reportingProject(
      t,
      "Build",
      "artifact",
      [false, true],
      ["completed", "failed", "completed"],
    )
    const dev = runtime.deploy("user", { name: "Dev", template: "general" }).id
    const reviewer = runtime.deploy("user", { name: "Review", template: "verifier" }).id
    const create = (title: string, depends_on: string[]) =>
      /task_[0-9a-f]+/.exec(
        runtime.createTask("user", {
          title,
          description: "test",
          criteria: [],
          priority: "normal",
          assign_to: dev,
          depends_on,
        }),
      )![0]
    const initial = create("Build", [])
    const waiting = create("Publish", [initial])
    await complete(initial)
    runtime.requestVerification(MASTER_ID, initial, reviewer)
    await waitFor(() => tasks().some((x) => x.id === initial && x.verification.status === "failed"), "first review")
    const rework = { rework: true }
    const second = /task_[0-9a-f]+/.exec(runtime.assignTask(MASTER_ID, initial, dev, "Fix issue", rework))![0]
    await waitFor(() => tasks().some((x) => x.id === second && x.status === "failed"), "failed replacement")
    const controlled = cause !== "reported failure"
    const options = { ...rework, operation_id: "retry-2", confirm_stopped: controlled }
    if (controlled) {
      runtime.updateTask("user", second, { status: cause === "cancelled" ? "cancelled" : "failed" })
      assert.throws(() => runtime.assignTask(MASTER_ID, second, dev, "Fix again", options), /operator/i)
      assert.throws(() => runtime.assignTask("user", second, dev, "Fix again", rework), /confirm/i)
    }
    const actor = controlled ? "user" : MASTER_ID
    const replace = (r: NativeRuntime) => r.assignTask(actor, second, dev, "Fix again", options)
    const receipt = replace(runtime)
    const third = /task_[0-9a-f]+/.exec(receipt)![0]
    assert.throws(() => create("Other", [second]), /replaced/i)
    assert.throws(() => runtime.reportTask(dev, second, "completed", "late", ""), /replaced|cancelled|operator/i)
    await waitFor(() => tasks().some((x) => x.id === third && x.status === "completed"), "final submission")
    const dir = String(runtime.snapshot().project)
    await runtime.close()
    const reopened = make(t, dir, script).runtime
    assert.equal(replace(reopened), receipt)
    type Row = {
      id: string
      depends_on: string[]
      status: string
      verification: { replaced_by?: string }
      claim?: { actor: string }
      control?: { kind: string }
    }
    const row = (id: string) => (reopened.snapshot().tasks as Row[]).find((r) => r.id === id)!
    assert.equal(row(initial).verification.replaced_by, second)
    assert.equal(row(second).verification.replaced_by, third)
    assert.equal(row(second).status, cause === "cancelled" ? "cancelled" : "failed")
    assert.equal(!!row(second).control, controlled)
    assert.equal(row(waiting).status, "blocked")
    assert.deepEqual(row(waiting).depends_on, [third])
    reopened.requestVerification(MASTER_ID, third, reviewer)
    await waitFor(() => row(waiting).claim?.actor === dev, "pickup after third review")
  })

for (const cause of ["stopped", "terminated"] as const)
  test("review persists and releases independent work despite one " + cause + " owner", async (t) => {
    const { runtime, complete, tasks } = reportingProject(t, "Build", "artifact")
    const deploy = (name: string) => runtime.deploy("user", { name, template: "general" }).id
    const worker = deploy("Worker"),
      available = deploy("Available"),
      blocked = deploy("Stopped"),
      reviewer = deploy("Reviewer")
    const create = (assign_to: string, title: string, depends_on: string[] = []) =>
      /task_[0-9a-f]+/.exec(
        runtime.createTask(MASTER_ID, {
          title,
          description: "work",
          criteria: [],
          priority: "normal",
          assign_to,
          depends_on,
        }),
      )![0]
    const first = create(worker, "Build")
    const held = create(blocked, "Waiting", [first])
    const next = create(available, "Available", [first])
    await complete(first)
    if (cause === "stopped") {
      runtime.emergencyStop()
      for (const id of [MASTER_ID, worker, available, reviewer]) runtime.setPaused("user", id, false)
    } else await runtime.terminate(blocked, "Owner left")
    runtime.requestVerification(MASTER_ID, first, reviewer)
    await waitFor(
      () => tasks().some((row) => row.id === first && row.verification.status === "passed"),
      "verdict with a " + cause + " owner",
    )
    assert.equal(tasks().find((row) => row.id === next)?.status, "active")
    assert.equal(tasks().find((row) => row.id === held)?.status, "blocked")
    assert.ok(JSON.stringify(runtime.snapshot().notifications).includes(held))
    assert.match(
      JSON.stringify(runtime.snapshot().notifications),
      cause === "stopped" ? /Resume the agent/ : /Assign it to a running agent/,
    )
    if (cause === "stopped") runtime.setPaused("user", blocked, false)
    const replacement = cause === "stopped" ? blocked : available
    runtime.assignTask("user", held, replacement, "")
    runtime.assignTask("user", held, replacement, "")
    assert.equal(tasks().find((row) => row.id === held)?.status, "active")
    const rows = runtime.snapshot().messages as Array<{ dispatch?: { task: string } }>
    assert.equal(rows.filter((m) => m.dispatch?.task === held).length, 1)
  })

test("the master and chat need a configured provider", async (t) => {
  const dir = project(t)
  const { runtime } = make(
    t,
    dir,
    () => ({ text: "ok" }),
    (s) => {
      s.master.provider = null
      s.master.model = null
    },
  )
  assert.throws(() => runtime.chat("hi"), /Configure the master/)
  assert.equal(runtime.snapshot().configured, false)
})
