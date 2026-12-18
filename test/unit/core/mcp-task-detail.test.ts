/** Project-only operator and member reads through the real task tool and MCP framing. */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { Readable, Writable } from "node:stream"
import { test, type TestContext } from "node:test"
import { handoverRecipient } from "../../../src/core/engine.js"
import type { MessageEnvelope } from "../../../src/core/types.js"
import { orchestratorTools } from "../../../src/mcp/orchestrator-tools.js"
import { MAX_REPLY_BYTES, McpStdioServer } from "../../../src/mcp/server.js"
import type { ContextScope } from "../../../src/orchestrator/context.js"
import type { TaskRecord } from "../../../src/orchestrator/tasks.js"
import { dispatchFixture, ok } from "./dispatch-fixture.js"

type Fixture = Awaited<ReturnType<typeof dispatchFixture>>
type Args = Record<string, unknown>
type Detail = { task: TaskRecord; messages: MessageEnvelope[] }
const name = "opencomms_task_get"
const foreign = "PRIVATE unrelated transcript"
const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex")
const jsonSize = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
const cursor = (page: { next_offset: number | null; snapshot: string }) => ({
  offset: page.next_offset,
  snapshot: page.snapshot,
})

function client(f: Fixture, identity?: () => ContextScope | null) {
  const tool = orchestratorTools(f.api, !identity, identity).find((t) => t.name === name)!
  const input = (args: Args) => ({ task_id: f.id, ...args })
  const read = async (args: Args = {}) => JSON.parse((await tool.execute(input(args))).text)
  const rpc = async (args: Args = {}) => {
    const req = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: input(args) } }
    const chunks: Buffer[] = []
    await new McpStdioServer({ name: "fixture", version: "1", tools: [tool] }).serve(
      Readable.from([JSON.stringify(req) + "\n"]),
      new Writable({
        write(chunk, _encoding, done) {
          chunks.push(chunk)
          done()
        },
      }),
    )
    const frame = Buffer.concat(chunks)
    assert.ok(frame.byteLength <= MAX_REPLY_BYTES)
    const result = JSON.parse(frame.toString("utf8"))
    assert.equal(result.id, 1)
    return result
  }
  return { read, rpc }
}

async function project(t: TestContext, count: number, body = "") {
  const f = await dispatchFixture(t, "complete")
  const engine = f.queue.load()
  const source = engine.messages[f.original.message_id!]!
  const member = source.recipient_session_id
  const endpoint = source.delivery_recipient!
  const scope: ContextScope = {
    session_id: member,
    host_session_id: null,
    channels: [{ name: "build", id: source.channel_id, endpoint }],
  }
  const reply = (i: number): MessageEnvelope => ({
    message_id: "ocm_" + i.toString(16).padStart(32, "0"),
    sender_session_id: member,
    sender_endpoint: endpoint,
    sender_role: source.recipient_role,
    recipient_session_id: source.sender_session_id,
    recipient_role: source.sender_role,
    timestamp: source.timestamp + i,
    message_type: "review_response",
    content: "reply " + i + " " + body,
    channel_id: source.channel_id,
    correlation_id: source.correlation_id,
    reply_to: source.message_id,
    root_message_id: source.message_id,
    hop_count: 1,
    delivery_status: "delivered",
    delivered_at: source.timestamp + i + 1,
    delivery_method: "pull",
    attempts: 1,
  })
  const replies = Array.from({ length: count }, (_, i) => reply(i + 1))
  // Handoff history can reference a different channel and a previous endpoint of the same member.
  const otherChannel = { ...reply(count + 1), channel_id: "retired_channel", content: foreign }
  const otherEndpoint = { ...reply(count + 2), sender_endpoint: "0".repeat(64), content: foreign }
  const rows = [otherChannel, ...replies, otherEndpoint]
  // Reference order must survive a different insertion order in the queue journal.
  for (const message of [...rows].reverse()) engine.messages[message.message_id] = message
  f.queue.save(engine)
  await f.journal.update((state) => {
    state.tasks[0]!.related_message_ids.push(...rows.map((m) => m.message_id))
  })
  const expected = [source, ...replies]
  const memberClient = client(f, () => scope)
  const admin = client(f)
  return { ...f, scope, memberClient, admin, expected }
}

