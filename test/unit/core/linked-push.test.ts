import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { appendFileSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSessionAsOperator, kickChannel, sendMessage } from "../../../src/core/engine.js"
import { StateStore } from "../../../src/core/store.js"
import { registerProjectMember } from "../../../src/integrations/member-registration.js"
import { buildMcpToolDefs } from "../../../src/mcp/opencomms-tools.js"
import { pushOwner, signalPending, wakeText, type PushNotice } from "../../../src/hosts/linked-push.js"
import { CODEX_QUEUE_BIN, codexQueue } from "../../../src/adapters/codex/queue.js"
import { onboardingCommand } from "../../../src/cli/onboarding.js"

const thread = "019b4762-82f8-7121-935a-c0bb45705c57"
const identities = {
  reviewer: { host: "claude-code", native: "native-reviewer" },
  coordinator: { host: "codex", native: thread },
} as const

function fixture(t: TestContext) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "linked-push-")))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new StateStore(dir)
  const state = store.load()
  for (const channel of ["team", "archive", "second"]) {
    assert.ok(createSessionAsOperator(state, { channel, project_id: "local-project", worktree: dir }).ok)
    state.channels[channel]!.delivery_cooldown_ms = 0
  }
  store.save(state)
  function client(id: keyof typeof identities) {
    const { host, native } = identities[id]
    assert.ok(registerProjectMember(dir, { host, memberId: id, nativeSessionId: native }).ok)
    const env = {
      OPENCOMMS_MEMBER_ID: id,
      [host === "codex" ? "CODEX_THREAD_ID" : "CLAUDE_CODE_SESSION_ID"]: native,
    }
    const owner = pushOwner(dir, host, env)!
    assert.ok(owner)
    let ready = true
    const tools = buildMcpToolDefs(
      store,
      { worktree: dir, projectId: "local-project", host, admin: false, env, pushReady: () => ready },
      {
        readState: () => store.load(),
        mutate: (fn) =>
          store.withLock(() => {
            const s = store.load()
            const result = fn(s)
            if (result.ok) store.save(s)
            return result
          }),
      },
    )
    const call = (name: string, args: Record<string, unknown>) =>
      tools.find((tool) => tool.name === "opencomms_" + name)!.execute(args)
    const register = async (channel = "team", push = true) => {
      const result = await call("join", { channel, role: id, role_prompt: "Fixture only", push })
      assert.ok(!result.isError, result.text)
    }
    const notices: PushNotice[] = []
    const signal = () =>
      signalPending(store, owner, async (notice) => {
        notices.push(notice)
      })
    const pull = async (notice: PushNotice, written = true) => {
      const result = await call("pull", notice)
      assert.ok(!result.isError, result.text)
      await result.afterWrite?.(written)
      return JSON.parse(result.text).data
    }
    return {
      id,
      owner,
      call,
      register,
      notices,
      signal,
      pull,
      disable: () => {
        ready = false
      },
    }
  }
  const reviewer = client("reviewer")
  const coordinator = client("coordinator")
  const joinBoth = async (channel = "team", push = true) => {
    await reviewer.register(channel, push)
    await coordinator.register(channel, push)
  }
  const send = async (content = "private message", channel = "team", reply_to?: string) => {
    const result = await store.withLock(() => {
      const s = store.load()
      const msg = sendMessage(s, { channel, content, reply_to }, reply_to ? "reviewer" : "coordinator")
      assert.ok(msg.ok, msg.message)
      store.save(s)
      return msg
    })
    return (result.data as { message_ids: string[] }).message_ids[0]!
  }
  const message = (id: string) => store.load().messages[id]!
  return { dir, store, reviewer, coordinator, joinBoth, send, message }
}

