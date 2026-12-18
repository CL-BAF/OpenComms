/** Transport receipts run against real disposable state and local streams.
 * A test controls when the write callback fires. No external provider is started. */
import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, renameSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Writable } from "node:stream"
import { flushHookOutput, hookFromInput } from "../../../src/adapters/claude-code/hooks.js"
import { runGeminiHook } from "../../../src/adapters/gemini-cli/hook-cli.js"
import { runLinked } from "../../../src/cli/linked.js"
import {
  createChannel,
  handoverRecipient,
  joinChannel,
  markDeliveryUncertain,
  removeMember,
  resolveUncertainDelivery,
  sendMessage,
  sendMessageAsOperator,
} from "../../../src/core/engine.js"
import { StateStore, validateState } from "../../../src/core/store.js"
import { backupDocument } from "../../../src/core/document.js"
import type { State } from "../../../src/core/types.js"
import { registerProjectMember } from "../../../src/integrations/member-registration.js"
import { buildMcpToolDefs, type McpIo } from "../../../src/mcp/opencomms-tools.js"
import { McpStdioServer } from "../../../src/mcp/server.js"
import { assignmentDigest, taskViews } from "../../../src/orchestrator/tasks.js"

const routes = ["mcp", "claude", "gemini", "linked"] as const
type Route = (typeof routes)[number]
const channel = "work",
  recipient = "reader",
  native = "synthetic-receipt-01"

function fixture(t: TestContext, route: Route, count = 1, task = false) {
  const dir = mkdtempSync(join(tmpdir(), "oc-host-receipts-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const host = route === "gemini" ? "gemini-cli" : route === "claude" ? "claude-code" : "codex"
  const env: NodeJS.ProcessEnv = {
    OPENCOMMS_MEMBER_ID: recipient,
    OPENCOMMS_NO_SPAWN: "1",
    ...(host === "codex"
      ? { CODEX_THREAD_ID: native }
      : host === "claude-code"
        ? { CLAUDE_CODE_SESSION_ID: native, CLAUDE_PROJECT_DIR: dir }
        : {}),
  }
  // Test-local process, no inherited real host variables or host workspace.
  if (route !== "mcp") {
    const keys = [
      "CODEX_THREAD_ID",
      "CODEX_SESSION_ID",
      "CLAUDECODE",
      "CLAUDE_CODE_SESSION_ID",
      "CLAUDE_PROJECT_DIR",
      "GEMINI_CLI",
      "OPENCOMMS_MEMBER_ID",
      "OPENCOMMS_NO_SPAWN",
    ]
    const before = new Map(keys.map((k) => [k, process.env[k]]))
    for (const key of keys) delete process.env[key]
    Object.assign(process.env, env)
    t.after(() => {
      for (const [key, value] of before)
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
    })
  }
  if (route === "linked") t.mock.method(process, "cwd", () => dir)
  const store = new StateStore(dir)
  const state = store.load()
  const common = { channel, project_id: "project", worktree: dir, role_prompt: "fixture" }
  const add = (s: State) =>
    assert.ok(
      joinChannel(s, {
        ...common,
        role: "Reader",
        session_id: recipient,
        host,
        host_session_id: native,
        surface: "mcp",
        delivery_mode: "pull",
      }).ok,
    )
  assert.ok(createChannel(state, { ...common, role: "Writer", session_id: "writer" }).ok)
  add(state)
  state.channels.work!.delivery_cooldown_ms = 0
  const ids = Array.from({ length: count }, (_, index) => {
    const sent = task
      ? sendMessageAsOperator(state, {
          channel,
          to: recipient,
          type: "review_request",
          content: "private-message-0\n[task tsk_0123456789abcdef01234567]",
        })
      : sendMessage(state, { channel, to: recipient, content: "private-message-" + index }, "writer")
    assert.ok(sent.ok, sent.message)
    return (sent.data as { message_ids: string[] }).message_ids[0]!
  })
  store.save(state)
  assert.ok(
    registerProjectMember(dir, {
      host,
      memberId: recipient,
      ...(route === "gemini" ? {} : { nativeSessionId: native }),
    }).ok,
  )
  const io: McpIo = {
    readState: () => store.load(),
    mutate: (fn) =>
      store.withLock(() => {
        const next = store.load()
        const result = fn(next)
        if (result.ok) store.save(next)
        return result
      }),
  }
  const tools = buildMcpToolDefs(store, { host, projectId: common.project_id, worktree: dir, admin: false, env }, io)
  const pull = () => tools.find((t) => t.name === "opencomms_pull")!.execute({ channel })
  async function* request() {
    yield JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "opencomms_pull", arguments: { channel } },
    }) + "\n"
  }
  const hook = () =>
    route === "gemini"
      ? runGeminiHook({ session_id: native, cwd: dir, hook_event_name: "BeforeAgent" }, dir)
      : hookFromInput({ session_id: native, cwd: dir, hook_event_name: "UserPromptSubmit" }, host, dir)
  async function deliver(stream: Writable) {
    if (route === "linked") return runLinked(["pull", channel, "--host", host], stream)
    if (route === "mcp") await new McpStdioServer({ name: "fixture", version: "1", tools }).serve(request(), stream)
    else await flushHookOutput(await hook(), stream)
    return 0
  }
  async function stage() {
    let settle!: (error?: Error | null) => void
    let ready!: (frame: string) => void
    const start = new Promise<string>((resolve) => {
      ready = resolve
    })
    let writes = 0
    const pending = deliver(
      new Writable({
        write(chunk, _encoding, callback) {
          writes++
          settle = callback
          ready(chunk.toString())
        },
      }),
    )
    const text = await Promise.race([
      start,
      pending.then(() => {
        throw new Error("Transport returned before writing")
      }),
    ])
    assert.match(text, /UNTRUSTED_PEER_MESSAGE/)
    assert.match(text, /private-message-0/)
    assert.doesNotMatch(text, /synthetic-receipt|delivery_recipient|delivery_owner_pid|delivery_started_at/)
    for (const id of ids) assert.equal(store.load().messages[id]!.delivery_status, "in_flight")
    return async (error?: Error) => {
      settle(error)
      try {
        return await pending
      } finally {
        assert.equal(writes, 1)
      }
    }
  }
  const message = (index = 0) => store.load().messages[ids[index]!]!
  return { dir, ids, store, stage, message, add, hook, pull, io }
}