test("ordinary MCP task detail preserves its original shape and filters unrelated transcripts", async (t) => {
  const f = await project(t, 2)
  const initial = readFileSync(f.journal.file)
  const rawAdmin = await f.admin.read()
  assert.equal(rawAdmin.data.messages.length, 5)
  assert.ok(JSON.stringify(rawAdmin).includes(foreign))
  for (const [reader, scope] of [
    [f.admin, undefined],
    [f.memberClient, f.scope],
  ] as const) {
    const full = await reader.read()
    assert.deepEqual(full, JSON.parse(JSON.stringify(f.api.getTask(f.id, false, scope))))
  }
  const filtered = await f.memberClient.read()
  assert.deepEqual(filtered.data.messages, f.expected)
  assert.ok(!JSON.stringify(filtered).includes(foreign))
  assert.deepEqual(readFileSync(f.journal.file), initial)
})

test("blank MCP task IDs fail with invalid_input in every view", async (t) => {
  const f = await project(t, 1)
  for (const reader of [f.admin, f.memberClient]) {
    for (const task_id of ["", "  \t\n"]) {
      for (const args of [{ task_id }, { task_id, view: "record" }, { task_id, view: "messages" }]) {
        const denied = await reader.read(args)
        assert.equal(denied.ok, false)
        assert.equal(denied.code, "invalid_input")
        assert.equal(denied.data, undefined)
      }
    }
  }
})

test("a projected interrupted dispatch keeps operator recovery details out of the new views", async (t) => {
  const f = await dispatchFixture(t, "published")
  const admin = client(f)
  const full = await admin.read()
  assert.ok(full.data.dispatch_recovery?.confirm_queued.allowed)
  assert.deepEqual(full, JSON.parse(JSON.stringify(f.api.getTask(f.id))))
  for (const view of ["record", "messages"]) {
    const projected = await admin.read({ view })
    assert.equal(projected.ok, true)
    assert.ok(!Object.hasOwn(projected.data, "dispatch_recovery"))
    assert.ok(!JSON.stringify(projected).includes(full.data.dispatch_recovery.dispatch_id))
  }
})

test("both MCP detail views use the same scope as the full task, including the message count", async (t) => {
  const f = await project(t, 2)
  const initial = readFileSync(f.journal.file)
  for (const [reader, scope] of [
    [f.admin, undefined],
    [f.memberClient, f.scope],
  ] as const) {
    const full = await reader.read()
    const record = await reader.read({ view: "record" })
    assert.equal(record.ok, true)
    assert.deepEqual(record.data, { task: full.data.task, message_count: full.data.messages.length })
    const messages = await reader.read({ view: "messages" })
    assert.equal(messages.ok, true)
    assert.equal(messages.data.task_id, f.id)
    assert.deepEqual(messages.data.messages, full.data.messages)
    assert.equal(messages.data.offset, 0)
    assert.equal(messages.data.total, full.data.messages.length)
    assert.equal(messages.data.next_offset, null)
    for (const result of [messages, record, ...(scope ? [full] : [])]) {
      assert.ok(!Object.hasOwn(result.data, "recovery") && !Object.hasOwn(result.data, "dispatch_recovery"))
      if (scope) assert.ok(!JSON.stringify(result).includes(foreign))
    }
  }
  assert.deepEqual(readFileSync(f.journal.file), initial)
})

