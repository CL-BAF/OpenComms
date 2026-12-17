/** A pre-v1.6 disconnect could orphan handovers. These are all disposable local stores. */
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { ArchiveStore } from "../../../src/core/archive.js"
import {
  drainQueue,
  joinChannel,
  markDeliveryUncertain,
  newMessageId,
  sendOperatorMessage,
} from "../../../src/core/engine.js"
import { StateStore } from "../../../src/core/store.js"
import { exposeConsoleKey } from "../../../src/gui/access.js"
import { startGuiServer } from "../../../src/gui/server.js"
import { channelOperations } from "../../../src/orchestrator/channels.js"
import { OrchestratorStore } from "../../../src/orchestrator/state.js"

const reserved = { channel: "@unresolved" }
type Held = {
  message_id: string | null
  channel_id: string | null
  correlation_id: string | null
  attempts: number
  timestamp: number
  delivery_started_at: number | null
  delivery_status: string
  channel_lifecycle: string
  provenance: string
  owner_lost: boolean | null
  allowed_decisions: string[]
  retry_blocker: string | null
  reason: string
}
type Page = { messages: Held[]; total: number; next_before_id: string | null; guidance: string }

async function fixture(t: TestContext, orphan = true) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "oc orphan ")))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }))
  const dir = join(root, "project")
  mkdirSync(dir)
  const store = new StateStore(dir)
  const ops = channelOperations(store, new ArchiveStore(dir), new OrchestratorStore(dir, store))
  const channel = "review"
  assert.ok((await ops.sessionCreate({ name: channel })).ok)
  const state = store.load()
  const member = "private-member"
  const linked = joinChannel(state, {
    channel,
    session_id: member,
    role: "Reviewer",
    role_prompt: "private-role",
    project_id: "gui-local-project",
    worktree: dir,
    host: "codex",
    host_session_id: "private-native",
    surface: "mcp",
    delivery_mode: "pull",
  })
  assert.ok(linked.ok, linked.message)
  for (const i of [1, 2]) {
    const sent = sendOperatorMessage(state, { channel, to: member, content: "private-body-" + i })
    assert.ok(sent.ok, sent.message)
  }
  const held = drainQueue(state, member)
  assert.equal(held.length, 2)
  markDeliveryUncertain(
    state,
    member,
    held.map((m) => m.message_id),
    "private-provider-error",
  )
  // Reproduce the previous last-member cleanup without relying on today's disconnect behavior.
  if (orphan) delete state.channels[channel]
  store.save(state)
  const page = (extra = {}) => {
    const reply = ops.messagesList({ ...reserved, ...extra })
    assert.ok(reply.ok, reply.message)
    return reply.data as Page
  }
  return { root, dir, store, ops, channel, member, held, page }
}

test("operator recovery lists exact held metadata even if another channel reuses the name", async (t) => {
  const { store, channel, ops, page, held } = await fixture(t)
  assert.equal(ops.messagesList({ channel }).ok, false)
  assert.ok((await ops.sessionCreate({ name: channel })).ok)
  assert.equal((ops.messagesList({ channel }).data as Page).messages.length, 0)
  const before = readFileSync(store.file)
  const first = page({ limit: 1 })
  assert.equal(first.total, 2)
  assert.equal(first.messages.length, 1)
  const row = first.messages[0]!
  assert.equal(row.message_id, held[1]!.message_id)
  assert.equal(row.channel_id, held[1]!.channel_id)
  assert.equal(row.correlation_id, held[1]!.correlation_id)
  assert.equal(row.attempts, 1)
  assert.equal(row.timestamp, held[1]!.timestamp)
  assert.equal(row.delivery_started_at, held[1]!.delivery_started_at)
  assert.equal(row.delivery_status, "uncertain")
  assert.equal(row.provenance, "operator")
  assert.equal(row.channel_lifecycle, "missing")
  assert.deepEqual(row.allowed_decisions, ["accepted", "reject"])
  assert.match(row.retry_blocker!, /channel|unavailable/i)
  assert.ok(row.reason)
  assert.match(first.guidance, /message resolve.*--attempts.*--confirm/)
  assert.doesNotMatch(
    JSON.stringify(first),
    /private-|delivery_owner_pid|delivery_error|delivery_recipient|host_session|session_id|content|role_prompt/,
  )
  assert.equal(first.next_before_id, row.message_id)
  const older = page({ limit: 1, before_id: first.next_before_id })
  assert.equal(older.messages[0]!.message_id, held[0]!.message_id)
  assert.equal(older.next_before_id, null)
  assert.deepEqual(readFileSync(store.file), before)
  const proof = { message_id: row.message_id, expected_attempts: row.attempts, confirm: true }
  assert.equal((await ops.deliveryResolve({ ...proof, decision: "retry" })).ok, false)
  assert.equal((await ops.deliveryResolve({ ...proof, decision: "accepted", confirm: false })).ok, false)
  assert.equal((await ops.deliveryResolve({ ...proof, decision: "accepted", expected_attempts: 0 })).ok, false)
  assert.equal((await ops.deliveryResolve({ ...proof, decision: "accepted", expected_attempts: undefined })).ok, false)
  assert.deepEqual(readFileSync(store.file), before)
  assert.ok((await ops.deliveryResolve({ ...proof, decision: "accepted" })).ok)
  assert.equal(ops.messagesList({ ...reserved, before_id: first.next_before_id }).ok, false)
  assert.equal(page().total, 1)
  assert.equal((await ops.deliveryResolve({ ...proof, decision: "reject" })).ok, false)
  assert.equal(store.load().messages[row.message_id!]!.delivery_status, "delivered")
})

