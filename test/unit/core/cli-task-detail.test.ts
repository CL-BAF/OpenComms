/** Operator detail reads never submit a transition or replay another request. */
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { setTaskDeps, taskShow, taskTransition } from "../../../src/cli/tasks.js"
import { consoleProof, exposeConsoleKey, newConsoleKey } from "../../../src/gui/access.js"
import { startGuiServer } from "../../../src/gui/server.js"
import { dispatchFixture, ok } from "./dispatch-fixture.js"

const id = "tsk_" + "a".repeat(24)
const args = [id, "--detail", "--json"]
const data = {
  task: {
    task_id: id,
    revision: 2,
    title: "Repair entry",
    body: "A multiline\nbody",
    owner: "reader",
    execution_state: "review",
    delivery_state: "delivered",
    evidence: [{ criterion: "report", kind: "check", reference: "receipt.log", summary: "Verified 界", passed: true }],
    artifacts: ["log.txt"],
    history_omitted: 3,
    history: [
      {
        revision: 2,
        from: "running",
        to: "review",
        actor_id: "reader",
        superseded_evidence: [
          { criterion: "report", kind: "check", reference: "older.txt", summary: "Earlier proof", passed: false },
        ],
      },
    ],
  },
  handoff: false,
  review_limit: "Final review round. Returning to work prevents another review.",
  transitions: [],
  recovery: null,
  dispatch_recovery: null,
  omitted_messages: 7,
  omitted_events: 8,
  events: [{ type: "assignment", seq: 7, at: 123, agent_id: null }],
  messages: [
    {
      message_id: "ocm_example",
      message_type: "reply",
      delivery_status: "delivered",
      timestamp: 123,
      correlation_id: "correlation",
      sender_role: "Reader",
      recipient_role: "Engineer",
      content: "EXCERPT",
      truncated: true,
    },
  ],
}
const wire = Buffer.from(JSON.stringify(data))
const snapshot = createHash("sha256").update(wire).digest("hex")
const split = wire.indexOf(Buffer.from("界")) + 1
function page(offset: number, end: number) {
  return {
    total: wire.length,
    offset,
    next_offset: end === wire.length ? null : end,
    snapshot,
    fragment: wire.subarray(offset, end).toString("base64"),
  }
}
const first = page(0, split)
const last = page(split, wire.length)
const reply = (data: unknown) => Response.json({ ok: true, message: "ok", data })
function fake(t: TestContext, get: (url: URL, i: number) => Response) {
  const calls: Array<{ url: URL; method?: string }> = []
  setTaskDeps({
    fetch: async (path, options) => {
      const url = new URL(String(path))
      calls.push({ url, method: options?.method })
      return get(url, calls.length - 1)
    },
  })
  t.after(() => setTaskDeps(null))
  return calls
}

test("task show preserves the original raw command and suggests one explicit bounded read for a 413", async (t) => {
  let large = false
  const original = { ok: true, message: "ok", data: { task: data.task, messages: [{ content: "raw" }] } }
  const calls = fake(t, () =>
    large
      ? Response.json({ ok: false, code: "response_unavailable", message: "Too big" }, { status: 413 })
      : Response.json(original),
  )
  assert.deepEqual(JSON.parse((await taskShow(["--id", id, "--json"])).output), original)
  large = true
  for (const flags of [[], ["--json"]]) {
    const error = await taskShow([id, ...flags])
    assert.notEqual(error.code, 0)
    assert.ok(error.output.includes("opencomms task show " + id + " --detail"), error.output)
    if (flags.length) assert.equal(JSON.parse(error.output).code, "response_unavailable")
  }
  assert.equal(calls.length, 3)
  assert.ok(calls.every((c) => c.method === "GET" && !c.url.search))
})

test("task detail rejects invalid selectors or paging flags before contacting the console", async (t) => {
  const calls = fake(t, () => reply(data))
  for (const flags of [
    [id, "--id", id],
    [id, "--detail"],
    [id, "--snapshot", snapshot],
    [id, "--offset", "1"],
    [".."],
    ["alias"],
    ["--id", ""],
    [],
  ]) {
    const result = await taskShow([...flags, "--detail", "--json"])
    assert.equal(result.code, 2, result.output)
    assert.equal(JSON.parse(result.output).ok, false)
  }
  assert.equal(calls.length, 0)
})

