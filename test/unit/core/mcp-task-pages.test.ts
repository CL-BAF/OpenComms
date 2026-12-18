/** Local task pages use the pinned request scope on every read. No vendor processes. */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { Readable, Writable } from "node:stream"
import { test, type TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import { handoverRecipient, joinChannel } from "../../../src/core/engine.js"
import { saveMemberPin } from "../../../src/mcp/identity.js"
import { orchestratorTools } from "../../../src/mcp/orchestrator-tools.js"
import { MAX_REPLY_BYTES, McpStdioServer } from "../../../src/mcp/server.js"
import type { ContextScope } from "../../../src/orchestrator/context.js"
import type { TaskRecord } from "../../../src/orchestrator/tasks.js"
import { dispatchFixture, ok } from "./dispatch-fixture.js"

type Fixture = Awaited<ReturnType<typeof dispatchFixture>>
const board = { view: "board" }
function list(f: Fixture, identity?: () => ContextScope | null) {
  const tool = orchestratorTools(f.api, !identity, identity).find((t) => t.name === "opencomms_task_list")!
  return async (args: Record<string, unknown> = {}) => JSON.parse((await tool.execute(args)).text)
}

async function project(t: TestContext, native?: string) {
  const f = await dispatchFixture(t, "complete")
  const projectDir = f.journal.projectDir
  const member = "member_board"
  assert.ok(saveMemberPin(projectDir, member, "mcp"))
  const state = f.queue.load()
  ok(
    joinChannel(state, {
      channel: "build",
      project_id: "gui-local-project",
      worktree: projectDir,
      session_id: member,
      host_session_id: native,
      host: "mcp",
      surface: "mcp",
      role: "Reader",
      role_prompt: "Read assigned work.",
      delivery_mode: "pull",
    }),
  )
  const row = state.channels.build!
  const endpoint = handoverRecipient(row.members.find((m) => m.session_id === member)!)
  f.queue.save(state)
  const scope: ContextScope = {
    session_id: member,
    host_session_id: null,
    channels: [{ name: "build", id: row.id, endpoint }],
  }
  const hidden = f.id
  const key = (i: number, n: number) => i.toString(16).padStart(n, "0")
  const task = (i: number, body: string): TaskRecord => {
    // Historical records have no live envelope. Preserve the real assignment
    // above for another member and bind each synthetic row to this membership.
    const message_id = "ocm_" + key(i, 32)
    const copy: TaskRecord = {
      ...f.original,
      task_id: "tsk_" + key(i, 24),
      request_id: null,
      request_fingerprint: null,
      recipient_session_id: member,
      recipient_endpoint: endpoint,
      message_id,
      related_message_ids: [message_id],
      dependencies: [hidden],
      execution_state: "cancelled",
      delivery_state: "failed",
      title: "Closed task " + i,
      body,
    }
    delete copy.assignment_digest
    delete copy.request_target
    return copy
  }
  const fill = (count: number, body = "PRIVATE task body") => {
    const current = f.journal.load()
    current.tasks = [f.original, ...Array.from({ length: count }, (_, i) => task(i, body))]
    f.journal.save(current)
  }
  return { ...f, scope, hidden, fill, member, endpoint, projectDir }
}

test("MCP full task lists keep the inline contract for ordinary member and admin calls", async (t) => {
  const f = await project(t)
  f.fill(2)
  for (const scope of [undefined, f.scope]) {
    const get = list(f, scope ? () => scope : undefined)
    const result = await get()
    assert.deepEqual(result, JSON.parse(JSON.stringify(f.api.listTasks({}, scope))))
    assert.equal(result.data.tasks.length, scope ? 2 : 3)
    assert.equal((await get(board)).data.total, scope ? 2 : 3)
  }
})

test("the same visible board cannot carry a cursor across a change in verified native identity", async (t) => {
  const native = "fixture-session-board"
  const f = await project(t, native)
  f.fill(102)
  const pinned = list(f, () => f.scope)
  const bound = list(f, () => ({ ...f.scope, host_session_id: native }))
  const a = (await pinned(board)).data
  const b = (await bound(board)).data
  assert.equal(a.total, 102)
  assert.deepEqual(a.tasks, b.tasks)
  assert.notEqual(a.snapshot, b.snapshot)
  assert.ok(!JSON.stringify(b).includes(native))
  assert.equal((await bound({ ...board, offset: a.next_offset, snapshot: a.snapshot })).code, "snapshot_changed")
  assert.equal((await bound({ ...board, offset: b.next_offset, snapshot: b.snapshot })).data.tasks.length, 2)
})

test("MCP board pages filter before counting, preserve blockers and reject stale or unrelated continuations", async (t) => {
  const f = await project(t)
  f.fill(201)
  const token = f.journal.load().trust.owner_confirm_token
  await f.journal.update((state) => {
    state.tasks[1]!.title = "operator value " + token
    state.tasks[2]!.blocker = "password=EXAMPLE_ONLY"
  })
  const read = list(f, () => f.scope)
  const first = await read(board)
  assert.equal(first.ok, true)
  assert.equal(first.data.total, 201)
  assert.equal(first.data.tasks.length, 100)
  assert.equal(first.data.next_offset, 100)
  assert.match(first.data.snapshot, /^[a-f0-9]{64}$/)
  const text = JSON.stringify(first)
  for (const secret of [
    f.hidden,
    f.member,
    f.endpoint,
    token,
    "EXAMPLE_ONLY",
    "PRIVATE task body",
    "request_target",
    "assignment_digest",
    "dispatch_checkpoint",
    "recipient_session_id",
    "host_session_id",
  ])
    assert.equal(text.includes(secret), false)
  assert.match(text, /\[REDACTED\]/)
  const one = first.data.tasks[0]
  assert.deepEqual(one.dependencies, [])
  assert.deepEqual(one.dependency_blockers, [])
  assert.deepEqual(one.ownership_conflicts, [])
  assert.equal(one.dependency_count, 1)
  assert.equal(one.dependency_blocker_count, 1)
  assert.equal(one.conflict_count, 1)
  const cursor = { ...board, offset: first.data.next_offset, snapshot: first.data.snapshot }
  const middle = await read(cursor)
  const last = await read({ ...board, offset: middle.data.next_offset, snapshot: middle.data.snapshot })
  assert.ok(middle.ok && last.ok)
  assert.notEqual(middle.data.snapshot, first.data.snapshot)
  assert.equal(last.data.next_offset, null)
  const ids = [first, middle, last].flatMap((page) => page.data.tasks.map((r: TaskRecord) => r.task_id))
  assert.deepEqual(
    ids,
    (await read()).data.tasks.map((r: TaskRecord) => r.task_id),
  )
  assert.equal(new Set(ids).size, 201)
  assert.deepEqual(await read(cursor), middle)
  for (const args of [
    { ...cursor, offset: 1 },
    { ...cursor, offset: 200 },
    { ...cursor, snapshot: "0".repeat(64) },
    { ...board, offset: 201, snapshot: last.data.snapshot },
  ]) {
    assert.equal((await read(args)).ok, false)
  }
  for (const args of [
    { offset: 1 },
    { ...board, offset: 1 },
    { ...board, snapshot: cursor.snapshot },
    { ...cursor, offset: 0 },
    { ...cursor, offset: -1 },
    { ...cursor, snapshot: "bad" },
    { ...board, session_id: "other" },
  ]) {
    assert.equal((await read(args)).code, "invalid_input")
  }
  assert.equal((await list(f)(cursor)).ok, false)
  assert.equal((await list(f, () => null)(cursor)).ok, false)
  assert.equal((await list(f, () => ({ ...f.scope, host_session_id: "different" }))(cursor)).ok, false)
  const queue = f.queue.load()
  queue.channels.build!.paused = true
  f.queue.save(queue)
  assert.deepEqual(await read(cursor), middle)
  await f.journal.update((state) => {
    state.tasks[0]!.title = "Different hidden title"
    state.tasks[0]!.revision++
    state.agents[0]!.last_heartbeat = (state.agents[0]!.last_heartbeat ?? 0) + 1
  })
  assert.deepEqual(await read(cursor), middle)
  await f.journal.update((state) => {
    state.tasks.at(-1)!.revision++
  })
  assert.equal((await read(cursor)).code, "snapshot_changed")
  const active = f.queue.load()
  active.channels.build!.members.find((m) => m.session_id === f.member)!.stale = true
  f.queue.save(active)
  assert.equal((await read(board)).ok, false)
})

test("real pinned MCP stdio gives typed board guidance for oversized escaped lists and pages safely", async (t) => {
  const f = await project(t)
  // Less than 16 MiB as a tool string but more than 16 MiB after JSON-RPC escaping.
  f.fill(103, '"'.repeat(44_000))
  const full = JSON.stringify(f.api.listTasks({}, f.scope))
  assert.ok(Buffer.byteLength(full) < 16 * 1024 * 1024 && Buffer.byteLength(JSON.stringify(full)) > 16 * 1024 * 1024)
  const previous = readFileSync(f.journal.file)
  const cmd = fileURLToPath(new URL("../../../src/mcp/main.js", import.meta.url))
  function invoke(...requests: Record<string, unknown>[]) {
    const input =
      requests
        .map((args, i) =>
          JSON.stringify({
            jsonrpc: "2.0",
            id: i + 1,
            method: "tools/call",
            params: { name: "opencomms_task_list", arguments: args },
          }),
        )
        .join("\n") + "\n"
    const output = execFileSync(process.execPath, [cmd, f.projectDir, "--host", "mcp"], {
      encoding: "utf8",
      stdio: "pipe",
      input,
      windowsHide: true,
      timeout: 15000,
      env: { SystemRoot: process.env.SystemRoot, OPENCOMMS_MEMBER_ID: f.member, OPENCOMMS_NO_SPAWN: "1" },
    })
    return output
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
  }
  const [large, start, invalid] = invoke({}, board, { ...board, session_id: f.member })
  assert.equal(large.result?.isError, true)
  const error = JSON.parse(large.result.content[0].text)
  assert.equal(error.code, "response_unavailable")
  assert.match(error.message, /opencomms_task_list.*board.*next_offset.*snapshot/i)
  assert.equal(error.data, undefined)
  assert.equal(invalid.error.code, -32602)
  const first = JSON.parse(start.result.content[0].text)
  assert.equal(first.data.total, 103)
  assert.equal(first.data.tasks.length, 100)
  const [later] = invoke({ ...board, offset: first.data.next_offset, snapshot: first.data.snapshot })
  const last = JSON.parse(later.result.content[0].text)
  assert.equal(last.data.tasks.length, 3)
  assert.equal(last.data.next_offset, null)
  assert.deepEqual(readFileSync(f.journal.file), previous)
  f.fill(190, "x".repeat(89_000))
  const oversized = await list(f, () => f.scope)()
  assert.equal(oversized.code, "response_unavailable")
  assert.equal(oversized.data, undefined)
})

test("an inline result exactly filling the frame is preserved and a replacement error never acknowledges delivery", async () => {
  const empty =
    JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "" }], isError: false } }) + "\n"
  const body = "x".repeat(MAX_REPLY_BYTES - Buffer.byteLength(empty))
  const written: boolean[] = []
  const server = new McpStdioServer({
    name: "fixture",
    version: "1",
    tools: [
      {
        name: "bounded",
        description: "Synthetic frame",
        oversizedError: "read a page",
        inputSchema: { type: "object", properties: {} },
        async execute() {
          return {
            text: body,
            async afterWrite(delivered) {
              written.push(delivered)
            },
          }
        },
      },
    ],
  })
  const call = (id: number | string, modern = false) =>
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: "bounded",
        ...(modern
          ? {
              _meta: {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientCapabilities": {},
              },
            }
          : {}),
      },
    }) + "\n"
  const frames: Array<number | { content: { text: string }[]; isError: boolean; resultType?: string }> = []
  await server.serve(
    Readable.from([call(1), call("\u0001".repeat(1024)), call(2, true)]),
    new Writable({
      write(chunk, _encoding, done) {
        frames.push(chunk.length > 10000 ? chunk.length : JSON.parse(chunk.toString()).result)
        done()
      },
    }),
  )
  assert.deepEqual(frames, [
    MAX_REPLY_BYTES,
    { content: [{ type: "text", text: "read a page" }], isError: true },
    { resultType: "complete", content: [{ type: "text", text: "read a page" }], isError: true },
  ])
  assert.deepEqual(written, [true, false, false])
})