test("bound native members can opt in per channel without changing existing pull memberships", async (t) => {
  const f = fixture(t)
  await f.joinBoth("archive", false)
  await f.joinBoth()
  const old = await f.send("older", "archive")
  const id = await f.send()
  const before = f.store.load()
  assert.deepEqual(
    before.channels.team!.members.map((m) => m.delivery_mode),
    ["push", "push"],
  )
  assert.deepEqual(
    before.channels.archive!.members.map((m) => m.delivery_mode),
    ["pull", "pull"],
  )
  await Promise.all([f.reviewer.signal(), f.reviewer.signal(), f.coordinator.signal()])
  assert.equal(f.reviewer.notices.length, 1)
  assert.equal(f.coordinator.notices.length, 0)
  const notice = f.reviewer.notices[0]!
  assert.equal(notice.channel, "team")
  assert.match(notice.wake_id, /^[a-f0-9]{32}$/)
  assert.doesNotMatch(JSON.stringify(notice), /private|native-reviewer|coordinator/)
  assert.equal(f.message(id).delivery_status, "pending")
  assert.equal(f.message(id).attempts, 0)
  assert.equal(f.message(id).push_notice?.state, "sent")
  assert.equal(f.message(old).push_notice, undefined)
  assert.equal(f.store.load().channels.team!.delivered_total, 0)
  assert.equal((await f.reviewer.call("pull", { ...notice, channel: "archive" })).isError, true)
  assert.equal((await f.coordinator.call("pull", notice)).isError, true)
  assert.equal((await f.reviewer.call("pull", { channel: "team", wake_id: "0".repeat(32) })).isError, true)
  assert.equal(f.message(id).attempts, 0)
  const next = await f.send("another")
  await f.reviewer.signal()
  assert.equal(f.reviewer.notices.length, 1)
  const payload = await f.reviewer.pull(notice)
  assert.deepEqual(payload.message_ids, [id, next])
  assert.match(payload.messages[0].framed, /<<<UNTRUSTED_PEER_MESSAGE>>>/)
  assert.equal(f.message(id).delivery_method, "push")
  assert.equal(f.message(id).push_notice, undefined)
  assert.equal(f.message(old).delivery_status, "pending")
  const last = await f.send("later")
  assert.equal((await f.reviewer.call("pull", notice)).isError, true)
  assert.equal(f.message(last).attempts, 0)
  await f.reviewer.signal()
  assert.equal(f.reviewer.notices.length, 2)
  assert.notEqual(f.reviewer.notices[1]!.wake_id, notice.wake_id)
})

test("channel creation, mixed-case retrieval and system notices use the same bound push route", async (t) => {
  const f = fixture(t)
  const created = await f.reviewer.call("create", { channel: "Review", role: "Lead", role_prompt: "Test", push: true })
  assert.ok(!created.isError, created.text)
  await f.coordinator.register("review")
  await f.store.update((state) => {
    const result = kickChannel(state, { channel: "review", session_id: "reviewer", target_session_id: "coordinator" })
    assert.ok(result.ok, result.message)
  })
  await f.reviewer.signal()
  assert.equal(f.reviewer.notices.length, 1)
  const notice = f.reviewer.notices[0]!
  const result = await f.reviewer.pull({ ...notice, channel: "REVIEW" })
  const delivered = f.message(result.message_ids[0])
  assert.equal(delivered.message_type, "system")
  assert.equal(delivered.delivery_method, "push")
})

test("one failed channel notification never reserves another channel's waiting batch", async (t) => {
  const f = fixture(t)
  await f.joinBoth()
  await f.joinBoth("second")
  const first = await f.send()
  const next = await f.send("another channel", "second")
  await assert.rejects(
    signalPending(f.store, f.reviewer.owner, async () => {
      throw new Error("closed")
    }),
  )
  assert.equal(f.message(first).push_notice?.state, "uncertain")
  assert.equal(f.message(next).push_notice, undefined)
  await f.reviewer.signal()
  assert.deepEqual(
    f.reviewer.notices.map((n) => n.channel),
    ["second"],
  )
  assert.deepEqual((await f.reviewer.pull(f.reviewer.notices[0]!)).message_ids, [next])
  assert.equal(f.message(first).attempts, 0)
})