test("task detail rejoins bytes across a UTF-8 boundary and returns a complete JSON envelope", async (t) => {
  const calls = fake(t, (_url, i) => reply(i ? last : first))
  const result = await taskShow(["--detail", "--id", id, "--json"])
  assert.equal(result.code, 0, result.output)
  assert.deepEqual(JSON.parse(result.output), { ok: true, message: "ok", data })
  assert.deepEqual(
    calls.map((c) => [c.method, c.url.pathname, Object.fromEntries(c.url.searchParams)]),
    [
      ["GET", "/api/orchestrator/tasks/" + id, { view: "detail" }],
      ["GET", "/api/orchestrator/tasks/" + id, { view: "detail", snapshot, offset: String(split) }],
    ],
  )
})

test("readable task detail labels evidence, prior records, recovery and the limits of message excerpts", async (t) => {
  const f = await dispatchFixture(t, "before")
  const interrupted = ok<{ dispatch_recovery: { dispatch_id: string } }>(f.api.getTask(f.id, true))
  let current: unknown = interrupted
  const calls = fake(t, () => reply(current))
  const recovery = await taskShow([f.id, "--detail"])
  assert.equal(recovery.code, 0, recovery.output)
  assert.ok(recovery.output.includes(interrupted.dispatch_recovery.dispatch_id))
  assert.match(recovery.output, /recovery/i)
  current = { ...data, messages: [{ ...data.messages[0], content: "EXCERPT\u001b[31m\nBearer secret-credential" }] }
  for (const json of [false, true]) {
    const result = await taskShow([id, "--detail", ...(json ? ["--json"] : [])])
    assert.equal(result.code, 0, result.output)
    assert.doesNotMatch(result.output, /\x1b|secret-credential/)
    for (const part of ["Earlier proof", "receipt.log", "Verified 界", "EXCERPT", "correlation"])
      assert.ok(result.output.includes(part), result.output)
    if (json) continue
    for (const label of [
      /untrusted/i,
      /truncated/i,
      /Final review round/,
      /messages omitted.*7/i,
      /events omitted.*8/i,
      /transitions omitted.*3/i,
    ])
      assert.match(result.output, label)
  }
  assert.ok(calls.every((c) => c.method === "GET"))
})

test("task detail rejects incompatible, partial or mixed snapshots with no transcript or evidence in the failure", async (t) => {
  let pages: unknown[] = []
  const calls = fake(t, () => reply(pages.shift()))
  const corrupt = Buffer.from(wire)
  corrupt[split] = 255
  for (const responses of [
    [{ task: data.task, messages: data.messages }],
    [{ ...data, task: { ...data.task, task_id: "tsk_" + "b".repeat(24) } }],
    [{ ...data, messages: [null] }],
    [{ ...data, task: { ...data.task, history: [{ revision: 1, superseded_evidence: [null] }] } }],
    [{ ...data, task: { ...data.task, dispatch_checkpoint: {} } }],
    [{ ...data, dispatch_recovery: { expected_revision: data.task.revision } }],
    [{ ...data, omitted_events: -1 }],
    [{ ...data, review_limit: ["Unexpected shape"] }],
    [{ ...data, ...first }],
    [{ ...first, fragment: "" }],
    [{ ...first, fragment: "***" }],
    [{ ...first, next_offset: 0 }],
    [first, { ...last, next_offset: wire.length }],
    [first, { ...last, total: last.total + 1 }],
    [first, { ...last, snapshot: "f".repeat(64) }],
    [first, { ...last, offset: 0 }],
    [first, { ...last, fragment: Buffer.alloc(wire.length - split).toString("base64") }],
    [
      {
        ...last,
        offset: 0,
        fragment: corrupt.toString("base64"),
        snapshot: createHash("sha256").update(corrupt).digest("hex"),
      },
    ],
  ]) {
    pages = responses.slice()
    const n = calls.length
    const result = await taskShow(args)
    assert.notEqual(result.code, 0, result.output)
    assert.equal(JSON.parse(result.output).ok, false)
    assert.doesNotMatch(result.output, /EXCERPT|receipt.log|Earlier proof|fragment|Verified/)
    assert.equal(calls.length - n, responses.length)
  }
})

