/** Operator-only reads against a disposable console or a deterministic response. */
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { setTaskDeps, taskList } from "../../../src/cli/tasks.js"
import { createSessionAsOperator } from "../../../src/core/engine.js"
import { StateStore } from "../../../src/core/store.js"
import { exposeConsoleKey } from "../../../src/gui/access.js"
import { startGuiServer } from "../../../src/gui/server.js"
import { OrchestratorStore } from "../../../src/orchestrator/state.js"
import { MAX_RETAINED_TASKS, type TaskRecord } from "../../../src/orchestrator/tasks.js"

const token = "a".repeat(64)
const id = (i: number) => "tsk_" + i.toString(16).padStart(24, "0")
const row = {
  task_id: id(1),
  revision: 2,
  title: "Repair entry",
  matches: true,
  owner: "engineer",
  agent_id: "engineer",
  channel: "dev",
  execution_state: "review",
  delivery_state: "delivered",
}
const page = { tasks: [row], total: 1, next_offset: null, snapshot: token }
const response = (data: unknown) => Response.json({ ok: true, message: "ok", data })

function listener(t: TestContext, reply: () => Response) {
  const requests: URL[] = []
  setTaskDeps({
    fetch: async (url, init) => {
      requests.push(new URL(String(url)))
      assert.equal(init?.method, "GET")
      assert.equal(init.redirect, "error")
      return reply()
    },
  })
  t.after(() => setTaskDeps(null))
  return requests
}

test("task board rejects invalid cursors and query syntax before contacting the console", async (t) => {
  const sent = listener(t, () => response(page))
  const pair = ["--offset", "3", "--snapshot", token]
  for (const argv of [
    ["--query", "one"],
    pair,
    ["--board", "--query", "  "],
    ["--board", "--query", "two\nrows"],
    ["--board", "--query", "\ud801"],
    ["--board", "--query", "界".repeat(257)],
    ["--board", "--offset", "3"],
    ["--board", "--snapshot", token],
    ["--board", "--board"],
    ["--board", "--query", "one", "--query", "two"],
    ["--board", ...pair, "--offset", "1"],
    ...["0", "01", "-1", "1.5", "1e1", "0x10", String(MAX_RETAINED_TASKS), "9007199254740993"].map((value) => [
      "--board",
      "--offset",
      value,
      "--snapshot",
      token,
    ]),
    ...["", token.slice(1), token + "f", "g".repeat(64), token.toUpperCase()].map((value) => [
      "--board",
      "--offset",
      "1",
      "--snapshot",
      value,
    ]),
  ]) {
    const result = await taskList([...argv, "--json"])
    assert.equal(result.code, 2, argv.join(" "))
    assert.equal(JSON.parse(result.output).ok, false)
  }
  assert.deepEqual(sent, [])
})

test("task board validates the current page, retains match flags and never guesses the next position", async (t) => {
  const query = "界 & ? # + ="
  let data: unknown = { ...page, tasks: [{ ...row, matches: false }], total: 3, next_offset: 1 }
  const sent = listener(t, () => response(data))
  const first = ["--board", "--query", query]
  const result = await taskList(first)
  assert.equal(result.code, 0, result.output)
  assert.match(result.output, /no matches on this page/i)
  assert.ok(result.output.includes("--offset 1 --snapshot " + token))
  assert.doesNotMatch(result.output, /Repair entry|界/)
  assert.equal(sent[0]!.pathname, "/api/orchestrator/tasks")
  assert.deepEqual(Object.fromEntries(sent[0]!.searchParams), { view: "board", query })
  const json = await taskList([...first, "--json"])
  assert.deepEqual(JSON.parse(json.output).data, data)
  const next = [...first, "--offset", "1", "--snapshot", token]
  data = { ...page, total: 3, next_offset: 2 }
  const found = await taskList(next)
  assert.equal(found.code, 0, found.output)
  assert.match(found.output, /Repair entry.*revision=2/)
  assert.ok(found.output.includes("--offset 2 --snapshot " + token))
  assert.deepEqual(Object.fromEntries(sent.at(-1)!.searchParams), {
    view: "board",
    query,
    offset: "1",
    snapshot: token,
  })
  const end = await taskList(["--board", "--offset", "2", "--snapshot", token, "--query", query])
  assert.notEqual(end.code, 0, "non-advancing offset is refused")
  for (const malformed of [
    null,
    { tasks: [row] },
    { ...page, snapshot: "invalid" },
    { ...page, snapshot: "b".repeat(64), total: 2 },
    { ...page, total: 3, next_offset: null },
    { ...page, total: 3, next_offset: 3 },
    { ...page, tasks: [], total: 3, next_offset: 1 },
    { ...page, total: 2, next_offset: 2 },
    { ...page, total: 3, tasks: [row, row] },
    { ...page, total: 2, tasks: [{ ...row, matches: undefined }] },
    { ...page, total: 2, tasks: [{ ...row, revision: 0 }] },
    { ...page, total: 2, tasks: [{ ...row, title: { bad: true } }] },
    { ...page, total: 2, tasks: [{ ...row, body: "excluded body" }] },
    { ...page, total: MAX_RETAINED_TASKS + 1, next_offset: 2 },
  ]) {
    data = malformed
    const rejected = await taskList([...next, "--json"])
    assert.notEqual(rejected.code, 0)
    assert.equal(JSON.parse(rejected.output).ok, false)
    assert.doesNotMatch(rejected.output, /Repair entry/)
  }
  data = { ...page, tasks: [], total: 0 }
  assert.match((await taskList(["--board"])).output, /No tasks/)
  data = { ...page, total: MAX_RETAINED_TASKS }
  const last = await taskList(["--board", "--offset", String(MAX_RETAINED_TASKS - 1), "--snapshot", token])
  assert.equal(last.code, 0, last.output)
  assert.doesNotMatch(last.output, /--offset/)
})