test("in-flight work waits for a known owner, with explicit settlement only after original ownership is lost", async (t) => {
  const { ops, store, held, page } = await fixture(t)
  const state = store.load()
  const [live, unknown] = held.map((m) => state.messages[m.message_id]!)
  for (const m of [live!, unknown!]) {
    m.delivery_status = "in_flight"
    delete m.delivery_error
  }
  live!.delivery_owner_pid = process.pid
  store.save(state)
  const before = readFileSync(store.file)
  const rows = page().messages
  const waiting = rows.find((m) => m.message_id === live!.message_id)!
  const lost = rows.find((m) => m.message_id === unknown!.message_id)!
  assert.equal(waiting.delivery_status, "in_flight")
  assert.equal(waiting.owner_lost, false)
  assert.deepEqual(waiting.allowed_decisions, [])
  assert.equal(lost.delivery_status, "in_flight")
  assert.equal(lost.owner_lost, true)
  assert.deepEqual(lost.allowed_decisions, ["accepted", "reject"])
  assert.deepEqual(readFileSync(store.file), before)
  assert.ok(
    (
      await ops.deliveryResolve({
        message_id: lost.message_id,
        expected_attempts: 1,
        confirm: true,
        decision: "reject",
      })
    ).ok,
  )
  assert.equal(
    (
      await ops.deliveryResolve({
        message_id: waiting.message_id,
        expected_attempts: 1,
        confirm: true,
        decision: "accepted",
      })
    ).ok,
    false,
  )
  const now = store.load()
  assert.equal(now.messages[live!.message_id]!.delivery_status, "in_flight")
  assert.equal(now.messages[unknown!.message_id]!.delivery_status, "rejected")
  assert.equal(page().total, 1)
})

test("a new owner observed after inspection prevents settling a formerly abandoned handover", async (t) => {
  const { store, ops, held, page } = await fixture(t)
  const id = held[0]!.message_id
  const state = store.load()
  state.messages[id]!.delivery_status = "in_flight"
  delete state.messages[id]!.delivery_error
  store.save(state)
  const item = page().messages.find((m) => m.message_id === id)!
  assert.equal(item.owner_lost, true)
  for (const pid of [process.pid, 0x80000000]) {
    const changed = store.load()
    changed.messages[id]!.delivery_owner_pid = pid
    store.save(changed)
    const before = readFileSync(store.file)
    const result = await ops.deliveryResolve({
      message_id: id,
      expected_attempts: item.attempts,
      decision: "accepted",
      confirm: true,
    })
    assert.equal(result.ok, false)
    assert.deepEqual(page().messages.find((m) => m.message_id === id)!.allowed_decisions, [])
    assert.deepEqual(readFileSync(store.file), before)
  }
})

test("equal-time recovery pages are bounded, exclusive and exclude settled rows", async (t) => {
  const { store, held, page } = await fixture(t)
  const state = store.load()
  const original = state.messages[held[0]!.message_id]!
  delete original.delivery_started_at
  state.messages[held[1]!.message_id]!.delivery_status = "rejected"
  const ids = [original.message_id]
  for (let n = 0; n < 501; n++) {
    const id = newMessageId()
    state.messages[id] = { ...original, message_id: id }
    ids.push(id)
  }
  store.save(state)
  assert.equal(page().messages.length, 100)
  const first = page({ limit: 500 })
  assert.equal(first.total, 502)
  assert.equal(first.messages.length, 500)
  assert.ok(Buffer.byteLength(JSON.stringify(first)) < 750_000)
  assert.equal(first.messages[0]!.delivery_started_at, null)
  assert.equal(first.next_before_id, first.messages.at(-1)!.message_id)
  const last = page({ limit: 500, before_id: first.next_before_id })
  assert.equal(last.next_before_id, null)
  assert.deepEqual(
    [...first.messages, ...last.messages].map((row) => row.message_id),
    ids.reverse(),
  )
})