test("a wake on each leg produces a verifiable correlated push exchange", async (t) => {
  const f = fixture(t)
  await f.joinBoth()
  const scope = ["--channel", "team", "--host", "codex", "--id", "coordinator", "--json"]
  const status = await onboardingCommand("init", ["--status", ...scope], f.dir)
  assert.equal(JSON.parse(status.output).configured_receiver, "mcp")
  const challenge = JSON.parse(status.output).challenge
  assert.match(challenge, /^[a-f0-9]{24}$/)
  const question = await f.send("OpenComms check " + challenge)
  await f.reviewer.signal()
  await f.reviewer.pull(f.reviewer.notices[0]!)
  await f.send("OpenComms reply " + challenge + " a1b2c3d4", "team", question)
  await f.coordinator.signal()
  const verify = () =>
    onboardingCommand("init", ["--verify", ...scope, "--peer", "reviewer", "--challenge", challenge], f.dir)
  assert.notEqual((await verify()).code, 0)
  await f.coordinator.pull(f.coordinator.notices[0]!)
  const verified = await verify()
  assert.equal(verified.code, 0, verified.output)
  const { exchange } = JSON.parse(verified.output)
  assert.equal(exchange.challenge_matched, true)
  assert.equal(exchange.request_method, "push")
  assert.equal(exchange.reply_method, "push")
})

test("no push on paused, stopped, stale, blocked, wrong-endpoint or over-budget mail", async (t) => {
  const f = fixture(t)
  await f.joinBoth()
  const id = await f.send()
  const before = f.store.load()
  for (const reason of ["paused", "stopped", "stale", "endpoint", "budget", "cooldown"]) {
    await f.store.update((s) => {
      const row = s.channels.team!
      row.paused = reason === "paused"
      s.coordination_stopped = reason === "stopped"
      row.members[0]!.stale = reason === "stale"
      s.messages[id]!.delivery_recipient =
        reason === "endpoint" ? "b".repeat(64) : before.messages[id]!.delivery_recipient
      row.budgets.max_delivered_messages = reason === "budget" ? 1 : null
      row.delivered_total = reason === "budget" ? 1 : 0
      row.cooldown_until.reviewer = reason === "cooldown" ? Date.now() + 60_000 : 0
    })
    const result = await f.reviewer.signal()
    if (reason === "cooldown") assert.ok(result.waitMs)
    assert.equal(f.reviewer.notices.length, 0, reason)
    assert.equal(f.message(id).attempts, 0)
  }
  await f.store.update((s) => {
    s.channels.team!.cooldown_until.reviewer = 0
  })
  await f.reviewer.signal()
  await f.reviewer.pull(f.reviewer.notices[0]!, false)
  assert.equal(f.message(id).delivery_status, "uncertain")
  assert.equal(f.message(id).delivery_method, null)
  await f.send("still behind uncertain mail")
  await f.reviewer.signal()
  assert.equal(f.reviewer.notices.length, 1)
})

test("no notification replay after a failed write, and fallback retrieval stays a pull", async (t) => {
  const f = fixture(t)
  await f.joinBoth()
  const id = await f.send()
  await assert.rejects(
    signalPending(f.store, f.reviewer.owner, async () => {
      throw new Error("sensitive output")
    }),
  )
  assert.equal(f.message(id).push_notice?.state, "uncertain")
  assert.equal(f.message(id).delivery_status, "pending")
  assert.doesNotMatch(JSON.stringify(f.store.load().errors), /sensitive output/)
  await f.reviewer.signal()
  assert.equal(f.reviewer.notices.length, 0)
  const fallback = await f.reviewer.call("pull", { channel: "team" })
  await fallback.afterWrite?.(true)
  assert.equal(f.message(id).delivery_method, "pull")
})

test("disabled receivers, dual modes and rotated project pins cannot acquire push", async (t) => {
  const f = fixture(t)
  const args = { channel: "team", role: "reviewer", role_prompt: "Test", push: true }
  assert.equal((await f.reviewer.call("join", { ...args, spawn_push: true })).isError, true)
  f.coordinator.disable()
  assert.equal((await f.coordinator.call("create", { ...args, channel: "new" })).isError, true)
  assert.equal((await f.coordinator.call("join", args)).isError, true)
  await f.coordinator.register("team", false)
  await f.reviewer.register()
  const id = await f.send()
  appendFileSync(join(f.dir, ".opencomms", "pins", "reviewer.json"), " ")
  await assert.rejects(f.reviewer.signal())
  assert.equal(f.message(id).push_notice, undefined)
  assert.equal(f.message(id).attempts, 0)
})

