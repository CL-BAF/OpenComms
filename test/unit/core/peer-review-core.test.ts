import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { Readable, Writable } from "node:stream"
import { setCoordination } from "../../../src/orchestrator/channels.js"
import { OrchestratorStore } from "../../../src/orchestrator/state.js"
import { hookFromInput } from "../../../src/adapters/claude-code/hooks.js"
import {
  createChannel,
  disconnectChannel,
  drainQueue,
  joinChannel,
  markDeliveryUncertain,
  resolveUncertainDelivery,
  sendMessage,
} from "../../../src/core/engine.js"
import { emptyState, StateStore } from "../../../src/core/store.js"
import { readBoundedInput, writeFrame } from "../../../src/core/transport.js"
import { LEGACY_STATE_DIR, STATE_FILE, type JoinInput } from "../../../src/core/types.js"
import { registerProjectMember } from "../../../src/integrations/member-registration.js"
import { LEGACY_MEMBER_PIN_FILE, loadMemberPin, pinPayload } from "../../../src/mcp/identity.js"

function fixture(t: TestContext) {
  const parent = realpathSync.native(tmpdir())
  const dir = mkdtempSync(join(parent, "opencomms-review-"))
  t.after(() => {
    assert.equal(dirname(realpathSync.native(dir)), parent)
    assert.ok(basename(dir).startsWith("opencomms-review-"))
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const store = new StateStore(dir)
  const legacy = join(dir, LEGACY_STATE_DIR, STATE_FILE)
  return { dir, store, legacy }
}

function conversation(t: TestContext) {
  const { dir, store } = fixture(t)
  const state = store.load()
  const origin = { channel: "review", role_prompt: "fixture", project_id: "project", worktree: dir }
  const reader: JoinInput = {
    ...origin,
    session_id: "reader",
    role: "Reviewer",
    host: "claude-code",
    surface: "mcp",
    delivery_mode: "pull",
    host_session_id: "first-native",
  }
  assert.ok(createChannel(state, { ...origin, session_id: "sender", role: "Builder" }).ok)
  assert.ok(joinChannel(state, reader).ok)
  assert.ok(sendMessage(state, { channel: origin.channel, content: "private fixture" }, "sender").ok)
  const id = state.queues.reader?.[0]
  assert.ok(id)
  return { dir, store, state, reader, id }
}

function simulatedHook(t: TestContext, dir: string, event: string) {
  for (const key of ["OPENCOMMS_MEMBER_ID", "CLAUDE_CODE_SESSION_ID", "CLAUDE_PROJECT_DIR"]) {
    const original = process.env[key]
    delete process.env[key]
    t.after(() => {
      if (original !== undefined) process.env[key] = original
      else delete process.env[key]
    })
  }
  return hookFromInput({ hook_event_name: event, session_id: "first-native", cwd: dir }, "claude-code", dir)
}

test("discovering a legacy project cannot clear a newer durable emergency stop", (t) => {
  const { store, legacy } = fixture(t)
  const stopped = store.load()
  stopped.coordination_stopped = true
  store.save(stopped)
  mkdirSync(dirname(legacy))
  writeFileSync(legacy, JSON.stringify({ ...emptyState(), schema_version: 1 }))
  assert.equal(store.load().coordination_stopped, true)
})

test("migration rejects invalid legacy UTF-8 without normalizing bytes into the backup", (t) => {
  const { store, legacy } = fixture(t)
  const [head, tail] = JSON.stringify({ ...emptyState(), schema_version: 1, detail: "#bad#" }).split("#bad#")
  const original = Buffer.concat([Buffer.from(head!), Buffer.from([0xff]), Buffer.from(tail!)])
  mkdirSync(dirname(legacy))
  writeFileSync(legacy, original)
  assert.ok(!store.load().migrated_from_v1)
  assert.deepEqual(readFileSync(legacy), original)
  const backup = join(store.dir, "state.v1.bak.json")
  if (existsSync(backup)) assert.deepEqual(readFileSync(backup), original)
})

test("copying an old snapshot cannot bypass the revision check and clear a stop", async (t) => {
  const { store } = fixture(t)
  const old = structuredClone(store.load())
  await store.update((current) => {
    current.coordination_stopped = true
  })
  assert.throws(() => store.save(old))
  assert.equal(store.load().coordination_stopped, true)
})

test("a direct save from outside an active project lease cannot overtake its writer", async (t) => {
  const { store, dir } = fixture(t)
  const competing = new StateStore(dir)
  const state = competing.load()
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  let acquired!: () => void
  const active = new Promise<void>((resolve) => (acquired = resolve))
  const writer = store.withLock(async () => {
    acquired()
    await gate
    const current = store.load()
    current.coordination_stopped = true
    store.save(current)
  })
  try {
    await Promise.race([active, writer])
    assert.throws(() => competing.save(state))
  } finally {
    release()
    await writer
  }
  assert.equal(store.load().coordination_stopped, true)
})

test("pending mail missing from the FIFO cannot silently vanish on reload", (t) => {
  const { store, state, id } = conversation(t)
  store.save(state)
  state.queues.reader = []
  writeFileSync(store.file, JSON.stringify(state))
  const reloaded = store.load()
  assert.ok(reloaded.recovery_required || reloaded.queues.reader?.includes(id))
})

test("reusing an OpenComms member ID does not transfer an uncertain delivery to another conversation", (t) => {
  const { state, reader, id } = conversation(t)
  assert.equal(drainQueue(state, reader.session_id)[0]?.message_id, id)
  markDeliveryUncertain(state, reader.session_id, [id], "simulated crash")
  const leave = disconnectChannel(state, { channel: reader.channel, session_id: reader.session_id })
  if (!leave.ok) return
  const replacement = joinChannel(state, { ...reader, host_session_id: "other-native" })
  if (!replacement.ok) return
  const result = resolveUncertainDelivery(state, { message_id: id, decision: "retry", confirm: true })
  assert.equal(result.ok, false)
  assert.equal(state.messages[id]?.delivery_status, "uncertain")
  assert.ok(!state.queues.reader?.includes(id))
})

test("restored mail retains its recovery marker after retry and error rotation without inventing attempts", async (t) => {
  const { dir, store, state, id } = conversation(t)
  store.save(state)
  assert.equal(state.messages[id]!.delivery_recovered, undefined)
  const backup = "state.backup.json"
  writeFileSync(join(store.dir, backup), readFileSync(store.file))
  await store.restore(backup)
  const stopped = store.load()
  assert.equal(stopped.coordination_stopped, true)
  assert.equal(stopped.messages[id]!.delivery_recovered, true)
  assert.equal(resolveUncertainDelivery(stopped, { message_id: id, decision: "retry", confirm: true }).ok, false)
  assert.equal(stopped.messages[id]!.delivery_status, "uncertain")
  assert.deepEqual(Object.keys(stopped.queues), [])
  assert.ok((await setCoordination(store, new OrchestratorStore(dir, store), true)).ok)
  const restored = store.load()
  assert.equal(restored.coordination_stopped, false)
  assert.equal(restored.messages[id]!.delivery_recovered, true)
  assert.equal(restored.messages[id]!.delivery_status, "uncertain")
  assert.equal(restored.messages[id]!.attempts, 0)
  // Previous versions may have stored the uncertain outcome without the new marker.
  delete restored.messages[id]!.delivery_recovered
  assert.equal(resolveUncertainDelivery(restored, { message_id: id, decision: "retry", confirm: false }).ok, false)
  assert.equal(restored.messages[id]!.delivery_recovered, undefined)
  assert.ok(resolveUncertainDelivery(restored, { message_id: id, decision: "retry", confirm: true }).ok)
  restored.errors = []
  store.save(restored)
  const current = store.load()
  assert.deepEqual(current.queues.reader, [id])
  const mail = current.messages[id]!
  assert.equal(mail.attempts, 0)
  assert.equal(mail.delivery_status, "pending")
  assert.equal(mail.delivery_error, undefined)
  assert.equal(mail.delivery_recovered, true)
  Object.assign(mail, { delivery_recovered: false })
  assert.throws(() => store.save(current))
  assert.equal(store.load().messages[id]!.delivery_recovered, true)
})

test("a restored member row conflicting with the native pin cannot consume private hook context", async (t) => {
  const { dir, store, state, id } = conversation(t)
  store.save(state)
  mkdirSync(join(store.dir, "pins"))
  writeFileSync(join(store.dir, "pins", "reader.json"), pinPayload(dir, "reader", "claude-code", "other-native"))
  const output = await simulatedHook(t, dir, "UserPromptSubmit")
  assert.doesNotMatch(JSON.stringify(output), /private fixture/)
  assert.deepEqual(store.load().queues.reader, [id])
})

test("a legacy pin for the same member still constrains an older restored row", async (t) => {
  const { dir, store, state, id } = conversation(t)
  store.save(state)
  writeFileSync(join(store.dir, LEGACY_MEMBER_PIN_FILE), pinPayload(dir, "reader", "claude-code", "other-native"))
  const output = await simulatedHook(t, dir, "UserPromptSubmit")
  assert.doesNotMatch(JSON.stringify(output), /private fixture/)
  assert.deepEqual(store.load().queues.reader, [id])
})

test("explicit re-registration persists a known native binding in the existing unbound pin", (t) => {
  const { dir, store, state } = conversation(t)
  store.save(state)
  mkdirSync(join(store.dir, "pins"))
  writeFileSync(join(store.dir, "pins", "reader.json"), pinPayload(dir, "reader", "claude-code"))
  const result = registerProjectMember(dir, { memberId: "reader", host: "claude-code" })
  assert.ok(result.ok)
  assert.equal(result.binding, "bound")
  assert.equal(loadMemberPin(dir, "reader")?.host_session_id, "first-native")
})

test("the first hook after an ownerless staged handoff exposes uncertainty without replay", async (t) => {
  const { dir, store, state, id } = conversation(t)
  const [staged] = drainQueue(state, "reader")
  assert.ok(staged)
  delete staged.delivery_owner_pid
  store.save(state)
  mkdirSync(join(store.dir, "pins"))
  writeFileSync(join(store.dir, "pins", "reader.json"), pinPayload(dir, "reader", "claude-code", "first-native"))
  const output = await simulatedHook(t, dir, "SessionStart")
  assert.doesNotMatch(JSON.stringify(output), /private fixture/)
  assert.equal(store.load().messages[id]?.delivery_status, "uncertain")
})

test("closing a pipe before the write callback rejects the handoff and detaches listeners", async () => {
  const pipe = new Writable({
    write() {
      /* The receiver disappears before acknowledging the frame. */
    },
  })
  const outcome = writeFrame(pipe, "fixture").then(
    () => "accepted",
    () => "rejected",
  )
  pipe.destroy()
  let timeout: NodeJS.Timeout | undefined
  try {
    const deadline = new Promise<string>((resolve) => (timeout = setTimeout(() => resolve("timed out"), 1000)))
    assert.equal(await Promise.race([outcome, deadline]), "rejected")
    assert.equal(pipe.listenerCount("error"), 0)
    assert.equal(pipe.listenerCount("close"), 0)
  } finally {
    clearTimeout(timeout)
  }
})

test("input limits count raw bytes across split UTF-8 sequences and reject invalid encoding", async () => {
  const bytes = Buffer.from(JSON.stringify({ value: "\u{1f40b}" }))
  const split = () => Readable.from(Array.from(bytes, (byte) => Buffer.from([byte])))
  assert.deepEqual(await readBoundedInput(split(), bytes.length), { value: "\u{1f40b}" })
  await assert.rejects(readBoundedInput(split(), bytes.length - 1))
  await assert.rejects(readBoundedInput(Readable.from([Buffer.from([0x22, 0xff, 0x22])])))
})