for (const route of routes) {
  test(route + " delayed write cannot settle a later same-process retry", async (t) => {
    const f = fixture(t, route)
    const first = await f.stage()
    const id = f.ids[0]!
    await f.store.update((state) => {
      // The fixture models an operator reconciliation between two writes.
      markDeliveryUncertain(state, recipient, [id], "Controlled interruption.")
      assert.ok(resolveUncertainDelivery(state, { message_id: id, decision: "retry", confirm: true }).ok)
    })
    const second = await f.stage()
    const retried = f.message()
    assert.equal(retried.delivery_owner_pid, process.pid)
    assert.equal(retried.attempts, 2)
    const oldExit = await first()
    const afterOld = f.message()
    const newExit = await second()
    assert.deepEqual(afterOld, retried, "the first callback must not acknowledge attempt 2")
    assert.equal(oldExit, route === "linked" ? 6 : 0)
    assert.equal(newExit, 0)
    assert.equal(f.message().delivery_status, "delivered")
    assert.equal(f.message().attempts, 2)
    assert.deepEqual(f.store.load().delivered_to[id], [recipient])
  })

  for (const interrupted of [false, true]) {
    test(
      route + " settles only owned attempts in a mixed batch on " + (interrupted ? "failure" : "success"),
      async (t) => {
        const f = fixture(t, route, 8)
        const finish = await f.stage()
        // Hold every other field constant to exercise each lease field separately.
        await f.store.update((s) => {
          const msg = (index: number) => s.messages[f.ids[index]!]!
          msg(1).attempts++
          msg(2).delivery_started_at!++
          msg(3).delivery_recipient = "f".repeat(64)
          msg(4).delivery_owner_pid = process.pid + 1
          msg(5).channel_id = "different-channel"
          msg(6).recipient_session_id = "other"
          markDeliveryUncertain(s, recipient, [f.ids[7]!], "Already reconciled.")
        })
        const before = f.store.load()
        if (interrupted && route !== "linked")
          await assert.rejects(finish(new Error("fixture broken pipe")), /fixture broken pipe/)
        else
          assert.equal(
            await finish(interrupted ? new Error("fixture broken pipe") : undefined),
            route === "linked" ? 6 : 0,
          )
        const result = f.store.load()
        const valid = result.messages[f.ids[0]!]!
        assert.equal(valid.delivery_status, interrupted ? "uncertain" : "delivered")
        assert.equal(valid.delivery_owner_pid, undefined)
        assert.equal(valid.delivery_method, interrupted ? null : "pull")
        if (interrupted) assert.match(valid.delivery_error!, /output interrupted/)
        assert.deepEqual(result.delivered_to, interrupted ? {} : { [f.ids[0]!]: [recipient] })
        for (const id of f.ids.slice(1)) assert.deepEqual(result.messages[id], before.messages[id])
        assert.deepEqual(result.queues, before.queues)
      },
    )
  }

  test(route + " a removed membership cannot transfer a pending receipt to its replacement", async (t) => {
    const f = fixture(t, route)
    const finish = await f.stage()
    const former = f.message().delivery_recipient
    await f.store.update((state) => {
      removeMember(state, state.channels.work!, recipient)
      f.add(state)
      assert.notEqual(handoverRecipient(state.channels.work!.members[1]!), former)
    })
    assert.equal(f.message().delivery_recipient, undefined)
    const exit = await finish()
    assert.equal(exit, route === "linked" ? 6 : 0)
    assert.equal(f.message().delivery_status, "uncertain")
    assert.equal(f.message().delivery_owner_pid, undefined)
    assert.deepEqual(f.store.load().delivered_to, {})
    assert.equal(
      resolveUncertainDelivery(f.store.load(), { message_id: f.ids[0]!, decision: "retry", confirm: true }).ok,
      false,
    )
  })
}