test("MCP task message pages are ordered, replayable and reauthorised on each continuation", async (t) => {
  const f = await project(t, 69)
  const { read } = f.memberClient
  const first = (await read({ view: "messages" })).data
  assert.equal(first.total, 70)
  assert.equal(first.messages.length, 32)
  assert.equal(first.next_offset, 32)
  assert.match(first.snapshot, /^[a-f0-9]{64}$/)
  const next = { view: "messages", ...cursor(first) }
  const middle = (await read(next)).data
  assert.equal(middle.offset, 32)
  assert.equal(middle.next_offset, 64)
  assert.notEqual(middle.snapshot, first.snapshot)
  const last = (await read({ view: "messages", ...cursor(middle) })).data
  assert.equal(last.offset, 64)
  assert.equal(last.next_offset, null)
  assert.deepEqual(
    [first, middle, last].flatMap((p) => p.messages),
    f.expected,
  )
  assert.deepEqual((await read(next)).data, middle)

  const spoof = await f.memberClient.rpc({ ...next, session_id: f.scope.session_id })
  assert.equal(spoof.error?.code, -32602)
  for (const args of [
    { snapshot: first.snapshot },
    { offset: 32 },
    { ...next, view: "other" },
    { ...next, view: undefined },
    { view: "messages", offset: 3 },
    { view: "record", snapshot: first.snapshot },
    { ...next, snapshot: "bad" },
    { ...next, offset: 0 },
    { ...next, offset: -1 },
    { ...next, offset: 1.1 },
    { ...next, offset: "32" },
    { ...next, session_id: f.scope.session_id },
  ])
    assert.equal((await read(args)).code, "invalid_input")
  for (const args of [
    { ...next, offset: 1 },
    { ...next, snapshot: "f".repeat(64) },
    { ...next, view: "record" },
  ]) {
    assert.equal((await read(args)).ok, false)
  }
  for (const reader of [
    f.admin,
    client(f, () => null),
    client(f, () => ({ ...f.scope, host_session_id: "wrong" })),
    client(f, () => ({ ...f.scope, channels: [] })),
  ]) {
    const denied = await reader.read(next)
    assert.equal(denied.ok, false)
    assert.equal(denied.data, undefined)
  }
  // Even when the same endpoint is still authorised, the proof of its native identity differs.
  const bound = client(f, () => ({ ...f.scope, host_session_id: f.first.host_session_id }))
  assert.equal((await bound.read({ view: "messages" })).data.total, 70)
  assert.equal((await bound.read(next)).code, "snapshot_changed")
  // Historical tasks may have a pruned assignment. Give another task the
  // exact same visible rows so a content-only cursor would be reusable.
  const other = "tsk_" + "e".repeat(24)
  await f.journal.update((state) => {
    const archived = structuredClone(state.tasks[0]!)
    archived.task_id = other
    archived.request_id = null
    archived.request_fingerprint = null
    archived.message_id = "ocm_" + "e".repeat(32)
    archived.related_message_ids.push(archived.message_id)
    delete archived.request_target
    delete archived.assignment_digest
    state.tasks.push(archived)
  })
  const duplicate = (await read({ view: "messages", task_id: other })).data
  assert.deepEqual(duplicate.messages, first.messages)
  assert.equal(duplicate.total, first.total)
  assert.notEqual(duplicate.snapshot, first.snapshot)
  assert.equal((await read({ ...next, task_id: other })).code, "snapshot_changed")
  const queue = f.queue.load()
  queue.channels.build!.paused = true
  f.queue.save(queue)
  assert.deepEqual((await read(next)).data, middle)
  await f.journal.update((state) => {
    state.tasks.find((task) => task.task_id === f.id)!.revision++
  })
  assert.equal((await read(next)).code, "snapshot_changed")
  const fresh = (await read({ view: "messages" })).data
  queue.channels.build!.members.find((m) => m.session_id === f.scope.session_id)!.stale = true
  f.queue.save(queue)
  for (const args of [{}, { view: "record" }, { view: "messages" }, { view: "messages", ...cursor(fresh) }]) {
    const denied = await read(args)
    assert.equal(denied.ok, false)
    assert.equal(denied.data, undefined)
  }
})