test("held status, attempt and provenance stay separate from unsupported or private identifiers", async (t) => {
  const { store, held, ops, page } = await fixture(t, false)
  const state = store.load()
  const first = state.messages[held[0]!.message_id]!
  const last = state.messages[held[1]!.message_id]!
  first.delivery_retired = true
  first.delivery_recovered = true
  first.message_type = "system"
  delete first.operator_origin
  delete state.messages[last.message_id]
  last.message_id = "ocm_private-marker"
  last.channel_id = "chn_private-marker"
  last.correlation_id = "cor_private-marker"
  last.timestamp = first.timestamp
  delete last.operator_origin
  state.messages[last.message_id] = last
  store.save(state)
  const newest = page({ limit: 1 })
  const withheld = newest.messages[0]!
  assert.equal(withheld.provenance, "untrusted_peer")
  assert.equal(withheld.message_id, null)
  assert.equal(withheld.channel_id, null)
  assert.equal(withheld.correlation_id, null)
  assert.deepEqual(withheld.allowed_decisions, [])
  assert.doesNotMatch(JSON.stringify(newest), /private-/)
  assert.ok(newest.next_before_id)
  const older = page({ before_id: newest.next_before_id })
  assert.equal(older.messages[0]!.provenance, "notice")
  assert.deepEqual(older.messages[0]!.allowed_decisions, ["accepted", "reject"])
  assert.match(older.messages[0]!.retry_blocker!, /retired/i)
  for (const extra of [
    { name: "review" },
    { channel_id: first.channel_id },
    { search: "review" },
    { view: "all" },
    { status: "uncertain" },
    { before: 0 },
    { before_id: "" },
    { before_id: "ocm_missing" },
    { limit: 0 },
    { limit: null },
    { limit: 501 },
    { limit: "1" },
    { limit: 1.2 },
  ]) {
    assert.equal(ops.messagesList({ ...reserved, ...extra }).ok, false)
  }
})

const execute = promisify(execFile)
const command = fileURLToPath(new URL("../../../src/cli/main.js", import.meta.url))
test("real CLI and loopback console pin the project, reject stale orphan decisions and never replay", async (t) => {
  const { root, dir, store, member, held } = await fixture(t)
  const other = join(root, "other")
  mkdirSync(other)
  const prior = process.env.OPENCOMMS_CONFIG_DIR
  process.env.OPENCOMMS_CONFIG_DIR = join(root, "operator")
  t.after(() => {
    if (prior === undefined) delete process.env.OPENCOMMS_CONFIG_DIR
    else process.env.OPENCOMMS_CONFIG_DIR = prior
  })
  const server = await startGuiServer({ projectDir: dir, hostname: "127.0.0.1", port: 0 })
  const key = exposeConsoleKey(server.port, server.token)
  try {
    const denied = await fetch("http://127.0.0.1:" + server.port + "/api/sessions/%40unresolved/messages")
    assert.equal(denied.status, 401)
    assert.doesNotMatch(await denied.text(), /ocm_|private-/)
    const invoke = async (cwd: string, expected: number, ...args: string[]) => {
      const result = await execute(process.execPath, [command, "message", ...args, "--json"], {
        cwd,
        windowsHide: true,
        timeout: 15000,
        env: { ...process.env, OPENCOMMS_ORCH_API_PORT: String(server.port) },
      }).then(
        (r) => ({ ...r, code: 0 }),
        (error) => error as { code: number; stdout: string; stderr: string },
      )
      assert.equal(result.code, expected, result.stdout + result.stderr)
      assert.equal((result.stdout + result.stderr).includes(server.token), false)
      assert.doesNotMatch(result.stdout + result.stderr, /private-/)
      const response = JSON.parse(result.stdout)
      assert.equal(response.ok, expected === 0)
      return response.data as Page
    }
    await invoke(other, 3, "unresolved")
    await invoke(dir, 2, "unresolved", "--search", "review")
    await invoke(dir, 2, "unresolved", "--channel", "review")
    await invoke(dir, 2, "unresolved", "--limit", "0")
    await invoke(dir, 2, "list", "--channel", "@unresolved")
    const page = await invoke(dir, 0, "unresolved", "--limit", "1")
    assert.equal(page.total, 2)
    const item = page.messages[0]!
    const next = await invoke(other, 0, "unresolved", "--project", dir, "--before-id", page.next_before_id!)
    const last = next.messages[0]!
    assert.equal(last.message_id, held[0]!.message_id)
    const select = ["resolve", "--id", item.message_id!, "--confirm", "--decision"]
    await invoke(other, 3, ...select, "accepted", "--attempts", "1")
    await invoke(dir, 2, ...select, "accepted")
    await invoke(dir, 2, ...select, "accepted", "--attempts", "0")
    await invoke(dir, 2, ...select, "retry", "--attempts", "1")
    assert.equal(store.load().messages[item.message_id!]!.delivery_status, "uncertain")
    await invoke(dir, 0, ...select, "accepted", "--attempts", String(item.attempts))
    await invoke(
      other,
      0,
      "resolve",
      "--project",
      dir,
      "--id",
      last.message_id!,
      "--attempts",
      String(last.attempts),
      "--confirm",
      "--decision",
      "reject",
    )
    assert.equal((await invoke(dir, 0, "unresolved")).total, 0)
    const final = store.load()
    assert.equal(final.messages[item.message_id!]!.delivery_status, "delivered")
    assert.equal(final.messages[last.message_id!]!.delivery_status, "rejected")
    assert.deepEqual(final.queues[member] ?? [], [])
  } finally {
    key.close()
    await server.close()
  }
})
