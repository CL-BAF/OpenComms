import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { invalidArguments } from "../../../src/cli/arguments.js"
import { runSession } from "../../../src/cli/sessions.js"
import { createChannel, drainQueue, joinChannel, sendMessage } from "../../../src/core/engine.js"
import { StateStore } from "../../../src/core/store.js"

const minute = 60_000

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "oc-push-window-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new StateStore(dir)
  const state = store.load()
  const common = { project_id: "global", worktree: dir, role_prompt: "test" }
  for (const channel of ["work", "other"]) {
    assert.ok(createChannel(state, { ...common, channel, session_id: "lead", role: "Lead" }).ok)
    assert.ok(
      joinChannel(state, {
        ...common,
        channel,
        role: "Reviewer",
        host: "opencode",
        surface: "cli",
        session_id: "root",
        host_session_id: "root",
        delivery_mode: "push",
      }).ok,
    )
  }
  store.save(state)
  const read = async () => JSON.parse((await runSession(["get", "work", "--json"], dir)).output).data
  const before = await read()
  const args = [
    "push-window",
    "work",
    "--member",
    "root",
    "--minutes",
    "120",
    "--expected-window-ms",
    "300000",
    "--channel-id",
    before.channel_id,
    "--expected-roster",
    before.roster_revision,
    "--json",
  ]
  async function change(tokens = args) {
    return runSession(tokens, dir)
  }
  const send = async (channel = "work") => {
    const update = await store.update((snapshot) => {
      assert.ok(sendMessage(snapshot, { channel, to: "root", content: "For " + channel }, "lead").ok)
    })
    return Object.values(update.messages).at(-1)!
  }
  return { store, read, before, args, change, send }
}

test("busy OpenCode mail retains a bounded age window on the selected membership only", async (t) => {
  const { store, read, before, args, change, send } = await fixture(t)
  assert.equal(invalidArguments(["session", ...args]), undefined)
  assert.equal(before.members[1].push_window_ms, 5 * minute)
  const initial = store.load()
  const result = await change()
  assert.equal(result.code, 0, result.output)
  assert.equal((await read()).members[1].push_window_ms, 120 * minute)
  initial.channels.work!.members[1]!.stale_policy.window_ms = 120 * minute
  assert.deepEqual(store.load(), initial)
  assert.notEqual((await change()).code, 0, "reject a stale previous-window value")
  const current = await send()
  const other = await send("other")
  const after = store.load()
  const held = drainQueue(after, "root", { now: other.timestamp + 11 * minute })
  assert.deepEqual(
    held.map((m) => m.message_id),
    [current.message_id],
  )
  assert.equal(after.messages[other.message_id]!.delivery_status, "stale")
  const expired = store.load()
  assert.deepEqual(drainQueue(expired, "root", { now: other.timestamp + 121 * minute }), [])
  assert.equal(expired.messages[current.message_id]!.delivery_status, "stale")
})

test("a push window cannot revive expired mail, modify a pending receipt or change a different host", async (t) => {
  const { change, args, store, send } = await fixture(t)
  const sent = await send()
  const queued = store.load()
  assert.notEqual((await change()).code, 0)
  assert.deepEqual(store.load(), queued)
  await store.update((state) => {
    assert.deepEqual(drainQueue(state, "root", { now: sent.timestamp + 11 * minute }), [])
  })
  assert.equal((await change()).code, 0)
  const saved = store.load()
  assert.equal(saved.messages[sent.message_id]!.delivery_status, "stale")
  assert.deepEqual(drainQueue(saved, "root"), [])
  assert.notEqual((await change(args.map((v) => (v === "root" ? "lead" : v)))).code, 0)
})

test("push window requires a current live roster, native root, explicit old value and bounded whole minutes", async (t) => {
  const { store, change, args } = await fixture(t)
  const previous = store.load()
  for (const key of ["--member", "--minutes", "--expected-window-ms", "--channel-id", "--expected-roster"]) {
    const i = args.indexOf(key)
    assert.notEqual((await change(args.filter((_, index) => index !== i && index !== i + 1))).code, 0)
  }
  for (const v of ["0", "4", "1441", "15.1", "1e3", "-4"]) {
    assert.notEqual((await change(args.map((word) => (word === "120" ? v : word)))).code, 0)
  }
  assert.ok(invalidArguments(["session", ...args, "--minutes", "7"]))
  assert.deepEqual(store.load(), previous)
  for (const field of ["paused", "coordination_stopped", "worktree", "role", "stale", "host_session_id"]) {
    const next = store.load()
    Object.assign(next, structuredClone(previous))
    if (!previous.coordination_stopped) delete next.coordination_stopped
    const row = next.channels.work!
    if (field === "paused") row.paused = true
    if (field === "coordination_stopped") next.coordination_stopped = true
    if (field === "worktree") row.worktree = join(row.worktree, "other")
    if (field === "role") row.members[1]!.role = "Changed"
    if (field === "stale") row.members[1]!.stale = true
    if (field === "host_session_id") row.members[1]!.host_session_id = "elsewhere"
    store.save(next)
    const frozen = store.load()
    assert.notEqual((await change()).code, 0, field)
    assert.deepEqual(store.load(), frozen, field)
  }
})