test("a new binding of the same member cannot continue a former endpoint's transcript", async (t) => {
  const f = await project(t, 33)
  const page = (await f.memberClient.read({ view: "messages" })).data
  assert.equal(page.next_offset, 32)
  const queue = f.queue.load()
  const channel = queue.channels.build!
  const member = channel.members.find((m) => m.session_id === f.scope.session_id)!
  member.host_session_id = "replacement-session"
  const endpoint = handoverRecipient(member)
  assert.notEqual(endpoint, f.original.recipient_endpoint)
  f.queue.save(queue)
  const replacement = client(f, () => ({
    ...f.scope,
    host_session_id: member.host_session_id!,
    channels: [{ name: channel.name, id: channel.id, endpoint }],
  }))
  for (const reader of [f.memberClient, replacement]) {
    for (const args of [{ view: "record" }, { view: "messages" }, { view: "messages", ...cursor(page) }]) {
      const denied = await reader.read(args)
      assert.equal(denied.ok, false)
      assert.equal(denied.data, undefined)
    }
  }
})

test("MCP pruned transcripts return an empty final page and reject old positions", async (t) => {
  const f = await project(t, 35)
  const { read } = f.memberClient
  const start = (await read({ view: "messages" })).data
  const engine = f.queue.load()
  engine.messages = {}
  engine.queues = {}
  f.queue.save(engine)
  const result = await read({ view: "messages" })
  assert.equal(result.ok, true)
  assert.equal(result.data.total, 0)
  assert.equal(result.data.next_offset, null)
  assert.deepEqual(result.data.messages, [])
  assert.equal((await read({ view: "record" })).data.message_count, 0)
  assert.equal((await read({ view: "messages", ...cursor(start) })).code, "snapshot_changed")
})

test("MCP detail cursors also cover delivery changes outside the task revision", async (t) => {
  const f = await project(t, 36)
  const { read } = f.memberClient
  const page = (await read({ view: "messages" })).data
  const revision = f.read().revision
  const queue = f.queue.load()
  const row = queue.messages[f.expected.at(-1)!.message_id]!
  row.delivery_method = "push"
  f.queue.save(queue)
  assert.equal(f.read().revision, revision)
  assert.equal((await read({ view: "messages", ...cursor(page) })).code, "snapshot_changed")
  const start = (await read({ view: "messages" })).data
  const end = (await read({ view: "messages", ...cursor(start) })).data
  assert.equal(end.messages.at(-1).delivery_method, "push")
})

function checkOverflow(error: { ok: boolean; code: string; message: string; data?: unknown }) {
  assert.equal(error.ok, false)
  assert.equal(error.code, "response_unavailable")
  assert.equal(error.data, undefined)
  assert.match(error.message, /opencomms_task_get.*view="record".*view="messages".*next_offset.*snapshot/i)
  assert.ok(!error.message.includes(foreign))
}

test("MCP stdio recovers when escaping alone exceeds the frame and paginates every visible reply", async (t) => {
  const f = await project(t, 44, '"'.repeat(96_000))
  const { rpc } = f.memberClient
  const raw = JSON.stringify(f.api.getTask(f.id, false, f.scope))
  assert.ok(Buffer.byteLength(raw) < MAX_REPLY_BYTES && jsonSize(raw) > MAX_REPLY_BYTES)
  const initial = digest(readFileSync(f.journal.file))
  const queue = digest(readFileSync(f.queue.file))
  const full = await rpc()
  assert.equal(full.result?.isError, true)
  checkOverflow(JSON.parse(full.result.content[0].text))
  const detail = JSON.parse((await rpc({ view: "record" })).result.content[0].text)
  assert.equal(detail.data.message_count, 45)
  assert.equal(detail.data.task.task_id, f.id)
  assert.equal(detail.data.messages, undefined)
  const result: MessageEnvelope[] = []
  let args: Args = { view: "messages" }
  do {
    const reply = await rpc(args)
    assert.ok(!reply.result.isError)
    const { data } = JSON.parse(reply.result.content[0].text)
    assert.equal(data.total, f.expected.length)
    assert.equal(data.offset, result.length)
    assert.ok(data.messages.length > 0 && data.messages.length <= 32)
    assert.ok(jsonSize(data.messages) <= 1_500_000)
    result.push(...data.messages)
    assert.ok(result.length <= data.total)
    if (data.next_offset === null) break
    assert.equal(data.next_offset, result.length)
    args = { view: "messages", ...cursor(data) }
  } while (true)
  assert.deepEqual(result, f.expected)
  assert.equal(digest(readFileSync(f.journal.file)), initial)
  assert.equal(digest(readFileSync(f.queue.file)), queue)
})