test("only an explicit board read is bounded and split UTF-8 is decoded once", async (t) => {
  let reply = () => response(page)
  listener(t, () => reply())
  const fullBody = "a".repeat(1_700_000)
  reply = () => response({ tasks: [{ ...row, body: fullBody }] })
  const full = await taskList(["--json"])
  assert.equal(full.code, 0)
  assert.equal(JSON.parse(full.output).data.tasks[0].body.length, fullBody.length)
  const old = await taskList(["--board", "--json"])
  assert.notEqual(old.code, 0)
  assert.match(old.output, /limit|large/i)
  const bytes = Buffer.from(JSON.stringify({ ok: true, data: { ...page, tasks: [{ ...row, title: "Split 界" }] } }))
  const boundary = bytes.indexOf(Buffer.from("界")) + 1
  reply = () =>
    new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(bytes.subarray(0, boundary))
          c.enqueue(bytes.subarray(boundary))
          c.close()
        },
      }),
    )
  assert.match((await taskList(["--board"])).output, /Split 界/)
  bytes[boundary] = 0xff
  assert.notEqual((await taskList(["--board"])).code, 0)
})

test("task board keeps text safe, refuses oversized and incompatible full replies, and preserves ordinary lists", async (t) => {
  const original = { ok: true, message: "ok", data: { tasks: [{ ...row, body: "complete record" }] } }
  let reply = () => Response.json(original)
  const sent = listener(t, () => reply())
  const full = await taskList(["--json"])
  assert.equal(full.code, 0)
  assert.deepEqual(JSON.parse(full.output), original)
  assert.equal(
    (await taskList([])).output,
    id(1) + " Repair entry | owner=engineer | execution=review | delivery=delivered | channel=dev",
  )
  const legacy = await taskList(["--board", "--json"])
  assert.notEqual(legacy.code, 0)
  assert.doesNotMatch(legacy.output, /complete record/)
  reply = () =>
    response({
      ...page,
      tasks: [
        {
          ...row,
          title: "Title\x1b[31m\nBearer fixture-credential",
          owner: "bad\u202eowner",
          blocker: "token=fixture-value",
        },
      ],
    })
  for (const flags of [[], ["--board"], ["--board", "--json"]]) {
    const clean = await taskList(flags)
    assert.equal(clean.code, 0, clean.output)
    assert.doesNotMatch(clean.output, /\x1b|\u202e|fixture-credential|fixture-value/)
    assert.match(clean.output, /REDACTED/)
  }
  reply = () => Response.json({ ok: false, message: "Response too large." }, { status: 413 })
  for (const flags of [[], ["--json"]]) assert.match((await taskList(flags)).output, /task list --board/)
  let cancelled = false
  reply = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(1_600_000))
        },
        cancel() {
          cancelled = true
        },
      }),
    )
  const tooLarge = await taskList(["--board", "--json"])
  assert.notEqual(tooLarge.code, 0)
  assert.match(tooLarge.output, /limit|large/i)
  assert.equal(cancelled, true)
  assert.equal(sent.length, 9)
})