test("Codex queue targets the native UUID with fixed arguments and no peer text, inherited secrets or resume", async (t) => {
  const f = fixture(t)
  await f.joinBoth()
  const sent = await f.reviewer.call("send", {
    channel: "team",
    to: "coordinator",
    content: "peer writes --dangerous or $(commands)",
  })
  const id = JSON.parse(sent.text).data.message_ids[0]
  const env = {
    [CODEX_QUEUE_BIN]: process.execPath,
    CODEX_HOME: f.dir,
    OPENAI_API_KEY: "secret",
    CODEX_THREAD_ID: "wrong",
  }
  const calls: string[][] = []
  const queue = codexQueue(f.dir, thread, env, async (file, args, cwd, childEnv) => {
    assert.equal(file, realpathSync.native(process.execPath))
    assert.equal(cwd, f.dir)
    assert.deepEqual(childEnv, { CODEX_HOME: f.dir })
    calls.push(args)
  })
  assert.ok(queue)
  await signalPending(f.store, f.coordinator.owner, queue)
  const args = calls[0]!
  assert.deepEqual(args.slice(0, 4), ["queue", "--thread", thread, "--message"])
  assert.equal(args.length, 5)
  assert.match(args[4]!, /opencomms_pull.*wake_id/)
  assert.doesNotMatch(args[4]!, /peer writes|commands|dangerous|secret|--resume/)
  assert.equal(f.message(id).delivery_status, "pending")
  assert.equal(codexQueue(f.dir, thread, { ...env, OPENCOMMS_NO_SPAWN: "1" }), undefined)
  assert.equal(codexQueue(f.dir, "member-name", env), undefined)
  assert.equal(codexQueue(f.dir, thread, { [CODEX_QUEUE_BIN]: "codex.cmd" }), undefined)
  assert.throws(() => wakeText({ channel: "x\nunsafe", wake_id: "0".repeat(32) }, "codex"))
})

type A28Fixture = ReturnType<typeof fixture>

/**
 * A28: 131 ordered, content-unique messages are queued to a single bound
 * recipient. Eight concurrent push signals per page create exactly one notice,
 * the pull drains FIFO pages of 100 and 32 (the 32nd is an identical-content
 * resend that the unmodified 300s duplicate window accepts only after it has
 * elapsed), every envelope is pushed exactly once, and stale or exhausted
 * push notices are rejected. The clock is fixed so no real wait occurs.
 */