test("task detail preserves held handoff selectors and refuses contradictory consoles", async (t) => {
  const held = { allowed: false, reason: "Inspect both sessions." }
  const recovery = {
    handoff_request_id: "handoff_1",
    from_owner: "reader",
    to_owner: "editor",
    expected_revision: 2,
    from_message_id: "old",
    message_id: "new",
    restore_previous: held,
    confirm_queued: held,
  }
  let current = () => reply({ ...data, recovery })
  const calls = fake(t, () => current())
  const text = await taskShow([id, "--detail"])
  assert.equal(text.code, 0, text.output)
  assert.match(text.output, /handoff_1/)
  assert.match(text.output, /Inspect both sessions/)
  assert.doesNotMatch(text.output, /Available decision/)
  assert.deepEqual(JSON.parse((await taskShow(args)).output).data.recovery, recovery)
  current = () => reply({ ...data, recovery: { ...recovery, expected_revision: 1 } })
  assert.notEqual((await taskShow(args)).code, 0)
  current = () => Response.json({ ok: true, code: "snapshot_changed", data })
  const changed = await taskShow(args)
  assert.notEqual(changed.code, 0)
  assert.doesNotMatch(changed.output, /EXCERPT|receipt.log/)
  assert.deepEqual(
    calls.map((c) => c.method),
    ["GET", "GET", "GET", "GET"],
  )
})

test("bounded detail refuses a stale response and never starts again", async (t) => {
  const calls = fake(t, (_url, i) =>
    i === 0
      ? reply(first)
      : Response.json({ ok: false, code: "snapshot_changed", message: "Reload task", data }, { status: 409 }),
  )
  const fail = await taskShow(args)
  assert.equal(fail.code, 3, fail.output)
  assert.equal(JSON.parse(fail.output).code, "snapshot_changed")
  assert.doesNotMatch(fail.output, /receipt.log|EXCERPT/)
  assert.equal(calls.length, 2)
})

test("task detail bounds an individual HTTP response, restored historical data and the number of pages", async (t) => {
  // Restored histories can have 64 transitions with 128 superseded proofs each.
  // This exceeds the 32 MiB client bound even though generated history trims at 12 MB.
  let response = () => reply({ ...first, total: 32 * 1024 * 1024 + 1 })
  const calls = fake(t, () => response())
  const unavailable = async () => {
    const result = await taskShow(args)
    assert.notEqual(result.code, 0)
    assert.equal(JSON.parse(result.output).code, "response_unavailable", result.output.slice(0, 150))
    assert.doesNotMatch(result.output, /EXCERPT|receipt.log/)
  }
  await unavailable()
  response = () => reply({ ...data, padding: "x".repeat(2_600_000) })
  await unavailable()
  let cancelled = false
  response = () =>
    new Response(
      new ReadableStream(
        {
          pull(c) {
            c.enqueue(Buffer.from("{}"))
            c.close()
          },
          cancel() {
            cancelled = true
          },
        },
        { highWaterMark: 0 },
      ),
      { headers: { "Content-Length": "2800000" } },
    )
  await unavailable()
  assert.ok(cancelled)
  let n = 0
  response = () => reply(page(n, ++n))
  await unavailable()
  assert.equal(n, 32)
  assert.equal(calls.length, 35)
})

const historyHash = "e".repeat(64)
const historyFlags = [...args, "--history"]
const continuation = ["--offset", "2", "--snapshot", historyHash]
const retained = (offset = 0) => ({
  ...data,
  task: {
    ...data.task,
    revision: 10,
    history_omitted: 4,
    history: [
      { revision: 7 - offset, actor_id: "reader", from: "running", to: "blocked" },
      { revision: 8 - offset, actor_id: "reader", from: "blocked", to: "running" },
    ],
  },
  history_page: { offset, total: 4, next_offset: offset === 0 ? 2 : null, snapshot: historyHash },
})