test("message pages admit exactly 1,500,000 encoded bytes including brackets and separators", async (t) => {
  const f = await project(t, 15)
  const { read } = f.memberClient
  const queue = f.queue.load()
  const rows = f.expected.map((m) => queue.messages[m.message_id]!)
  const bytes = 1_500_000 - jsonSize(rows)
  for (let i = 1; i < rows.length; i++)
    rows[i]!.content += "x".repeat(Math.floor(bytes / 15) + (i <= bytes % 15 ? 1 : 0))
  assert.equal(jsonSize(rows), 1_500_000)
  f.queue.save(queue)
  const exact = (await read({ view: "messages" })).data
  assert.equal(jsonSize(exact.messages), 1_500_000)
  assert.equal(exact.next_offset, null)
  rows.at(-1)!.content += "x"
  f.queue.save(queue)
  const first = (await read({ view: "messages" })).data
  assert.equal(first.next_offset, 15)
  assert.equal(first.messages.length, 15)
  const last = (await read({ view: "messages", ...cursor(first) })).data
  assert.equal(last.next_offset, null)
  assert.deepEqual([...first.messages, ...last.messages], rows)
})

test("MCP task_get returns a typed failure before transport if raw task detail already exceeds the reply budget", async (t) => {
  const f = await project(t, 61, "\u754c".repeat(96_000))
  assert.ok(jsonSize(f.api.getTask(f.id, false, f.scope)) > MAX_REPLY_BYTES)
  checkOverflow(await f.memberClient.read())
  const first = await f.memberClient.read({ view: "messages" })
  assert.ok(first.ok && first.data.messages.length > 0 && jsonSize(first.data.messages) <= 1_500_000)
  assert.ok(first.data.next_offset < 32)
})

test("large task records roundtrip through bounded base64 fragments and reject stale or unrelated continuations", async (t) => {
  const f = await project(t, 2)
  const content = "\u754c".repeat(3999)
  await f.journal.update((state) => {
    state.tasks[0]!.evidence = Array.from({ length: 128 }, (_, i) => ({
      criterion: "Acceptance " + i + " " + content.slice(0, 1600),
      kind: "check",
      passed: true,
      summary: content,
      reference: content,
    }))
  })
  const { read } = f.memberClient
  const full = ok<Detail>(f.api.getTask(f.id, false, f.scope))
  const expected = { task: full.task, message_count: full.messages.length }
  const total = jsonSize(expected)
  assert.ok(total > 2_500_000)
  const first = (await read({ view: "record" })).data
  assert.equal(first.total, total)
  assert.equal(first.offset, 0)
  assert.match(first.sha256, /^[a-f0-9]{64}$/)
  assert.ok(first.next_offset > 0)
  const next = { view: "record", ...cursor(first) }
  const fragments: Buffer[] = []
  let part = first,
    size = 0
  do {
    assert.equal(part.offset, size)
    assert.equal(part.total, total)
    assert.equal(part.sha256, first.sha256)
    assert.equal(part.task, undefined)
    assert.equal(part.messages, undefined)
    const decoded = Buffer.from(part.fragment, "base64")
    assert.ok(decoded.length > 0 && decoded.toString("base64") === part.fragment)
    fragments.push(decoded)
    size += decoded.length
    assert.ok(size <= total)
    if (part.next_offset === null) break
    assert.equal(part.next_offset, size)
    part = (await read({ view: "record", ...cursor(part) })).data
  } while (true)
  const buffer = Buffer.concat(fragments)
  assert.equal(size, total)
  assert.equal(digest(buffer), first.sha256)
  assert.deepEqual(
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer)),
    JSON.parse(JSON.stringify(expected)),
  )
  assert.equal((await f.admin.read(next)).ok, false)
  assert.equal((await read({ ...next, view: "messages" })).ok, false)
  await f.journal.update((state) => {
    state.tasks[0]!.revision++
  })
  assert.equal((await read(next)).code, "snapshot_changed")
})