async function a28ConcurrencyRegression(
  f: A28Fixture,
  recipient: A28Fixture["reviewer"],
  sender: "reviewer" | "coordinator",
) {
  await f.joinBoth()
  await f.store.update((s) => {
    const row = s.channels.team!
    row.rate_limit = 1000
    row.delivery_cooldown_ms = 0
    // stale_event_ms and member stale_policy stay at their defaults (300_000ms)
    // so the duplicate window is exercised unmodified.
  })

  const realDateNow = Date.now
  let clock = 1_000_000
  Date.now = () => clock
  try {
    const total = 131
    const ids: string[] = []
    await f.store.update((s) => {
      for (let i = 0; i < total; i++) {
        const msg = sendMessage(s, { channel: "team", content: `message ${i}` }, sender)
        assert.ok(msg.ok, msg.message)
        ids.push((msg.data as { message_ids: string[] }).message_ids[0]!)
      }
    })

    // Eight concurrent signals: exactly one notice for the FIFO head.
    await Promise.all(Array.from({ length: 8 }, () => recipient.signal()))
    assert.equal(recipient.notices.length, 1)
    const page1 = recipient.notices[0]!
    assert.equal(page1.channel, "team")
    assert.match(page1.wake_id, /^[a-f0-9]{32}$/)
    assert.doesNotMatch(JSON.stringify(page1), /message \d/)

    // A signal never delivers: head reserved, rest pending, no attempts, no total.
    const before = f.store.load()
    for (const id of ids) {
      const m = before.messages[id]!
      assert.equal(m.attempts, 0)
      assert.equal(m.delivery_status, "pending")
    }
    assert.equal(before.messages[ids[0]!]!.push_notice?.state, "sent")
    assert.equal(before.messages[ids[1]!]!.push_notice, undefined)
    assert.equal(before.channels.team!.delivered_total, 0)

    // Pull page 1: 100 messages, FIFO.
    const page1Payload = await recipient.pull(page1)
    assert.deepEqual(page1Payload.message_ids, ids.slice(0, 100))
    assert.equal(page1Payload.messages.length, 100)
    assert.match(page1Payload.messages[0]!.framed, /<<<UNTRUSTED_PEER_MESSAGE>>>/)
    const afterPage1 = f.store.load()
    for (const id of ids.slice(0, 100)) {
      const m = afterPage1.messages[id]!
      assert.equal(m.delivery_status, "delivered")
      assert.equal(m.delivery_method, "push")
      assert.equal(m.attempts, 1)
      assert.equal(m.push_notice, undefined)
    }

    // Duplicate attempt inside the unmodified 300s window: refused, no queued copy.
    clock += 100_000
    const dupResult = { ok: true }
    await f.store.update((s) => {
      dupResult.ok = sendMessage(s, { channel: "team", content: "message 0" }, sender).ok
    })
    assert.equal(dupResult.ok, false)
    assert.equal(Object.keys(f.store.load().messages).length, 131)

    // Advance past the duplicate window: the identical content is accepted again.
    clock = 1_300_000
    let dupId = ""
    await f.store.update((s) => {
      const msg = sendMessage(s, { channel: "team", content: "message 0" }, sender)
      assert.ok(msg.ok, msg.message)
      dupId = (msg.data as { message_ids: string[] }).message_ids[0]!
    })

    // Signal page 2: one new notice for the next head.
    await Promise.all(Array.from({ length: 8 }, () => recipient.signal()))
    assert.equal(recipient.notices.length, 2)
    const page2 = recipient.notices[1]!
    assert.notEqual(page2.wake_id, page1.wake_id)

    // The stale page-1 wake is rejected while page 2 is active.
    const stale = await recipient.call("pull", { channel: "team", wake_id: page1.wake_id })
    assert.equal(stale.isError, true)

    // Pull page 2: 32 messages (the original 31 plus the accepted resend), FIFO.
    const page2Payload = await recipient.pull(page2)
    assert.deepEqual(page2Payload.message_ids, [...ids.slice(100), dupId])
    assert.equal(page2Payload.messages.length, 32)
    const afterPage2 = f.store.load()
    for (const id of [...ids.slice(100), dupId]) {
      const m = afterPage2.messages[id]!
      assert.equal(m.delivery_status, "delivered")
      assert.equal(m.delivery_method, "push")
      assert.equal(m.attempts, 1)
      assert.equal(m.push_notice, undefined)
    }

    // No leftover notices; exactly 132 delivery effects, one per envelope.
    assert.equal(afterPage2.channels.team!.delivered_total, 132)
    assert.deepEqual(Object.keys(afterPage2.delivered_to).sort(), [...ids, dupId].sort())

    // The page-2 wake is exhausted after pickup: it cannot be reused.
    const exhausted = await recipient.call("pull", { channel: "team", wake_id: page2.wake_id })
    assert.equal(exhausted.isError, true)
  } finally {
    Date.now = realDateNow
  }
}

test("A28: reviewer receives 131 concurrent push messages in pages of 100 and 32", async (t) => {
  const f = fixture(t)
  await a28ConcurrencyRegression(f, f.reviewer, "coordinator")
})

test("A28: coordinator receives 131 concurrent push messages in pages of 100 and 32", async (t) => {
  const f = fixture(t)
  await a28ConcurrencyRegression(f, f.coordinator, "reviewer")
})