test("history window rejects explicit invalid selectors and incomplete cursor pairs locally", async (t) => {
  const calls = fake(t, () => reply(retained()))
  for (const options of [
    ["--history"],
    continuation,
    ["--detail", ...continuation],
    ["--history", ...continuation],
    ["--detail", "--history", "--offset", "2"],
    ["--detail", "--history", "--snapshot", historyHash],
    ["--detail", "--history", "--history"],
    ["--detail", "--history", ...continuation, "--offset", "2"],
    ...["0", "01", "-1", "1.0", "1e1", "64", "9007199254740993"].map((n) => [
      "--detail",
      "--history",
      "--offset",
      n,
      "--snapshot",
      historyHash,
    ]),
    ...[historyHash.toUpperCase(), historyHash.slice(1), "x".repeat(64)].map((s) => [
      "--detail",
      "--history",
      "--offset",
      "1",
      "--snapshot",
      s,
    ]),
  ]) {
    const result = await taskShow([id, ...options, "--json"])
    assert.equal(result.code, 2, result.output)
    assert.equal(JSON.parse(result.output).ok, false)
  }
  assert.equal(calls.length, 0)
})

test("history window keeps row and byte cursors separate across a multi-fragment continuation", async (t) => {
  const earlier = retained(2)
  const bytes = Buffer.from(JSON.stringify(earlier))
  const digest = createHash("sha256").update(bytes).digest("hex")
  const part = (n: number) => ({
    snapshot: digest,
    total: bytes.length,
    offset: n,
    next_offset: n === 0 ? 12 : null,
    fragment: bytes.subarray(n, n === 0 ? 12 : bytes.length).toString("base64"),
  })
  const calls = fake(t, (_url, i) => reply(i === 0 ? retained() : part(i === 1 ? 0 : 12)))
  const latest = await taskShow(historyFlags)
  assert.equal(latest.code, 0, latest.output)
  assert.deepEqual(JSON.parse(latest.output).data, retained())
  const page = await taskShow(["--detail", "--history", ...continuation, "--id", id, "--json"])
  assert.equal(page.code, 0, page.output)
  assert.deepEqual(JSON.parse(page.output).data, earlier)
  assert.deepEqual(
    calls.map((c) => Object.fromEntries(c.url.searchParams)),
    [
      { view: "detail", history_offset: "0" },
      { view: "detail", history_offset: "2", history_snapshot: historyHash },
      { view: "detail", history_offset: "2", history_snapshot: historyHash, offset: "12", snapshot: digest },
    ],
  )
  assert.ok(calls.every((c) => c.method === "GET" && c.url.pathname.endsWith("/" + id)))
})

test("history window explains retained counts, storage omissions, review before editing and continuation", async (t) => {
  const latest = retained()
  const empty = {
    ...latest,
    task: { ...latest.task, history: [] },
    history_page: { ...latest.history_page, total: 0, next_offset: null },
  }
  const calls = fake(t, (_url, i) => reply([latest, retained(2), empty][i]))
  const show = [id, "--detail", "--history"]
  const top = await taskShow(show)
  assert.equal(top.code, 0, top.output)
  assert.match(top.output, /retained history.*2 of 4/i)
  assert.match(top.output, /earlier transitions omitted.*4/i)
  assert.match(top.output, /trim.*private backup/i)
  assert.ok(top.output.includes("--offset 2 --snapshot " + historyHash))
  const bottom = await taskShow([...show, ...continuation])
  assert.equal(bottom.code, 0, bottom.output)
  assert.doesNotMatch(bottom.output, /--offset/)
  assert.match(bottom.output, /private backup/i)
  const none = await taskShow(show)
  assert.equal(none.code, 0, none.output)
  assert.match(none.output, /retained history.*0 of 0/i)
  assert.doesNotMatch(none.output, /--offset|private backup/)
  assert.equal(calls.length, 3)
})