test("MCP completion is single-use even if the first save was not confirmed", async (t) => {
  const f = fixture(t, "mcp")
  const payload = await f.pull()
  assert.ok(payload.afterWrite)
  let writes = 0
  f.io.mutate = async () => {
    writes++
    return { ok: false, message: "Fixture storage busy" }
  }
  await assert.rejects(payload.afterWrite(true), /could not be persisted/)
  await payload.afterWrite(false)
  assert.equal(writes, 1)
  assert.equal(f.message().delivery_status, "in_flight")
  assert.equal(f.message().attempts, 1)
})

for (const route of ["claude", "gemini"] as const) {
  test(route + " consumes each hook output once even on a broken first write", async (t) => {
    const f = fixture(t, route)
    const response = await f.hook()
    let writes = 0
    const stream = (broken = false) =>
      new Writable({
        write(_, __, done) {
          writes++
          done(broken ? new Error("interruption") : undefined)
        },
      })
    const first = flushHookOutput(response, stream(true))
    await flushHookOutput(response, stream())
    await assert.rejects(first, /interruption/)
    await flushHookOutput(response, stream())
    assert.equal(writes, 1)
    assert.equal(f.message().delivery_status, "uncertain")
  })

  test(route + " refuses settlement against corrupted storage and never replays output", async (t) => {
    const f = fixture(t, route)
    const finish = await f.stage()
    writeFileSync(f.store.file, "{interrupted")
    await assert.rejects(finish())
    assert.equal(readFileSync(f.store.file, "utf8"), "{interrupted")
  })
}

for (const route of routes) {
  test(route + " validates the original endpoint digest against the roster", async (t) => {
    const f = fixture(t, route)
    const finish = await f.stage()
    const former = f.message().delivery_recipient
    await f.store.update((s) => {
      s.channels.work!.members.find((m) => m.session_id === recipient)!.joined_at++
    })
    assert.equal(f.message().delivery_recipient, former)
    assert.equal(await finish(), route === "linked" ? 6 : 0)
    assert.equal(f.message().delivery_status, "uncertain")
    assert.match(f.message().delivery_error!, /original membership/)
    assert.deepEqual(f.store.load().delivered_to, {})
  })
  test(route + " a pause after a handover started still records the exact write", async (t) => {
    const f = fixture(t, route)
    const finish = await f.stage()
    await f.store.update((s) => {
      s.coordination_stopped = true
      s.channels.work!.paused = true
    })
    assert.equal(await finish(), 0)
    const result = f.store.load()
    assert.equal(result.coordination_stopped, true)
    assert.equal(result.channels.work!.paused, true)
    assert.equal(f.message().delivery_status, "delivered")
    assert.equal(f.message().delivery_method, "pull")
  })
  test(route + " an obsolete callback cannot recreate state removed during handover", async (t) => {
    const f = fixture(t, route)
    const finish = await f.stage()
    renameSync(f.store.file, join(f.dir, "previous.json"))
    assert.equal(await finish(), route === "linked" ? 6 : 0)
    assert.equal(existsSync(f.store.file), false)
  })
}
test("linked verifies the same scoped pin again before any receipt mutation", async (t) => {
  const f = fixture(t, "linked")
  const finish = await f.stage()
  const pinned = join(f.dir, ".opencomms", "pins", recipient + ".json")
  const before = readFileSync(f.store.file)
  writeFileSync(pinned, readFileSync(pinned, "utf8") + " ")
  assert.equal(await finish(), 6)
  assert.deepEqual(readFileSync(f.store.file), before)
  assert.equal(f.message().delivery_status, "in_flight")
})

