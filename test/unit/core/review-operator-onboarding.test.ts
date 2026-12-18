/** Independent onboarding and recovery review. Synthetic local endpoint records, no provider processes. */
import assert from "node:assert/strict"
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { onboardingCommand } from "../../../src/cli/onboarding.js"
import { commitDelivery, drainQueue, joinChannel, markStale, sendMessage } from "../../../src/core/engine.js"
import { StateStore } from "../../../src/core/store.js"
import { registerProjectMember } from "../../../src/integrations/member-registration.js"
import { loadMemberPin } from "../../../src/mcp/identity.js"

async function fixture(t: TestContext) {
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), "oc-init-review-")))
  const previous = process.env.OPENCOMMS_CONFIG_DIR
  process.env.OPENCOMMS_CONFIG_DIR = join(project, "prefs")
  t.after(() => {
    if (previous === undefined) delete process.env.OPENCOMMS_CONFIG_DIR
    else process.env.OPENCOMMS_CONFIG_DIR = previous
    rmSync(project, { recursive: true, force: true, maxRetries: 4 })
  })
  const call = async (kind: "init" | "backup" | "restore", ...args: string[]) => {
    const response = await onboardingCommand(kind, [...args, "--json"], project)
    assert.doesNotMatch(response.output, /fixture-native|private-check/)
    return { code: response.code, value: JSON.parse(response.output) }
  }
  const store = new StateStore(project)
  const create = await call("init", "--channel", "proof", "--create-channel")
  assert.equal(create.code, 0)
  const challenge = create.value.challenge as string
  assert.match(challenge, /^[a-f0-9]{24}$/)
  for (const [memberId, host] of [
    ["writer", "codex"],
    ["reader", "claude-code"],
  ] as const) {
    const nativeSessionId = "fixture-native-" + memberId
    const registered = await call("init", "--host", host, "--id", memberId, "--session", nativeSessionId)
    assert.equal(registered.code, 0)
    assert.equal(registered.value.pin, "bound")
    const state = store.load()
    const joined = joinChannel(state, {
      channel: "proof",
      project_id: "cli-local-project",
      worktree: project,
      session_id: memberId,
      role: memberId,
      role_prompt: "Read synthetic notes.",
      host,
      surface: "mcp",
      delivery_mode: "pull",
      host_session_id: nativeSessionId,
    })
    assert.ok(joined.ok, joined.message)
    store.save(state)
  }
  function rebind(memberId: "writer" | "reader") {
    const state = store.load()
    markStale(state, memberId)
    store.save(state)
    return registerProjectMember(project, {
      memberId,
      host: memberId === "writer" ? "codex" : "claude-code",
      nativeSessionId: "fixture-native-replacement-" + memberId,
      previousSessionId: "fixture-native-" + memberId,
      confirm: true,
    })
  }
  function request() {
    const state = store.load()
    const result = sendMessage(
      state,
      { channel: "proof", to: "reader", content: "OpenComms check " + challenge },
      "writer",
    )
    assert.ok(result.ok, result.message)
    store.save(state)
  }
  function receive(member: "writer" | "reader") {
    const state = store.load()
    const messages = drainQueue(state, member)
    if (messages.length) {
      commitDelivery(
        state,
        member,
        messages.map((m) => m.message_id),
        "pull",
      )
      store.save(state)
    }
    return messages[0]?.message_id
  }
  function reply(requestId: string) {
    const state = store.load()
    const result = sendMessage(
      state,
      {
        channel: "proof",
        to: "writer",
        content: "OpenComms reply " + challenge + " abcdef0123456",
        reply_to: requestId,
      },
      "reader",
    )
    assert.ok(result.ok, result.message)
    store.save(state)
  }
  const select = ["--channel", "proof", "--id", "writer", "--host", "codex"]
  const verify = () => call("init", ...select, "--peer", "reader", "--challenge", challenge, "--verify")
  const status = () => call("init", ...select, "--status")
  return { project, store, call, rebind, request, receive, reply, verify, status }
}