test("history window fails closed on unexpected, mismatched or incomplete retained records", async (t) => {
  const latest = retained()
  let value: unknown
  const calls = fake(t, () => reply(value))
  const reject = async (options: string[]) => {
    const before = calls.length
    const result = await taskShow(options)
    assert.notEqual(result.code, 0, result.output)
    assert.equal(calls.length, before + 1)
    assert.equal(JSON.parse(result.output).data, undefined)
    assert.doesNotMatch(result.output, /receipt\.log|EXCERPT/)
    return result
  }
  value = latest
  await reject(args)
  await reject([id, "--json"])
  await reject([...historyFlags, ...continuation])
  value = { ...retained(2), history_page: { ...retained(2).history_page, snapshot: "d".repeat(64) } }
  assert.equal((await reject([...historyFlags, ...continuation])).code, 3)
  for (value of [
    data,
    { ...latest, history_page: null },
    ...[
      { snapshot: "A".repeat(64) },
      { offset: 1 },
      { total: 65 },
      { total: 0 },
      { total: -2 },
      { total: 3.5 },
      { total: 1 },
      { total: 2 },
      { next_offset: 0 },
      { next_offset: 1 },
      { next_offset: 3 },
      { next_offset: null },
      { next_offset: undefined },
    ].map((change) => ({ ...latest, history_page: { ...latest.history_page, ...change } })),
    ...[
      undefined,
      [],
      [{ revision: 8 }, { revision: 7 }],
      [{ revision: 8 }, { revision: 8 }],
      [{ revision: 0 }, { revision: 8 }],
      [{ revision: 8 }, { revision: 11 }],
    ].map((history) => ({ ...latest, task: { ...latest.task, history } })),
  ])
    await reject(historyFlags)
})

test("history window accepts the oldest possible offset and never retries a stale server snapshot", async (t) => {
  const page = retained()
  const final = {
    ...page,
    task: { ...page.task, revision: 70, history: [{ revision: 2 }] },
    history_page: { offset: 63, total: 64, next_offset: null, snapshot: historyHash },
  }
  const calls = fake(t, (_url, i) =>
    i === 0
      ? reply(final)
      : Response.json(
          { ok: false, code: "snapshot_changed", message: "Task history changed. Start again at history_offset=0." },
          { status: 409 },
        ),
  )
  const options = [...historyFlags, "--offset", "63", "--snapshot", historyHash]
  const first = await taskShow(options)
  assert.equal(first.code, 0, first.output)
  assert.deepEqual(JSON.parse(first.output).data, final)
  const changed = await taskShow(options)
  assert.equal(changed.code, 3)
  assert.ok(JSON.parse(changed.output).message.includes("opencomms task show " + id + " --detail --history"))
  assert.equal(calls.length, 2)
})

test("history window guidance only on an oversized ordinary detail read, no automatic fallback", async (t) => {
  const calls = fake(t, () => reply({ ...first, total: 32 * 1024 * 1024 + 1 }))
  const normal = await taskShow(args)
  assert.notEqual(normal.code, 0)
  assert.ok(JSON.parse(normal.output).message.includes("opencomms task show " + id + " --detail --history"))
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.url.searchParams.has("history_offset"), false)
  const oversized = await taskShow(historyFlags)
  assert.notEqual(oversized.code, 0)
  assert.equal(JSON.parse(oversized.output).code, "response_unavailable")
  assert.equal(calls.length, 2)
})

function profile(t: TestContext, project: string) {
  const old = process.env
  process.env = {
    ...old,
    OPENCOMMS_NO_SPAWN: "1",
    OPENCOMMS_NO_WIZARD: "1",
    OPENCOMMS_CONFIG_DIR: join(project, "settings"),
    OPENCOMMS_ORCH_SERVE_PASSWORD: "",
  }
  t.after(() => {
    process.env = old
  })
}