test("overlapping MCP receipts cannot overwrite a failed handover or write twice", async (t) => {
  const f = fixture(t, "mcp")
  const payload = await f.pull()
  assert.ok(payload.afterWrite)
  const mutate = t.mock.method(f.io, "mutate")
  await Promise.all([payload.afterWrite(false), payload.afterWrite(true)])
  assert.equal(mutate.mock.callCount(), 1)
  assert.equal(f.message().delivery_status, "uncertain")
  assert.equal(f.message().attempts, 1)
  assert.deepEqual(f.store.load().delivered_to, {})
})

for (const route of routes) {
  for (const change of ["worktree", "transport"]) {
    test(route + " cannot acknowledge a changed " + change + " under an unchanged membership ID", async (t) => {
      const f = fixture(t, route)
      const former = f.message().delivery_recipient
      const finish = await f.stage()
      await f.store.update((s) => {
        const channel = s.channels.work!
        if (change === "worktree") channel.worktree = join(f.dir, "other")
        else channel.members[1]!.delivery_mode = "unsupported"
        assert.equal(handoverRecipient(channel.members[1]!), former)
      })
      assert.equal(await finish(), route === "linked" ? 6 : 0)
      assert.equal(f.message().delivery_status, "uncertain")
      assert.deepEqual(f.store.load().delivered_to, {})
      assert.equal(
        resolveUncertainDelivery(f.store.load(), { message_id: f.ids[0]!, decision: "retry", confirm: true }).ok,
        false,
      )
    })
  }
}

test("a changed transport cannot erase task evidence or authorize replay under the previous digest", async (t) => {
  const f = fixture(t, "mcp", 1, true)
  const agents = [{ id: "worker", member_id: recipient, host_session_id: native }]
  const stored = taskViews([], f.store.load().messages, agents)
  assert.equal(stored[0]?.delivery_state, "queued")
  const proof = assignmentDigest(f.message())
  const finish = await f.stage()
  await f.store.update((state) => {
    state.channels.work!.members[1]!.delivery_mode = "unsupported"
  })
  await finish()
  const message = f.message()
  assert.equal(message.delivery_status, "uncertain")
  assert.equal(message.delivery_retired, true)
  assert.equal(assignmentDigest(message), proof)
  assert.equal(message.delivery_recipient, stored[0]!.recipient_endpoint)
  assert.equal(taskViews(stored, f.store.load().messages, agents)[0]!.delivery_state, "uncertain")
  const snapshot = f.store.load()
  assert.equal(
    resolveUncertainDelivery(snapshot, { message_id: message.message_id, decision: "retry", confirm: true }).ok,
    false,
  )
  assert.equal(
    sendMessageAsOperator(snapshot, { channel, to: recipient, reply_to: message.message_id, content: "New delivery" })
      .ok,
    false,
  )
})

