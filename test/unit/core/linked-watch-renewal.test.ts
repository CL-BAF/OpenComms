import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Writable } from "node:stream"
import { createSessionAsOperator, handoverRecipient, sendMessage } from "../../../src/core/engine.js"
import { StateStore } from "../../../src/core/store.js"
import type { State } from "../../../src/core/types.js"
import { registerProjectMember } from "../../../src/integrations/member-registration.js"
import { buildMcpToolDefs } from "../../../src/mcp/opencomms-tools.js"
import { pushOwner, signalPending, type PushNotice, type WatchScope } from "../../../src/hosts/linked-push.js"
import { CODEX_QUEUE_BIN } from "../../../src/adapters/codex/queue.js"
import { changeDelivery } from "../../../src/cli/linked-watch.js"

const thread = "019b4762-82f8-7121-935a-c0bb45705c57"
const identities = {
  reviewer: { host: "claude-code", native: "native-reviewer" },
  coordinator: { host: "codex", native: thread },
} as const

/** Recorder script executed by the Codex queue client (cwd is the project dir). */
const QUEUE_SCRIPT =
  'require("node:fs").appendFileSync(require("node:path").join(process.cwd(), "queue-calls.jsonl"), JSON.stringify(process.argv.slice(1)) + "\\n")'

function frameSink() {
  const frames: string[] = []
  const sink = new Writable({
    write(text: string, _enc: BufferEncoding, cb: (err?: Error | null) => void) {
      frames.push(text)
      cb()
    },
  })
  const wait = async (count: number, timeoutMs = 5000): Promise<string[]> => {
    const start = Date.now()
    while (frames.length < count) {
      if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${count} frames, got ${frames.length}`)
      await new Promise((r) => setTimeout(r, 10))
    }
    return frames.slice(0, count)
  }
  return { stream: sink, frames, wait }
}

async function waitFor(fn: () => boolean, timeoutMs = 5000, stepMs = 10): Promise<void> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (fn()) return
    await new Promise((r) => setTimeout(r, stepMs))
  }
  throw new Error("waitFor timed out")
}

async function stopWatch(promise: Promise<number>): Promise<void> {
  await new Promise((r) => setTimeout(r, 0))
  process.emit("SIGTERM")
  await promise
}

function fixture(t: TestContext) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "linked-watch-renewal-")))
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
    const signal = (scope?: WatchScope) =>
      signalPending(
        store,
        owner,
        async (notice) => {
          notices.push(notice)
        },
        scope,
      )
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
  const send = async (
    content = "private message",
    channel = "team",
    reply_to?: string,
    sender: "reviewer" | "coordinator" = "coordinator",
  ) => {
    const result = await store.withLock(() => {
      const s = store.load()
      const msg = sendMessage(s, { channel, content, reply_to }, sender)
      assert.ok(msg.ok, msg.message)
      store.save(s)
      return msg
    })
    return (result.data as { message_ids: string[] }).message_ids[0]!
  }
  const message = (id: string) => store.load().messages[id]!
  const member = (id: string) => store.load().channels.team!.members.find((m) => m.session_id === id)!
  const scopeFor = (id: string): WatchScope => {
    const m = member(id)
    assert.ok(m.push_receiver, `member ${id} has no foreground receiver`)
    return { channel: "team", endpoint: handoverRecipient(m), receiver: m.push_receiver }
  }
  return { dir, store, reviewer, coordinator, joinBoth, send, message, member, scopeFor }
}

test("renewed Claude watch retires the obsolete wake and sends one fresh notification", async (t) => {
  const f = fixture(t)
  await f.joinBoth()
  const m1 = await f.send("first")
  const sink = frameSink()

  // First foreground watch: sends a notice for the pending head.
  const w1 = changeDelivery(f.store, "watch", f.reviewer.owner, "team", () => f.store.load(), sink.stream)
  await waitFor(() => f.message(m1).push_notice?.state === "sent")
  const n1 = f.message(m1).push_notice!
  assert.equal(f.message(m1).attempts, 0)
  assert.equal(f.message(m1).delivery_status, "pending")
  await stopWatch(w1)

  const m2 = await f.send("second")

  // Renewal: the previous receiver is replaced, the obsolete notice is retired,
  // and the new watch sends exactly one fresh wake.
  const w2 = changeDelivery(f.store, "watch", f.reviewer.owner, "team", () => f.store.load(), sink.stream)
  await waitFor(() => {
    const n = f.message(m1).push_notice
    return !!n && n.state === "sent" && n.id !== n1.id
  })
  const n2 = f.message(m1).push_notice!
  const frames = await sink.wait(2)
  assert.equal(frames.length, 2, "only the two watches should have emitted a frame")
  assert.equal(JSON.parse(frames[1]!).wake_id, n2.id)

  // Eight concurrent scans must not create a duplicate notice.
  const scope = f.scopeFor("reviewer")
  await Promise.all(Array.from({ length: 8 }, () => f.reviewer.signal(scope)))
  assert.equal(sink.frames.length, 2, "concurrent scans must not emit new frames")
  assert.equal(f.message(m1).push_notice?.id, n2.id, "the head keeps a single notice")
  assert.equal(f.reviewer.notices.length, 0, "concurrent scans captured no new notices beyond the head's single wake")

  await stopWatch(w2)

  // The obsolete wake is rejected; the fresh wake drains the FIFO batch.
  assert.equal((await f.reviewer.call("pull", { channel: "team", wake_id: n1.id })).isError, true)
  const payload = await f.reviewer.pull({ channel: "team", wake_id: n2.id })
  assert.deepEqual(payload.message_ids, [m1, m2])
  assert.equal(f.message(m1).push_notice, undefined)
  assert.equal((await f.reviewer.call("pull", { channel: "team", wake_id: n2.id })).isError, true)
  assert.equal((await f.reviewer.call("pull", { channel: "team", wake_id: n1.id })).isError, true)
})

test("renewed Codex watch retires the obsolete wake and sends one fresh notification", async (t) => {
  const f = fixture(t)
  const oldQueueBin = process.env[CODEX_QUEUE_BIN]
  const oldNoSpawn = process.env.OPENCOMMS_NO_SPAWN
  process.env[CODEX_QUEUE_BIN] = process.execPath
  delete process.env.OPENCOMMS_NO_SPAWN
  writeFileSync(join(f.dir, "queue"), QUEUE_SCRIPT)
  t.after(() => {
    if (oldQueueBin === undefined) delete process.env[CODEX_QUEUE_BIN]
    else process.env[CODEX_QUEUE_BIN] = oldQueueBin
    if (oldNoSpawn === undefined) delete process.env.OPENCOMMS_NO_SPAWN
    else process.env.OPENCOMMS_NO_SPAWN = oldNoSpawn
  })

  await f.joinBoth()
  const m1 = await f.send("first", "team", undefined, "reviewer")
  const m2 = await f.send("second", "team", undefined, "reviewer")

  // First foreground watch: the queue client receives a notice for the head.
  const w1 = changeDelivery(f.store, "watch", f.coordinator.owner, "team", () => f.store.load(), frameSink().stream)
  await waitFor(() => f.message(m1).push_notice?.state === "sent")
  const n1 = f.message(m1).push_notice!
  assert.equal(f.message(m1).attempts, 0)
  await stopWatch(w1)

  // Renewal: the obsolete notice is retired and one fresh wake is queued.
  const w2 = changeDelivery(f.store, "watch", f.coordinator.owner, "team", () => f.store.load(), frameSink().stream)
  await waitFor(() => {
    const n = f.message(m1).push_notice
    return !!n && n.state === "sent" && n.id !== n1.id
  })
  const n2 = f.message(m1).push_notice!
  await stopWatch(w2)

  // The queue client was invoked once per wake (n1 then n2).
  const calls = readFileSync(join(f.dir, "queue-calls.jsonl"), "utf8").trim().split("\n").filter(Boolean)
  assert.equal(calls.length, 2, "each wake should be handed to the queue exactly once")

  // The obsolete wake is rejected; the fresh wake drains the FIFO batch.
  assert.equal((await f.coordinator.call("pull", { channel: "team", wake_id: n1.id })).isError, true)
  const payload = await f.coordinator.pull({ channel: "team", wake_id: n2.id })
  assert.deepEqual(payload.message_ids, [m1, m2])
  assert.equal((await f.coordinator.call("pull", { channel: "team", wake_id: n2.id })).isError, true)
  assert.equal((await f.coordinator.call("pull", { channel: "team", wake_id: n1.id })).isError, true)
})

test("the obsolete wake is rejected before and after the fresh signal", async (t) => {
  const f = fixture(t)
  await f.joinBoth()
  const m1 = await f.send("first")
  const sink = frameSink()

  // First watch: notice n1.
  const w1 = changeDelivery(f.store, "watch", f.reviewer.owner, "team", () => f.store.load(), sink.stream)
  await waitFor(() => f.message(m1).push_notice?.state === "sent")
  const n1 = f.message(m1).push_notice!
  await stopWatch(w1)

  const m2 = await f.send("second")

  // Active route with a bounded cooldown: the renewal retires the obsolete
  // notice, but the running watch cannot send a fresh wake while the cooldown
  // is active. The channel stays usable and the wake resumes after the
  // cooldown clears.
  await f.store.update((s) => {
    s.channels.team!.cooldown_until["reviewer"] = Date.now() + 300
  })
  const w2 = changeDelivery(f.store, "watch", f.reviewer.owner, "team", () => f.store.load(), sink.stream)
  await waitFor(() => f.message(m1).push_notice === undefined, 5000, 10)

  // Before any fresh signal: the obsolete wake is already rejected.
  assert.equal((await f.reviewer.call("pull", { channel: "team", wake_id: n1.id })).isError, true)

  // The bounded cooldown expires; the running watch rescans and sends exactly
  // one fresh wake.
  await waitFor(() => {
    const n = f.message(m1).push_notice
    return !!n && n.state === "sent" && n.id !== n1.id
  })
  const n2 = f.message(m1).push_notice!
  assert.equal(sink.frames.length, 2, "one frame per watch, no duplicate wakes")
  assert.equal(JSON.parse(sink.frames[1]!).wake_id, n2.id, "the fresh wake is the second frame")

  // After the fresh signal: the obsolete wake is still rejected.
  assert.equal((await f.reviewer.call("pull", { channel: "team", wake_id: n1.id })).isError, true)
  const payload = await f.reviewer.pull({ channel: "team", wake_id: n2.id })
  assert.deepEqual(payload.message_ids, [m1, m2])

  await stopWatch(w2)
})

test("renewal only retires a sent, unattempted, undelivered wake on an active channel", async (t) => {
  const f = fixture(t)
  await f.joinBoth()
  const m1 = await f.send("first")
  const sink = frameSink()
  const baseline = "a".repeat(32)
  const noticeId = "b".repeat(32)

  const cases: Array<{ reason: string; mutate: (s: State) => void }> = [
    {
      reason: "uncertain notice is not retired",
      mutate: (s) => {
        s.messages[m1]!.push_notice = { id: noticeId, at: Date.now(), state: "uncertain" }
      },
    },
    {
      reason: "attempted message is not retired",
      mutate: (s) => {
        s.messages[m1]!.attempts = 1
      },
    },
    {
      reason: "recovered delivery is not retired",
      mutate: (s) => {
        s.messages[m1]!.delivery_recovered = true
      },
    },
    {
      reason: "delivered message is not retired",
      mutate: (s) => {
        s.messages[m1]!.delivered_at = Date.now()
      },
    },
    {
      reason: "recorded delivery method is not retired",
      mutate: (s) => {
        s.messages[m1]!.delivery_method = "push"
      },
    },
    {
      reason: "leased delivery is not retired",
      mutate: (s) => {
        s.messages[m1]!.delivery_owner_pid = 1234
      },
    },
    {
      reason: "non-active channel is not retired",
      mutate: (s) => {
        s.channels.team!.lifecycle = "saved"
      },
    },
    {
      reason: "recorded delivery start (0) is not retired",
      mutate: (s) => {
        s.messages[m1]!.delivery_started_at = 0
      },
    },
    {
      reason: "recorded delivery start is not retired",
      mutate: (s) => {
        s.messages[m1]!.delivery_started_at = 123
      },
    },
    {
      reason: "recorded delivery error is not retired",
      mutate: (s) => {
        s.messages[m1]!.delivery_error = "nope"
      },
    },
    {
      reason: "nonempty delivered_to entry is not retired",
      mutate: (s) => {
        s.delivered_to[m1] = ["reviewer"]
      },
    },
    {
      reason: "stale member is not retired",
      mutate: (s) => {
        const member = s.channels.team!.members.find((m) => m.session_id === "reviewer")!
        member.stale = true
      },
    },
    {
      reason: "sending notice is not retired",
      mutate: (s) => {
        s.messages[m1]!.push_notice = { id: noticeId, at: Date.now(), state: "sending" }
      },
    },
    {
      reason: "paused channel is not retired",
      mutate: (s) => {
        s.channels.team!.paused = true
      },
    },
    {
      reason: "stopped coordination is not retired",
      mutate: (s) => {
        s.coordination_stopped = true
      },
    },
    {
      reason: "expired delivery window is not retired",
      mutate: (s) => {
        const member = s.channels.team!.members.find((m) => m.session_id === "reviewer")!
        member.stale_policy = { mode: "window", window_ms: 10_000 }
        s.messages[m1]!.timestamp = Date.now() - 60_000
      },
    },
  ]

  for (const { reason, mutate } of cases) {
    await f.store.update((s) => {
      const member = s.channels.team!.members.find((m) => m.session_id === "reviewer")!
      member.push_receiver = baseline
      member.delivery_mode = "push"
      member.stale = false
      member.stale_policy = { mode: "window", window_ms: 300_000 }
      s.messages[m1]!.push_notice = { id: noticeId, at: Date.now(), state: "sent" }
      s.messages[m1]!.attempts = 0
      s.messages[m1]!.delivery_recovered = undefined
      s.messages[m1]!.delivery_retired = undefined
      s.messages[m1]!.delivered_at = null
      s.messages[m1]!.delivery_method = null
      s.messages[m1]!.delivery_owner_pid = undefined
      s.messages[m1]!.delivery_started_at = undefined
      s.messages[m1]!.delivery_error = undefined
      s.messages[m1]!.timestamp = Date.now()
      delete s.delivered_to[m1]
      s.channels.team!.lifecycle = "active"
      s.channels.team!.paused = false
      s.coordination_stopped = false
      s.channels.team!.cooldown_until["reviewer"] = 0
      mutate(s)
    })

    const w = changeDelivery(f.store, "watch", f.reviewer.owner, "team", () => f.store.load(), sink.stream)
    await waitFor(() => f.member("reviewer").push_receiver !== baseline)
    // The notice must be left untouched for every non-qualifying condition.
    assert.equal(f.message(m1).push_notice?.id, noticeId, reason)
    await stopWatch(w)
  }
})

test("a pull-mode member is not treated as a renewal and keeps the old notice", async (t) => {
  const f = fixture(t)
  await f.joinBoth()
  const m1 = await f.send("first")
  const sink = frameSink()
  const baseline = "a".repeat(32)
  const noticeId = "b".repeat(32)

  // Inconsistent state: the member is in pull mode but carries a pristine sent
  // notice. This is not a genuine current foreground push, so the notice must
  // not be retired even though every other field looks eligible.
  await f.store.update((s) => {
    const member = s.channels.team!.members.find((m) => m.session_id === "reviewer")!
    member.push_receiver = baseline
    member.delivery_mode = "pull"
    member.stale = false
    s.messages[m1]!.push_notice = { id: noticeId, at: Date.now(), state: "sent" }
    s.messages[m1]!.attempts = 0
    s.messages[m1]!.delivered_at = null
    s.messages[m1]!.delivery_method = null
    s.messages[m1]!.delivery_owner_pid = undefined
    s.messages[m1]!.delivery_started_at = undefined
    s.messages[m1]!.delivery_error = undefined
    s.messages[m1]!.delivery_recovered = undefined
    s.messages[m1]!.delivery_retired = undefined
    delete s.delivered_to[m1]
  })

  const w = changeDelivery(f.store, "watch", f.reviewer.owner, "team", () => f.store.load(), sink.stream)
  await waitFor(() => f.member("reviewer").push_receiver !== baseline)
  // Not a genuine renewal: the old notice is preserved, not retired.
  assert.equal(f.message(m1).push_notice?.id, noticeId, "pull-mode member is not a renewal")
  // No fresh wake is emitted either; the preserved notice is the head's notice.
  assert.equal(sink.frames.length, 0, "no fresh frame from a non-renewal")
  await stopWatch(w)
})

test("an old policy-none head is retired and re-woken, unlike a windowed one", async (t) => {
  const f = fixture(t)
  await f.joinBoth()
  const m1 = await f.send("first")
  const sink = frameSink()
  const baseline = "a".repeat(32)
  const noticeId = "b".repeat(32)

  // A "none" stale policy never ages out: even a genuinely old head is still
  // eligible for renewal, so the obsolete notice is retired and a fresh wake is
  // sent. This is the inverse of the window-expired case, where the notice is
  // preserved.
  await f.store.update((s) => {
    const member = s.channels.team!.members.find((m) => m.session_id === "reviewer")!
    member.push_receiver = baseline
    member.delivery_mode = "push"
    member.stale = false
    member.stale_policy = { mode: "none", window_ms: null }
    s.messages[m1]!.push_notice = { id: noticeId, at: Date.now(), state: "sent" }
    s.messages[m1]!.attempts = 0
    s.messages[m1]!.delivery_recovered = undefined
    s.messages[m1]!.delivery_retired = undefined
    s.messages[m1]!.delivered_at = null
    s.messages[m1]!.delivery_method = null
    s.messages[m1]!.delivery_owner_pid = undefined
    s.messages[m1]!.delivery_started_at = undefined
    s.messages[m1]!.delivery_error = undefined
    s.messages[m1]!.timestamp = Date.now() - 10 * 60_000
    delete s.delivered_to[m1]
    s.channels.team!.lifecycle = "active"
    s.channels.team!.paused = false
    s.coordination_stopped = false
    s.channels.team!.cooldown_until["reviewer"] = 0
  })

  const w = changeDelivery(f.store, "watch", f.reviewer.owner, "team", () => f.store.load(), sink.stream)
  await waitFor(() => {
    const n = f.message(m1).push_notice
    return !!n && n.id !== noticeId
  })
  assert.ok(f.message(m1).push_notice, "fresh notice exists after retiring the old policy-none notice")
  assert.ok(
    f.message(m1).push_notice!.id !== noticeId,
    "the old notice is replaced by a fresh wake because policy none never expires",
  )
  await stopWatch(w)
})