test("a second page rechecks the verified workspace and refuses a new epoch for the same directory", async (t) => {
  const f = await dispatchFixture(t, "complete")
  const project = f.deps.projectDir
  profile(t, project)
  const key = newConsoleKey()
  let epochs = 0
  const paths: string[] = []
  const server = createServer((req, res) => {
    const challenge = req.headers["x-opencomms-challenge"]
    if (req.url === "/" && typeof challenge === "string" && !req.headers.authorization) {
      res.writeHead(204, { "X-OpenComms-Proof": consoleProof(key, challenge) })
      res.end()
      return
    }
    if (req.headers.authorization !== "Bearer " + key) {
      res.writeHead(401)
      res.end()
      return
    }
    res.setHeader("Content-Type", "application/json")
    if (req.url === "/api/workspace") {
      res.end(JSON.stringify({ ok: true, data: { current_project: project, project_epoch: "epoch-" + ++epochs } }))
      return
    }
    paths.push(req.url!)
    res.end(JSON.stringify({ ok: true, message: "ok", data: paths.length === 1 ? first : last }))
  })
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  const { port } = server.address() as { port: number }
  process.env.OPENCOMMS_ORCH_API_PORT = String(port)
  const published = exposeConsoleKey(port, key)
  try {
    const result = await taskShow([...args, "--project", project])
    assert.equal(result.code, 3, result.output)
    assert.match(result.output, /project|workspace/i)
    assert.doesNotMatch(result.output, /EXCERPT|receipt.log/)
    assert.equal(epochs, 2)
    assert.deepEqual(paths, ["/api/orchestrator/tasks/" + id + "?view=detail"])
  } finally {
    published.close()
    await new Promise<void>((done) => server.close(() => done()))
  }
})

test("detail JSON preserves projected editable rows for the console's exact masked proof checks", async (t) => {
  const f = await dispatchFixture(t, "complete")
  const project = f.deps.projectDir
  profile(t, project)
  const first = {
    criterion: "Basic coverage",
    kind: "check" as const,
    passed: true,
    summary: "Basic behavior verified.",
    reference: "one\r\ntwo",
  }
  const earlier = {
    criterion: "Second check",
    kind: "behavior" as const,
    passed: false,
    summary: "Original proof",
    reference: "before.txt",
  }
  const artifacts = ["token=fixture-placeholder", "before.txt"]
  await f.journal.update((s) => {
    s.coordination = { stopped: true, emergency_paused_channels: [] }
    const task = s.tasks[0]!
    task.execution_state = "blocked"
    task.blocker = "Basic reasons"
    task.acceptance_criteria = [first.criterion, earlier.criterion]
    task.evidence = [first, earlier]
    task.artifacts = artifacts
  })
  const server = await startGuiServer({ projectDir: project, hostname: "127.0.0.1", port: 0 })
  const key = exposeConsoleKey(server.port, server.token)
  process.env.OPENCOMMS_ORCH_API_PORT = String(server.port)
  const flags = ["--project", project, "--json"]
  try {
    const raw = await taskShow([f.id, ...flags])
    const detail = await taskShow([f.id, "--detail", ...flags])
    assert.equal(raw.code, 0)
    assert.equal(detail.code, 0, detail.output)
    assert.doesNotMatch(detail.output, /Basic coverage|Basic reasons|behavior verified|fixture-placeholder/)
    const baseline = JSON.parse(raw.output).data.task
    const view = JSON.parse(detail.output).data.task
    for (const field of ["acceptance_criteria", "evidence", "artifacts", "blocker"])
      assert.deepEqual(view[field], baseline[field])
    assert.equal(view.evidence[0].reference, first.reference)
    view.evidence[1].summary = "Updated proof"
    const input = (name: string, value: unknown) => {
      const path = join(project, name + ".json")
      writeFileSync(path, JSON.stringify(value))
      return path
    }
    const result = await taskTransition([
      f.id,
      "--revision",
      String(view.revision),
      "--state",
      "failed",
      "--blocker",
      view.blocker,
      "--criteria-file",
      input("criteria", view.acceptance_criteria),
      "--evidence-file",
      input("evidence", view.evidence),
      "--artifacts-file",
      input("artifacts", view.artifacts),
      ...flags,
    ])
    assert.equal(result.code, 0, result.output)
    const saved = f.read()
    assert.deepEqual(saved.evidence[0], first)
    assert.equal(saved.blocker, "Basic reasons")
    assert.deepEqual(saved.artifacts, artifacts)
    assert.deepEqual(saved.acceptance_criteria, [first.criterion, earlier.criterion])
    assert.equal(saved.evidence[1]?.summary, "Updated proof")
    assert.deepEqual(saved.history?.at(-1)?.superseded_evidence, [earlier])
  } finally {
    key.close()
    await server.close()
  }
})