test("one stable pair verifies, with separate pins and no mutation during inspection", async (t) => {
  const { store, request, receive, reply, verify, status } = await fixture(t)
  request()
  const requestId = receive("reader")
  assert.ok(requestId)
  reply(requestId)
  const replyId = receive("writer")
  assert.ok(replyId)
  const before = readFileSync(store.file)
  const observed = await verify()
  assert.equal(observed.code, 0)
  assert.equal(observed.value.exchange.request_id, requestId)
  assert.equal(observed.value.exchange.reply_id, replyId)
  assert.equal(observed.value.exchange.native_ids_recorded, true)
  const info = await status()
  assert.equal(info.value.membership, "joined")
  assert.equal(info.value.pin, "bound")
  assert.deepEqual(readFileSync(store.file), before)
})

test("a request from the old sender and reply to a replacement never verify as one endpoint pair", async (t) => {
  const { request, receive, reply, verify, rebind, store } = await fixture(t)
  request()
  const requestId = receive("reader")
  assert.ok(requestId)
  const replacement = rebind("writer")
  assert.ok(replacement.ok)
  reply(requestId)
  assert.ok(receive("writer"))
  const before = readFileSync(store.file)
  const observed = await verify()
  assert.deepEqual(readFileSync(store.file), before)
  assert.equal(observed.code, 1, "the native identity changed between sending and receiving")
  assert.equal(observed.value.exchange, null)
})

test("changing the native recipient cannot silently transfer a pending message for the previous one", async (t) => {
  const { project, request, receive, rebind, store } = await fixture(t)
  request()
  const pending = store.load().queues.reader![0]!
  assert.equal(store.load().messages[pending]?.attempts, 0)
  const replacement = rebind("reader")
  if (!replacement.ok) {
    assert.equal(loadMemberPin(project, "reader")?.host_session_id, "fixture-native-reader")
    assert.equal(store.load().messages[pending]?.delivery_status, "pending")
    return
  }
  assert.equal(
    receive("reader"),
    undefined,
    "the old queue is not evidence of consent to deliver to a new host session",
  )
})

test("state-only recovery reports a stale pin mismatch without adopting it or starting providers", async (t) => {
  const { project, store, call, status, rebind, request, reply, receive, verify } = await fixture(t)
  request()
  const requestId = receive("reader")
  assert.ok(requestId)
  reply(requestId)
  assert.ok(receive("writer"))
  assert.equal((await verify()).code, 0)
  const snapshot = await call("backup", "--store", "state")
  assert.equal(snapshot.code, 0)
  assert.ok(rebind("writer").ok)
  const latest = readFileSync(store.file)
  const pin = join(store.dir, "pins", "writer.json")
  const pinned = readFileSync(pin)
  const recovered = await call("restore", "--store", "state", "--file", snapshot.value.backups[0].file, "--confirm")
  assert.equal(recovered.code, 0)
  assert.equal(store.load().coordination_stopped, true)
  const retained = readdirSync(store.dir).find((name) => name.startsWith("state.pre-restore."))
  assert.ok(retained)
  assert.deepEqual(readFileSync(join(store.dir, retained)), latest)
  const before = readFileSync(store.file)
  const info = await status()
  assert.equal(info.code, 1)
  assert.equal(info.value.ok, false)
  assert.equal(info.value.coordination_stopped, true)
  assert.equal(info.value.membership, "conflict")
  assert.equal(info.value.pin, "conflict")
  assert.equal(info.value.exchange, null)
  assert.equal(info.value.challenge, undefined)
  assert.match(info.value.guidance.join(" "), /doctor/)
  assert.equal((await verify()).code, 1)
  const ordinary = await call("init", "--channel", "proof", "--host", "codex", "--id", "writer")
  assert.notEqual(ordinary.code, 0, "ordinary registration cannot override a conflicting restored native ID")
  assert.equal(loadMemberPin(project, "writer")?.host_session_id, "fixture-native-replacement-writer")
  assert.deepEqual(readFileSync(store.file), before)
  assert.deepEqual(readFileSync(pin), pinned)
  const rollback = await call("restore", "--store", "state", "--file", retained, "--confirm")
  assert.equal(rollback.code, 0)
  const reconciled = await status()
  assert.equal(reconciled.code, 0)
  assert.equal(reconciled.value.membership, "joined")
  assert.equal(reconciled.value.pin, "bound")
  assert.equal(reconciled.value.coordination_stopped, true)
  assert.equal(reconciled.value.exchange, null, "old native identity's exchange remains historical after rollback")
  assert.equal((await verify()).code, 1)
  assert.deepEqual(readFileSync(pin), pinned)
})