for (const phase of ["pending", "in_flight", "retired"] as const) {
  test("recovery cannot restore permission to retry a retired route from a " + phase + " backup", async (t) => {
    const f = fixture(t, "mcp", 1, true)
    const id = f.ids[0]!
    const backup = () => backupDocument(f.store.file, validateState).file
    let selected = phase === "pending" ? backup() : undefined
    const finish = await f.stage()
    if (phase === "in_flight") selected = backup()
    const original = assignmentDigest(f.message())
    await f.store.update((s) => {
      s.channels.work!.members[1]!.delivery_mode = "unsupported"
    })
    await finish()
    assert.equal(f.message().delivery_retired, true)
    if (phase === "retired") selected = backup()
    const priorError = f.message().delivery_error
    // A successful operator decision in the current state must never be
    // imported as a delivery or a completion in the selected backup.
    await f.store.update((s) => {
      assert.ok(resolveUncertainDelivery(s, { message_id: id, confirm: true, decision: "accepted" }).ok)
    })
    assert.equal(f.message().delivery_status, "delivered")
    assert.equal(f.message().delivery_retired, true)
    await f.store.restore(selected!)
    const state = f.store.load()
    const restored = state.messages[id]!
    assert.equal(state.coordination_stopped, true)
    assert.equal(restored.delivery_status, "uncertain")
    assert.equal(restored.delivery_retired, true)
    assert.equal(restored.attempts, phase === "pending" ? 0 : 1)
    assert.equal(restored.delivery_owner_pid, undefined)
    assert.equal(restored.delivered_at, null)
    assert.equal(restored.delivery_method, null)
    assert.deepEqual(state.delivered_to, {})
    assert.equal(assignmentDigest(restored), original)
    if (phase === "retired") assert.equal(restored.delivery_error, priorError)
    else assert.equal(state.channels.work!.members[1]!.delivery_mode, "pull")
    assert.equal(resolveUncertainDelivery(state, { message_id: id, confirm: true, decision: "retry" }).ok, false)
    assert.ok(resolveUncertainDelivery(state, { message_id: id, confirm: true, decision: "reject" }).ok)
    f.store.save(state)
    assert.equal(f.message().delivery_retired, true)
    assert.equal(f.message().delivery_status, "rejected")
  })
}

test("retirement markers are boolean and incompatible with queued or active delivery", (t) => {
  const f = fixture(t, "mcp")
  for (const value of [false, null, 1, "yes", true]) {
    const state = f.store.load()
    const msg = state.messages[f.ids[0]!]!
    Object.assign(msg, { delivery_retired: value })
    assert.equal(validateState(state).ok, false)
    msg.delivery_status = "in_flight"
    state.queues = {}
    msg.attempts = 1
    assert.equal(validateState(state).ok, false)
    msg.delivery_status = "uncertain"
    assert.equal(validateState(state).ok, value === true)
    msg.attempts = 0
    assert.equal(validateState(state).ok, false)
    msg.delivery_recovered = true
    assert.equal(validateState(state).ok, value === true)
  }
})

test("restoring a backup does not import a veto for different messages, channels or identities", async (t) => {
  const f = fixture(t, "mcp", 9)
  const previous = backupDocument(f.store.file, validateState).file
  const finish = await f.stage()
  await f.store.update((s) => {
    s.channels.work!.members[1]!.delivery_mode = "unsupported"
  })
  await finish()
  await f.store.update((s) => {
    const msg = (i: number) => s.messages[f.ids[i]!]!
    msg(1).channel_id = "another-channel"
    msg(2).sender_session_id = "another-sender"
    msg(3).recipient_session_id = "another-recipient"
    msg(4).sender_endpoint = "b".repeat(64)
    msg(5).content = "Different assignment"
    msg(6).correlation_id = "different-correlation"
    const other = msg(7)
    delete s.messages[other.message_id]
    other.message_id = "another-message"
    s.messages[other.message_id] = other
    msg(8).delivery_recipient = "d".repeat(64)
  })
  await f.store.restore(previous)
  const restored = f.store.load()
  assert.deepEqual(
    f.ids.map((id) => restored.messages[id]?.delivery_retired ?? false),
    [true, false, false, false, false, false, false, false, false],
  )
  assert.deepEqual(restored.queues, {})
  assert.deepEqual(restored.delivered_to, {})
})

for (const reason of ["invalid", "foreign"]) {
  test("the retry check cannot adopt " + reason + " state or create extra recovery copies", async (t) => {
    const f = fixture(t, "mcp")
    const previous = backupDocument(f.store.file, validateState).file
    const finish = await f.stage()
    await f.store.update((s) => {
      s.channels.work!.members[1]!.delivery_mode = "unsupported"
    })
    await finish()
    const raw =
      reason === "invalid" ? "{interrupted" : JSON.stringify({ ...f.store.load(), project_binding: "c".repeat(64) })
    writeFileSync(f.store.file, raw)
    await f.store.restore(previous)
    const restored = f.message()
    assert.equal(restored.delivery_retired, undefined)
    assert.equal(restored.delivery_status, "uncertain")
    const files = readdirSync(f.store.dir)
    assert.deepEqual(
      files.filter((x) => /^state\.(unreadable|rejected)\./.test(x)),
      [],
    )
    const previousCopies = files.filter((x) => /^state\.pre-restore\./.test(x))
    assert.equal(previousCopies.length, 1)
    assert.equal(readFileSync(join(f.store.dir, previousCopies[0]!), "utf8"), raw)
  })
}