test("real task board traverses every page including a later matching body and rejects a changed snapshot", async (t) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "oc-task-board-")))
  const old = process.env
  process.env = {
    ...old,
    OPENCOMMS_CONFIG_DIR: join(dir, "settings"),
    OPENCOMMS_NO_SPAWN: "1",
    OPENCOMMS_NO_WIZARD: "1",
  }
  t.after(() => {
    process.env = old
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  const queue = new StateStore(dir)
  const state = queue.load()
  assert.ok(createSessionAsOperator(state, { project_id: "gui-local-project", worktree: dir, channel: "build" }).ok)
  queue.save(state)
  const server = await startGuiServer({ projectDir: dir, hostname: "127.0.0.1", port: 0 })
  const key = exposeConsoleKey(server.port, server.token)
  try {
    const journal = new OrchestratorStore(dir, queue)
    const plan = await server.bridgeDeps()!.api.scheduler.plan({ channel: "build", description: "Seed" })
    assert.ok(plan.ok, plan.message)
    const saved = journal.load()
    const template = saved.tasks![0]!
    const query = "Bridge & query + 結果"
    const size = 520
    saved.tasks = Array.from({ length: size }, (_, i): TaskRecord => ({
      ...template,
      task_id: id(i),
      title: "Task " + i,
      body: i === size - 1 ? "PRIVATE " + query : "PRIVATE no match",
      dependencies: i >= 64 ? Array.from({ length: 64 }, (_, n) => id(n)) : [],
      ownership: ["a", "b", "c"].map((name) => name + i + "/" + "x".repeat(230)),
    }))
    journal.save(saved)
    const entry = fileURLToPath(new URL("../../../src/cli/main.js", import.meta.url))
    const sent: string[] = []
    server.server.on("request", (req) => {
      sent.push(req.url!)
    })
    const run = async (...flags: string[]) => {
      let result: { code: number; stdout: string; stderr: string }
      try {
        result = {
          code: 0,
          ...(await promisify(execFile)(process.execPath, [entry, "task", "list", "--board", "--json", ...flags], {
            cwd: dir,
            env: { ...process.env, OPENCOMMS_ORCH_API_PORT: String(server.port) },
            windowsHide: true,
            encoding: "utf8",
            maxBuffer: 2_000_000,
            timeout: 15000,
          })),
        }
      } catch (e) {
        result = e as typeof result
      }
      assert.equal(result.stderr, "")
      assert.equal(result.stdout.includes(server.token), false)
      assert.equal(result.stdout.includes("PRIVATE"), false)
      const payload = JSON.parse(result.stdout)
      assert.equal(result.code === 0, payload.ok)
      return { ...payload, exitCode: result.code }
    }
    const invalid = await run("--offset", "1")
    assert.equal(invalid.ok, false)
    assert.equal(invalid.exitCode, 2)
    assert.equal(sent.length, 0)
    const other = join(dir, "other")
    mkdirSync(other)
    const wrongProject = await run("--project", other)
    assert.equal(wrongProject.exitCode, 3)
    assert.equal(
      sent.some((path) => path.startsWith("/api/orchestrator/tasks")),
      false,
    )
    const first = await run("--query", query)
    assert.ok(first.ok, first.message)
    assert.equal(first.data.total, size)
    assert.ok(first.data.next_offset > 0 && first.data.next_offset < size)
    assert.equal(
      first.data.tasks.some((r: typeof row) => r.matches),
      false,
    )
    const received: Array<typeof row> = []
    let current = first
    while (true) {
      received.push(...current.data.tasks)
      assert.ok(received.length <= size)
      if (current.data.next_offset === null) break
      assert.equal(current.data.next_offset, received.length)
      current = await run("--query", query, "--offset", String(received.length), "--snapshot", first.data.snapshot)
      assert.ok(current.ok, current.message)
    }
    assert.deepEqual(
      received.map((r) => r.task_id),
      saved.tasks.map((r) => r.task_id),
    )
    assert.deepEqual(
      received.filter((r) => r.matches).map((r) => r.task_id),
      [id(size - 1)],
    )
    const continuation = ["--offset", String(first.data.next_offset), "--snapshot", first.data.snapshot]
    const different = await run(...continuation, "--query", "different")
    assert.equal(different.code, "snapshot_changed")
    const edit = journal.load()
    edit.tasks![0]!.title = "Changed"
    journal.save(edit)
    const stale = await run(...continuation, "--query", query)
    assert.equal(stale.code, "snapshot_changed")
    assert.equal(stale.exitCode, 2)
    assert.match(stale.message, /refresh|restart/i)
    assert.equal(stale.ok, false)
  } finally {
    key.close()
    await server.close()
  }
})