test("machine detail refuses proof that still needs masking instead of returning a changed editable row", async (t) => {
  let value = ""
  const calls = fake(t, () =>
    reply({ ...data, task: { ...data.task, evidence: [{ ...data.task.evidence[0], summary: value }] } }),
  )
  for (value of [
    "Bearer fixture-hidden",
    "Bearer [redacted]",
    "Basic\f[REDACTED]",
    "Basic [REDACTED].fixture-hidden",
    "password=[REDACTED] token=fixture-hidden",
    "Basic [REDACTED] https://reader:fixture-hidden@example.invalid",
    "changed\u001b[31m",
    "token=fixture-hidden; Basic [REDACTED]",
  ]) {
    const res = await taskShow(args)
    assert.notEqual(res.code, 0)
    const failure = JSON.parse(res.output)
    assert.equal(failure.code, "response_unavailable")
    assert.match(failure.message, /masked|redact/i)
    assert.equal(failure.data, undefined)
    assert.doesNotMatch(res.output, /fixture-hidden|EXCERPT/)
    const human = await taskShow([id, "--detail"])
    assert.equal(human.code, 0)
    assert.doesNotMatch(human.output, /fixture-hidden|\u001b/)
  }
  assert.ok(calls.every((c) => c.method === "GET"))
})

test("compiled task show reads a real multi-page public record without exposing coordinator-only proof", async (t) => {
  const f = await dispatchFixture(t, "complete")
  const project = f.deps.projectDir
  profile(t, project)
  const evidence = Array.from({ length: 128 }, (_, i) => ({
    criterion: String(i) + "x".repeat(1990),
    summary: "界".repeat(4000),
    reference: "é".repeat(4000),
    kind: "check" as const,
    passed: true,
  }))
  await f.journal.update((s) => {
    s.coordination = { stopped: true, emergency_paused_channels: [] }
    s.tasks[0]!.evidence = evidence
  })
  const size = Buffer.byteLength(JSON.stringify(evidence))
  assert.ok(size > 2_500_000)
  const server = await startGuiServer({ projectDir: project, hostname: "127.0.0.1", port: 0 })
  const key = exposeConsoleKey(server.port, server.token)
  try {
    const { stdout, stderr } = await promisify(execFile)(
      process.execPath,
      [
        fileURLToPath(new URL("../../../src/cli/main.js", import.meta.url)),
        "task",
        "show",
        f.id,
        "--detail",
        "--json",
        "--project",
        project,
      ],
      {
        windowsHide: true,
        timeout: 30000,
        cwd: project,
        maxBuffer: 5_000_000,
        env: {
          SystemRoot: process.env.SystemRoot,
          PATH: "",
          HOME: project,
          USERPROFILE: project,
          OPENCOMMS_CONFIG_DIR: process.env.OPENCOMMS_CONFIG_DIR,
          OPENCOMMS_ORCH_API_PORT: String(server.port),
          OPENCOMMS_NO_SPAWN: "1",
          OPENCOMMS_NO_WIZARD: "1",
        },
      },
    )
    assert.equal(stderr.trim(), "")
    assert.ok(!stdout.includes(server.token))
    const output = JSON.parse(stdout)
    assert.equal(output.ok, true)
    assert.equal(output.data.task.task_id, f.id)
    assert.equal(output.data.task.assignment_digest, undefined)
    assert.equal(output.data.task.dispatch_checkpoint, undefined)
    assert.equal(output.data.messages.length, 1)
    assert.equal(output.data.omitted_messages, 0)
    assert.deepEqual(output.data.task.evidence, evidence)
  } finally {
    key.close()
    await server.close()
  }
})
