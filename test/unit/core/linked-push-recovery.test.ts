/**
 * OC21-A18 linked push recovery: a lost or stale notice is renewed, held or reported, never silently abandoned.
 * Time is injected into the receiver scan, transports are recorders or scripted failures, and nothing starts a
 * model, a host or a provider. Pending mail is never aged, dropped or re-dispatched by any of these paths.
 */
import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { createHash, randomBytes } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Writable } from "node:stream"
import { createSessionAsOperator, handoverRecipient, sendMessage } from "../../../src/core/engine.js"
import { StateStore, validateState } from "../../../src/core/store.js"
import type { State } from "../../../src/core/types.js"
import { registerProjectMember } from "../../../src/integrations/member-registration.js"
import { buildMcpToolDefs } from "../../../src/mcp/opencomms-tools.js"
import {
  MAX_NOTICES,
  NOTICE_TTL_MS,
  recordSettledRenewals,
  SENDING_STALE_MS,
  noticeHealth,
  pendingHead,
  pushOwner,
  signalPending,
  watchLinkedPush,
  type PushNotice,
  type WatchScope,
} from "../../../src/hosts/linked-push.js"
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

/** Every foreground watch started here, so a failing assertion can never leave a listener behind. */
const liveWatches: Array<Promise<number>> = []
const startWatch = (...args: Parameters<typeof changeDelivery>) => {
  const running = changeDelivery(...args)
  liveWatches.push(running)
  return running
}

function fixture(t: TestContext) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "linked-watch-renewal-")))
  t.after(async () => {
    process.emit("SIGTERM") // releases any watch this test left running, then waits for them, bounded
    await Promise.race([Promise.allSettled(liveWatches.splice(0)), new Promise((resolve) => setTimeout(resolve, 3000))])
  })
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

type F = ReturnType<typeof fixture>
const hex = () => randomBytes(16).toString("hex")
const T0 = 1_800_000_000_000

/** Change stored state under the project lock, as another process would. */
async function mutate(f: F, change: (state: State) => void) {
  await f.store.withLock(() => {
    const state = f.store.load()
    change(state)
    f.store.save(state)
  })
}
const digest = (f: F) => createHash("sha256").update(readFileSync(f.store.file)).digest("hex")

/** A recording transport and a scan with injected time. `scope` is a foreground receiver, `mcp` an MCP process id. */
function scanner(f: F, who: "reviewer" | "coordinator", clock: { t: number }) {
  const sent: PushNotice[] = []
  const behaviours: Array<"ok" | "fail" | "hang"> = []
  return {
    sent,
    behaviours,
    scan(route: { scope?: WatchScope; mcp?: string }, options: { sendTimeoutMs?: number } = {}) {
      return signalPending(
        f.store,
        f[who].owner,
        async (notice) => {
          const mode = behaviours.shift() ?? "ok"
          if (mode === "fail") throw new Error("transport refused")
          if (mode === "hang") return new Promise<void>(() => undefined)
          sent.push(notice)
        },
        route.scope,
        () => true,
        { now: () => clock.t, ...(route.mcp ? { receiver: route.mcp } : {}), ...options },
      )
    },
  }
}

/** Give a member a foreground receiver the way a watch does, without starting a process. */
async function foreground(f: F, id: "reviewer" | "coordinator"): Promise<WatchScope> {
  const receiver = hex()
  await mutate(f, (state) => {
    const m = state.channels.team!.members.find((x) => x.session_id === id)!
    m.push_receiver = receiver
    m.delivery_mode = "push"
    m.endpoint_capabilities = { ...m.endpoint_capabilities, push: true }
  })
  return f.scopeFor(id)
}

test("a notice past its deadline is renewed once, the old reference dies in the same step, and the mail is untouched", async (t) => {
  const f = fixture(t)
  await f.joinBoth()
  const m1 = await f.send("first")
  const scope = await foreground(f, "reviewer")
  const clock = { t: T0 }
  const s = scanner(f, "reviewer", clock)
  await s.scan({ scope })
  const first = f.message(m1).push_notice!
  assert.equal(first.state, "sent")
  assert.equal(first.receiver, scope.receiver)
  assert.equal(first.expires_at, T0 + NOTICE_TTL_MS)
  assert.equal(f.message(m1).push_issues, 1)

  clock.t = T0 + NOTICE_TTL_MS - 1
  const early = await s.scan({ scope })
  assert.equal(s.sent.length, 1, "nothing before the deadline")
  assert.equal(early.waitMs, 1, "one timer, aimed at the deadline")

  clock.t = T0 + NOTICE_TTL_MS
  await s.scan({ scope })
  const second = f.message(m1).push_notice!
  assert.notEqual(second.id, first.id)
  assert.equal(second.state, "sent")
  assert.equal(f.message(m1).push_issues, 2)
  assert.equal(s.sent.length, 2)
  assert.equal(f.store.load().push_audit?.length, 1)
  assert.deepEqual(
    {
      kind: f.store.load().push_audit![0]!.kind,
      from: f.store.load().push_audit![0]!.from,
      issue: f.store.load().push_audit![0]!.issue,
    },
    { kind: "renewed", from: "sent", issue: 2 },
  )
  // The old reference is already dead, the new one retrieves the batch once.
  assert.equal((await f.reviewer.call("pull", { channel: "team", wake_id: first.id })).isError, true)
  const batch = await f.reviewer.pull({ channel: "team", wake_id: second.id })
  assert.deepEqual(batch.message_ids, [m1])
  assert.equal(
    (await f.reviewer.call("pull", { channel: "team", wake_id: second.id })).isError,
    true,
    "duplicate pickup",
  )
})

test("a late but current notice stays valid until it is actually replaced", async (t) => {
  const f = fixture(t)
  await f.joinBoth()
  const m1 = await f.send("late")
  const scope = await foreground(f, "reviewer")
  const clock = { t: T0 }
  const s = scanner(f, "reviewer", clock)
  await s.scan({ scope })
  const notice = f.message(m1).push_notice!
  clock.t = T0 + 40 * 60_000 // far past the deadline, with no receiver scanning in between (a lost Monitor)
  const payload = await f.reviewer.pull({ channel: "team", wake_id: notice.id })
  assert.deepEqual(payload.message_ids, [m1], "the attached-late notice still works")
})

test("the per-head limit is 4 notices, then it is held with one audit record and no further writes", async (t) => {
  const f = fixture(t)
  await f.joinBoth()
  const m1 = await f.send("busy session")
  const scope = await foreground(f, "reviewer")
  const clock = { t: T0 }
  const s = scanner(f, "reviewer", clock)
  const ids: string[] = []
  for (let i = 0; i < MAX_NOTICES; i++) {
    await s.scan({ scope })
    ids.push(f.message(m1).push_notice!.id)
    clock.t += NOTICE_TTL_MS
  }
  assert.equal(new Set(ids).size, MAX_NOTICES)
  assert.equal(f.message(m1).push_issues, MAX_NOTICES)
  const last = await s.scan({ scope })
  assert.equal(f.message(m1).push_notice!.held, "limit")
  assert.equal(f.message(m1).push_notice!.id, ids.at(-1), "the last notice stays redeemable")
  assert.equal(last.waitMs, undefined, "no timer once held")
  const audit = f.store.load().push_audit!
  assert.deepEqual(
    audit.map((a) => a.kind),
    ["renewed", "renewed", "renewed", "held"],
  )
  const settled = digest(f)
  for (let i = 0; i < 5; i++) {
    clock.t += 3 * NOTICE_TTL_MS // well past the observation interval: a held head still writes nothing
    await s.scan({ scope })
  }
  assert.equal(digest(f), settled, "scans after the limit write nothing")
  assert.equal(s.sent.length, MAX_NOTICES)
  assert.equal(noticeHealth(f.store.load(), f.message(m1), f.member("reviewer"), clock.t), "blocked")
  const payload = await f.reviewer.pull({ channel: "team", wake_id: ids.at(-1)! })
  assert.deepEqual(payload.message_ids, [m1], "the mail was never dropped or aged")
})

test("explicit watch replacements cannot reset the count; at the limit the old notice is kept, not deleted", async (t) => {
  const f = fixture(t)
  await f.joinBoth()
  const m1 = await f.send("count me")
  const sink = frameSink()
  let previous = ""
  for (let round = 1; round <= MAX_NOTICES; round++) {
    const running = startWatch(f.store, "watch", f.reviewer.owner, "team", () => f.store.load(), sink.stream)
    await waitFor(() => {
      const n = f.message(m1).push_notice
      return !!n && n.state === "sent" && n.id !== previous && f.message(m1).push_issues === round
    })
    previous = f.message(m1).push_notice!.id
    await stopWatch(running)
  }
  assert.equal(f.message(m1).push_issues, MAX_NOTICES, "four notices over four replacements")
  const before = f.message(m1).push_notice!.id
  const running = startWatch(f.store, "watch", f.reviewer.owner, "team", () => f.store.load(), sink.stream)
  await new Promise((r) => setTimeout(r, 400))
  await stopWatch(running)
  assert.equal(f.message(m1).push_notice?.id, before, "a fifth replacement keeps the notice record")
  assert.equal(f.message(m1).push_issues, MAX_NOTICES, "and cannot reset the count")
  assert.equal(
    noticeHealth(f.store.load(), f.message(m1), f.member("reviewer"), Date.now()),
    "blocked",
    "visibly held, not silent",
  )
  assert.equal(sink.frames.length, MAX_NOTICES)
  assert.equal(
    (await f.reviewer.call("pull", { channel: "team", wake_id: before })).isError,
    true,
    "the replaced generation's reference is invalid",
  )
  const own = await f.reviewer.call("pull", { channel: "team" }) // the member's own authenticated retrieval
  assert.ok(!own.isError)
  await own.afterWrite?.(true)
  assert.deepEqual(JSON.parse(own.text).data.message_ids, [m1])
})

test("MCP processes do not bounce or revoke each other; recovery is deadline-only; a late current alert works", async (t) => {
  const f = fixture(t)
  await f.joinBoth()
  const m1 = await f.send("mcp mail")
  const clock = { t: T0 }
  const a = scanner(f, "reviewer", clock)
  const b = scanner(f, "reviewer", clock)
  const A = hex()
  const B = hex()
  await a.scan({ mcp: A })
  const first = f.message(m1).push_notice!
  assert.equal(first.receiver, A)
  // A new MCP process appears. It is not taken as proof that the first is gone.
  for (let i = 0; i < 6; i++) {
    clock.t += 30_000
    await (i % 2 ? a : b).scan({ mcp: i % 2 ? A : B })
  }
  assert.equal(f.message(m1).push_notice!.id, first.id, "alternating scans never renew early or bounce")
  assert.equal(a.sent.length + b.sent.length, 1)
  assert.equal((await f.reviewer.pull({ channel: "team", wake_id: first.id }).catch(() => null)) !== null, true)
})

test("MCP after its deadline: exactly one renewal by whichever scans first; the loser does not renew again", async (t) => {
  const f = fixture(t)
  await f.joinBoth()
  const m1 = await f.send("mcp mail")
  const clock = { t: T0 }
  const a = scanner(f, "reviewer", clock)
  const b = scanner(f, "reviewer", clock)
  const A = hex()
  const B = hex()
  await a.scan({ mcp: A })
  const first = f.message(m1).push_notice!
  clock.t = T0 + NOTICE_TTL_MS
  await Promise.all([a.scan({ mcp: A }), b.scan({ mcp: B }), a.scan({ mcp: A }), b.scan({ mcp: B })])
  const second = f.message(m1).push_notice!
  assert.notEqual(second.id, first.id)
  assert.equal(a.sent.length + b.sent.length, 2, "one first notice and one renewal in total")
  assert.equal(f.message(m1).push_issues, 2)
  assert.equal((await f.reviewer.call("pull", { channel: "team", wake_id: first.id })).isError, true)
})

test("MCP to foreground: the old reference dies when the receiver is replaced, before any new send; foreground renews at once", async (t) => {
  const f = fixture(t)
  await f.joinBoth()
  const m1 = await f.send("switch")
  const clock = { t: T0 }
  const mcp = scanner(f, "reviewer", clock)
  await mcp.scan({ mcp: hex() })
  const old = f.message(m1).push_notice!
  // The authenticated replacement event: the member now has a foreground receiver. Nothing has been sent yet.
  const scope = await foreground(f, "reviewer")
  assert.equal(
    (await f.reviewer.call("pull", { channel: "team", wake_id: old.id })).isError,
    true,
    "stale before any new signal",
  )
  const fg = scanner(f, "reviewer", clock)
  await fg.scan({ scope })
  const fresh = f.message(m1).push_notice!
  assert.notEqual(fresh.id, old.id)
  assert.equal(fresh.receiver, scope.receiver)
  assert.equal(fg.sent.length, 1, "renewed immediately, within the same minute, not after the deadline")
  const payload = await f.reviewer.pull({ channel: "team", wake_id: fresh.id })
  assert.deepEqual(payload.message_ids, [m1])
})

test("foreground to MCP: an authorized unwatch clears the notices and the count, and an MCP receiver starts fresh", async (t) => {
  const f = fixture(t)
  await f.joinBoth()
  const m1 = await f.send("back to mcp")
  const sink = frameSink()
  const running = startWatch(f.store, "watch", f.reviewer.owner, "team", () => f.store.load(), sink.stream)
  await waitFor(() => f.message(m1).push_notice?.state === "sent")
  const old = f.message(m1).push_notice!
  await stopWatch(running)
  const code = await changeDelivery(f.store, "unwatch", f.reviewer.owner, "team", () => f.store.load(), sink.stream)
  assert.equal(code, 0)
  assert.equal(f.message(m1).push_notice, undefined)
  assert.equal(f.message(m1).push_issues, undefined, "a deliberate reset also resets the count")
  assert.equal(f.member("reviewer").push_seen, undefined)
  assert.deepEqual(
    f.store.load().push_audit!.map((a) => a.kind),
    ["cleared"],
  )
  assert.equal((await f.reviewer.call("pull", { channel: "team", wake_id: old.id })).isError, true)
  await mutate(f, (state) => {
    const m = state.channels.team!.members.find((x) => x.session_id === "reviewer")!
    m.delivery_mode = "push"
    m.endpoint_capabilities = { ...m.endpoint_capabilities, push: true }
  })
  const clock = { t: T0 }
  const mcp = scanner(f, "reviewer", clock)
  await mcp.scan({ mcp: hex() })
  assert.equal(f.message(m1).push_issues, 1)
  assert.equal(mcp.sent.length, 1)
})

test("an emergency stop and resume invalidates the old reference and a fresh one is sent, even without a deadline", async (t) => {
  const f = fixture(t)
  await f.joinBoth()
  const m1 = await f.send("stop me")
  const scope = await foreground(f, "reviewer")
  const clock = { t: T0 }
  const s = scanner(f, "reviewer", clock)
  await s.scan({ scope })
  const first = f.message(m1).push_notice!
  assert.equal(first.epoch, null, "no coordination epoch existed when it was sent")
  const epochA = hex()
  await mutate(f, (state) => {
    state.coordination_stopped = true
    state.coordination_epoch = epochA
  })
  await s.scan({ scope })
  assert.equal(s.sent.length, 1, "nothing is sent while stopped, and no timer is kept")
  await mutate(f, (state) => {
    state.coordination_stopped = false
    state.coordination_epoch = hex() // a resume changes it again
  })
  assert.equal(
    (await f.reviewer.call("pull", { channel: "team", wake_id: first.id })).isError,
    true,
    "an old epoch cannot authorize a pickup",
  )
  await s.scan({ scope })
  const fresh = f.message(m1).push_notice!
  assert.equal(fresh.epoch, f.store.load().coordination_epoch)
  assert.equal(s.sent.length, 2)
  const payload = await f.reviewer.pull({ channel: "team", wake_id: fresh.id })
  assert.deepEqual(payload.message_ids, [m1])
})

test("older stores: a notice without the new fields is judged by its id and its derived deadline, and stays valid", async (t) => {
  const f = fixture(t)
  await f.joinBoth()
  const m1 = await f.send("legacy")
  const scope = await foreground(f, "reviewer")
  const legacyId = hex()
  await mutate(f, (state) => {
    state.messages[m1]!.push_notice = { id: legacyId, at: T0, state: "sent" }
    state.coordination_epoch = hex() // an epoch exists, but a legacy notice has no epoch to compare
  })
  assert.equal(
    validateState(JSON.parse(readFileSync(f.store.file, "utf8"))).ok,
    true,
    "the older shape still validates",
  )
  const clock = { t: T0 + NOTICE_TTL_MS - 1 }
  const s = scanner(f, "reviewer", clock)
  const early = await s.scan({ scope })
  assert.equal(s.sent.length, 0, "no renewal before the derived deadline, and no replacement guess")
  assert.equal(early.waitMs, 1)
  assert.equal(f.message(m1).push_notice!.id, legacyId)
  clock.t = T0 + NOTICE_TTL_MS
  await s.scan({ scope })
  assert.notEqual(f.message(m1).push_notice!.id, legacyId)
  assert.equal(f.message(m1).push_issues, 2, "a legacy notice counts as the first")
  // A legacy reservation that never settled, or an uncertain one, is held and never resent.
  await mutate(f, (state) => {
    state.messages[m1]!.push_notice = { id: legacyId, at: T0, state: "sending" }
    delete state.messages[m1]!.push_issues
    delete state.messages[m1]!.push_recorded
  })
  clock.t = T0 + SENDING_STALE_MS - 1
  await s.scan({ scope })
  assert.equal(f.message(m1).push_notice!.state, "sending")
  clock.t = T0 + SENDING_STALE_MS
  const sentBefore = s.sent.length
  await s.scan({ scope })
  assert.equal(f.message(m1).push_notice!.state, "uncertain")
  clock.t = T0 + 10 * NOTICE_TTL_MS
  await s.scan({ scope })
  assert.equal(s.sent.length, sentBefore, "an uncertain notice is never renewed automatically")
  assert.equal(noticeHealth(f.store.load(), f.message(m1), f.member("reviewer"), clock.t), "uncertain")
})

test("validation: the new fields are optional, bounded and refuse impossible combinations", async (t) => {
  const f = fixture(t)
  await f.joinBoth()
  const m1 = await f.send("validate")
  const base = JSON.parse(readFileSync(f.store.file, "utf8")) as State
  const check = (change: (state: State) => void) => {
    const copy = structuredClone(base)
    change(copy)
    return validateState(copy).ok
  }
  const good = { id: hex(), at: T0, state: "sent" as const }
  assert.equal(
    check((s) => void (s.messages[m1]!.push_notice = good)),
    true,
  )
  assert.equal(
    check((s) => void (s.messages[m1]!.push_notice = { ...good, receiver: hex(), expires_at: T0 + 1, epoch: null })),
    true,
  )
  assert.equal(
    check((s) => void (s.messages[m1]!.push_notice = { ...good, expires_at: T0 - 1 })),
    false,
    "a deadline before the notice",
  )
  assert.equal(
    check((s) => void (s.messages[m1]!.push_notice = { ...good, expires_at: T0 + 25 * 3600_000 })),
    false,
    "an unbounded deadline",
  )
  assert.equal(
    check((s) => void (s.messages[m1]!.push_notice = { ...good, receiver: "not hex" })),
    false,
  )
  assert.equal(
    check((s) => void (s.messages[m1]!.push_notice = { ...good, epoch: "x" })),
    false,
  )
  assert.equal(
    check((s) => void (s.messages[m1]!.push_notice = { ...good, state: "sending", held: "limit" })),
    false,
    "held applies to a sent notice only",
  )
  assert.equal(
    check((s) => void (s.messages[m1]!.push_issues = 5)),
    false,
  )
  assert.equal(
    check((s) => void (s.messages[m1]!.push_issues = -1)),
    false,
  )
  const entry = {
    at: T0,
    channel: "team",
    member: "reviewer",
    kind: "renewed" as const,
    from: "sent" as const,
    issue: 2,
  }
  assert.equal(
    check((s) => void (s.push_audit = [entry])),
    true,
  )
  assert.equal(
    check((s) => void (s.push_audit = Array.from({ length: 101 }, () => entry))),
    false,
    "the audit is bounded",
  )
  assert.equal(
    check((s) => void (s.push_audit = [{ ...entry, kind: "bogus" as never }])),
    false,
  )
  assert.equal(
    check((s) => void (s.channels.team!.members[0]!.push_seen = { at: T0, receiver: hex() })),
    true,
  )
  assert.equal(
    check((s) => void (s.channels.team!.members[0]!.push_seen = { at: T0, receiver: "x" })),
    false,
  )
})

test("uncertain transport: failure and a hung send are held with one audit record, never resent, and do not starve another channel", async (t) => {
  const f = fixture(t)
  await f.joinBoth("team")
  await f.joinBoth("second")
  const mTeam = await f.send("on team", "team")
  const mSecond = await f.send("on second", "second")
  const clock = { t: T0 }
  const s = scanner(f, "reviewer", clock)
  const mcp = hex()
  s.behaviours.push("fail")
  await assert.rejects(s.scan({ mcp }), /transport refused/)
  assert.equal(f.message(mTeam).push_notice!.state, "uncertain")
  assert.deepEqual(
    f.store.load().push_audit!.map((a) => `${a.kind}:${a.from}`),
    ["held:sending"],
  )
  // The next scan serves the other channel, and never the held one again, even long after any deadline.
  await s.scan({ mcp })
  assert.equal(f.message(mSecond).push_notice!.state, "sent", "another channel is not starved")
  clock.t = T0 + 20 * NOTICE_TTL_MS
  await s.scan({ mcp })
  assert.equal(f.message(mTeam).push_notice!.state, "uncertain")
  assert.equal(f.message(mTeam).push_issues, 1, "no second attempt")

  // A transport that never answers is cut off at the limit and held, and a late failure is not an unhandled rejection.
  await f.joinBoth("archive")
  const mThird = await f.send("on archive", "archive")
  s.behaviours.push("hang")
  const began = Date.now()
  await assert.rejects(s.scan({ mcp }, { sendTimeoutMs: 60 }), /did not answer/)
  assert.ok(Date.now() - began < 2000)
  assert.equal(f.message(mThird).push_notice!.state, "uncertain")
})

test("a killed receiver's reservation becomes uncertain after the hung-send threshold, once", async (t) => {
  const f = fixture(t)
  await f.joinBoth()
  const m1 = await f.send("killed mid-send")
  const scope = await foreground(f, "reviewer")
  await mutate(f, (state) => {
    state.messages[m1]!.push_notice = {
      id: hex(),
      at: T0,
      state: "sending",
      receiver: scope.receiver,
      expires_at: T0 + NOTICE_TTL_MS,
      epoch: null,
    }
    state.messages[m1]!.push_issues = 1
  })
  const clock = { t: T0 + 10 }
  const s = scanner(f, "reviewer", clock)
  const wait = await s.scan({ scope })
  assert.equal(wait.waitMs, SENDING_STALE_MS - 10, "one timer for the single threshold")
  clock.t = T0 + SENDING_STALE_MS
  await s.scan({ scope })
  await s.scan({ scope })
  assert.equal(f.message(m1).push_notice!.state, "uncertain")
  assert.equal(f.store.load().push_audit!.filter((a) => a.kind === "held").length, 1, "one transition, one record")
  assert.equal(s.sent.length, 0)
  assert.equal(noticeHealth(f.store.load(), f.message(m1), f.member("reviewer"), clock.t), "uncertain")
})

test("concurrent scans send one notice; concurrent pickups consume one ordered batch; an old receiver goes quiet", async (t) => {
  const f = fixture(t)
  await f.joinBoth()
  const m1 = await f.send("one")
  const m2 = await f.send("two")
  const oldScope = await foreground(f, "reviewer")
  const clock = { t: T0 }
  const s = scanner(f, "reviewer", clock)
  await Promise.all(Array.from({ length: 8 }, () => s.scan({ scope: oldScope })))
  assert.equal(s.sent.length, 1, "eight scanners, one notice")
  const notice = f.message(m1).push_notice!
  // A new foreground receiver replaces the old one: the old scope stops and sends nothing.
  const newScope = await foreground(f, "reviewer")
  const quiet = await s.scan({ scope: oldScope })
  assert.equal(quiet.listening, false)
  assert.equal(s.sent.length, 1)
  assert.equal(
    (await f.reviewer.call("pull", { channel: "team", wake_id: notice.id })).isError,
    true,
    "replaced receiver's notice is invalid at once",
  )
  await s.scan({ scope: newScope })
  const fresh = f.message(m1).push_notice!
  const results = await Promise.all([
    f.reviewer.call("pull", { channel: "team", wake_id: fresh.id }),
    f.reviewer.call("pull", { channel: "team", wake_id: fresh.id }),
    f.reviewer.call("pull", { channel: "team", wake_id: fresh.id }),
  ])
  const winners = results.filter((r) => !r.isError)
  assert.equal(winners.length, 1, "duplicate pickup: exactly one succeeds")
  await winners[0]!.afterWrite?.(true)
  assert.deepEqual(JSON.parse(winners[0]!.text).data.message_ids, [m1, m2], "one ordered batch")
})

test("pickup is the member's own: another member's wake cannot be used", async (t) => {
  const f = fixture(t)
  await f.joinBoth()
  const mine = await f.send("for the reviewer", "team", undefined, "coordinator")
  await f.send("for the coordinator", "team", undefined, "reviewer")
  const scopeR = await foreground(f, "reviewer")
  const scopeC = await foreground(f, "coordinator")
  const clock = { t: T0 }
  const r = scanner(f, "reviewer", clock)
  const c = scanner(f, "coordinator", clock)
  await r.scan({ scope: scopeR })
  await c.scan({ scope: scopeC })
  const wakeR = f.message(mine).push_notice!.id
  const wakeC = Object.values(f.store.load().messages).find((m) => m.recipient_session_id === "coordinator")!
    .push_notice!.id
  assert.equal((await f.coordinator.call("pull", { channel: "team", wake_id: wakeR })).isError, true)
  assert.equal((await f.reviewer.call("pull", { channel: "team", wake_id: wakeC })).isError, true)
})

test("a pending, busy or idle genuine session is never mistaken for loss: mail is not aged, dropped or re-dispatched", async (t) => {
  const f = fixture(t)
  await f.joinBoth()
  const m1 = await f.send("waiting a long time")
  const before = { ...f.message(m1) }
  const scope = await foreground(f, "reviewer")
  const clock = { t: T0 }
  const s = scanner(f, "reviewer", clock)
  for (let i = 0; i < 12; i++) {
    await s.scan({ scope })
    clock.t += NOTICE_TTL_MS
  }
  const after = f.message(m1)
  assert.equal(after.delivery_status, "pending")
  assert.equal(after.attempts, before.attempts)
  assert.equal(after.timestamp, before.timestamp)
  assert.equal(after.delivered_at, before.delivered_at)
  assert.ok(s.sent.length <= MAX_NOTICES, "bounded however long the wait")
  // Once the session retrieves it (in flight), no notice work happens and nothing is re-dispatched.
  const payload = await f.reviewer.pull({ channel: "team", wake_id: after.push_notice!.id })
  assert.deepEqual(payload.message_ids, [m1])
  const count = s.sent.length
  clock.t += 10 * NOTICE_TTL_MS
  await s.scan({ scope })
  assert.equal(s.sent.length, count)
})

test("held evidence is not overridden: a head that has been started is never given a fresh notice", async (t) => {
  const f = fixture(t)
  await f.joinBoth()
  const m1 = await f.send("touched")
  const scope = await foreground(f, "reviewer")
  const clock = { t: T0 }
  const s = scanner(f, "reviewer", clock)
  await s.scan({ scope })
  await mutate(f, (state) => {
    state.messages[m1]!.delivery_started_at = T0 // a prior start, despite a zero attempt count
  })
  clock.t = T0 + 5 * NOTICE_TTL_MS
  await s.scan({ scope })
  assert.equal(s.sent.length, 1)
  assert.equal(noticeHealth(f.store.load(), f.message(m1), f.member("reviewer"), clock.t), "blocked")
})

test("rate controls: a cooldown delays a renewal to its end, and expired or replaced membership sends nothing", async (t) => {
  const f = fixture(t)
  await f.joinBoth()
  const m1 = await f.send("cooldown")
  const scope = await foreground(f, "reviewer")
  const clock = { t: T0 }
  const s = scanner(f, "reviewer", clock)
  await s.scan({ scope })
  clock.t = T0 + NOTICE_TTL_MS
  // The cooldown is on the wall clock, exactly as the drain measures it, so the wait and the eligibility agree.
  await mutate(f, (state) => {
    state.channels.team!.cooldown_until.reviewer = Date.now() + 400
  })
  const delayed = await s.scan({ scope })
  assert.equal(s.sent.length, 1, "no renewal during the cooldown")
  assert.ok(delayed.waitMs! > 0 && delayed.waitMs! <= 400, `scheduled wait ${delayed.waitMs}`)
  await new Promise((r) => setTimeout(r, 450))
  await s.scan({ scope })
  assert.equal(s.sent.length, 2, "exactly one alert once the cooldown has ended")
  await s.scan({ scope })
  assert.equal(s.sent.length, 2)
  // A stale member, then a replaced membership: nothing is sent.
  clock.t += NOTICE_TTL_MS
  await mutate(f, (state) => {
    state.channels.team!.members.find((m) => m.session_id === "reviewer")!.stale = true
  })
  await s.scan({ scope })
  assert.equal(s.sent.length, 2)
  await mutate(f, (state) => {
    const m = state.channels.team!.members.find((x) => x.session_id === "reviewer")!
    m.stale = false
    m.membership_id = hex() // a new membership: the old route is no longer this head's recipient
  })
  await s.scan({ scope })
  assert.equal(s.sent.length, 2)
  assert.ok(pendingHead(f.store.load(), "team", "reviewer") === undefined)
  assert.equal(f.message(m1).delivery_status, "pending", "the mail is untouched")
})

test("observation: idle receivers never write; with mail waiting it is recorded at most once a minute; a replaced receiver loses it", async (t) => {
  const f = fixture(t)
  await f.joinBoth()
  const scope = await foreground(f, "reviewer")
  const clock = { t: T0 }
  const s = scanner(f, "reviewer", clock)
  const idle = digest(f)
  for (let i = 0; i < 5; i++) await s.scan({ scope })
  assert.equal(digest(f), idle, "no pending mail, no writes")
  const m1 = await f.send("now there is mail")
  void m1
  await s.scan({ scope })
  const seen = f.member("reviewer").push_seen!
  assert.equal(seen.at, T0)
  assert.equal(seen.receiver, scope.receiver)
  const settled = digest(f)
  clock.t = T0 + 59_000
  await s.scan({ scope })
  assert.equal(digest(f), settled, "not again within a minute")
  clock.t = T0 + 61_000
  await s.scan({ scope })
  assert.equal(f.member("reviewer").push_seen!.at, T0 + 61_000)
  // A receiver change drops the observation.
  const sink = frameSink()
  const running = startWatch(f.store, "watch", f.reviewer.owner, "team", () => f.store.load(), sink.stream)
  await waitFor(() => f.member("reviewer").push_receiver !== scope.receiver)
  await stopWatch(running)
  assert.notEqual(f.member("reviewer").push_seen?.receiver, scope.receiver)
})

test("no loop: a real watch with waiting mail settles to a handful of writes and then none", async (t) => {
  const f = fixture(t)
  await f.joinBoth()
  await f.send("quiet")
  const sink = frameSink()
  const running = startWatch(f.store, "watch", f.reviewer.owner, "team", () => f.store.load(), sink.stream)
  await waitFor(
    () =>
      f.reviewer.owner && !!f.store.load().channels.team!.members.find((m) => m.session_id === "reviewer")!.push_seen,
  )
  await new Promise((r) => setTimeout(r, 600))
  const settled = digest(f)
  await new Promise((r) => setTimeout(r, 1600)) // several file polls and no timer due
  assert.equal(digest(f), settled, "the watch does not write by itself")
  assert.equal(sink.frames.length, 1)
  await stopWatch(running)
})

test("an MCP watcher uses its own process id and renews with injected timing", async (t) => {
  const f = fixture(t)
  await f.joinBoth()
  const m1 = await f.send("watched")
  const clock = { t: T0 }
  const notices: PushNotice[] = []
  const close = watchLinkedPush({
    store: f.store,
    owner: f.reviewer.owner,
    notify: async (n) => void notices.push(n),
    onStop: () => undefined,
    signal: { now: () => clock.t },
  })
  t.after(close)
  await waitFor(() => f.message(m1).push_notice?.state === "sent")
  const receiver = f.message(m1).push_notice!.receiver
  assert.match(String(receiver), /^[a-f0-9]{32}$/)
  assert.equal(f.message(m1).push_notice!.receiver !== undefined, true)
  assert.equal(notices.length, 1)
})

test("Codex queue transport: a refused queue call is held as uncertain, never resent, and only the member's own reset recovers it", async (t) => {
  const f = fixture(t)
  const oldQueueBin = process.env[CODEX_QUEUE_BIN]
  const oldNoSpawn = process.env.OPENCOMMS_NO_SPAWN
  process.env[CODEX_QUEUE_BIN] = process.execPath
  delete process.env.OPENCOMMS_NO_SPAWN
  t.after(() => {
    if (oldQueueBin === undefined) delete process.env[CODEX_QUEUE_BIN]
    else process.env[CODEX_QUEUE_BIN] = oldQueueBin
    if (oldNoSpawn === undefined) delete process.env.OPENCOMMS_NO_SPAWN
    else process.env.OPENCOMMS_NO_SPAWN = oldNoSpawn
  })
  writeFileSync(join(f.dir, "queue"), "process.exit(1)") // the declined queue fixture
  await f.joinBoth()
  const m1 = await f.send("for codex", "team", undefined, "reviewer")
  const first = await changeDelivery(
    f.store,
    "watch",
    f.coordinator.owner,
    "team",
    () => f.store.load(),
    frameSink().stream,
  )
  assert.equal(first, 6, "the watch stops when the transport is uncertain")
  assert.equal(f.message(m1).push_notice!.state, "uncertain")
  assert.equal(f.message(m1).push_issues, 1)
  assert.deepEqual(
    f.store.load().push_audit!.map((a) => `${a.kind}:${a.from}`),
    ["held:sending"],
  )

  // Watching again does not resend: the ambiguous outcome is preserved. The watch listens, so it is stopped here.
  const again = startWatch(f.store, "watch", f.coordinator.owner, "team", () => f.store.load(), frameSink().stream)
  await new Promise((r) => setTimeout(r, 400))
  assert.equal(f.message(m1).push_notice!.state, "uncertain")
  assert.equal(f.message(m1).push_issues, 1)
  await stopWatch(again)
  const calls = () =>
    existsSync(join(f.dir, "queue-calls.jsonl")) ? readFileSync(join(f.dir, "queue-calls.jsonl"), "utf8") : ""
  assert.equal(calls(), "")

  // The member's own authenticated reset (deliberately broad) clears it, and a repaired queue then gets one wake.
  assert.equal(
    await changeDelivery(f.store, "unwatch", f.coordinator.owner, "team", () => f.store.load(), frameSink().stream),
    0,
  )
  assert.equal(f.message(m1).push_notice, undefined)
  writeFileSync(join(f.dir, "queue"), QUEUE_SCRIPT)
  const running = changeDelivery(
    f.store,
    "watch",
    f.coordinator.owner,
    "team",
    () => f.store.load(),
    frameSink().stream,
  )
  await waitFor(() => f.message(m1).push_notice?.state === "sent")
  await stopWatch(running)
  assert.equal(f.message(m1).push_issues, 1, "a deliberate reset starts the count again")
  assert.equal(calls().trim().split("\n").length, 1)
  const payload = await f.coordinator.pull({ channel: "team", wake_id: f.message(m1).push_notice!.id })
  assert.deepEqual(payload.message_ids, [m1])
})

test("a legacy foreground renewal keeps its first charge: issues 2, one renewed audit, no attempts, the obsolete alert rejected", async (t) => {
  const f = fixture(t)
  await f.joinBoth()
  const m1 = await f.send("legacy renewal")
  const sink = frameSink()
  // An older store: a sent notice from the original foreground receiver, with no count and no metadata.
  const first = startWatch(f.store, "watch", f.reviewer.owner, "team", () => f.store.load(), sink.stream)
  await waitFor(() => f.message(m1).push_notice?.state === "sent")
  await stopWatch(first)
  const legacy = { id: hex(), at: Date.now(), state: "sent" as const }
  await mutate(f, (state) => {
    state.messages[m1]!.push_notice = legacy
    delete state.messages[m1]!.push_issues
    state.push_audit = []
  })
  const second = startWatch(f.store, "watch", f.reviewer.owner, "team", () => f.store.load(), sink.stream)
  await waitFor(
    () =>
      !!f.message(m1).push_notice &&
      f.message(m1).push_notice!.id !== legacy.id &&
      f.message(m1).push_notice!.state === "sent",
  )
  assert.equal(f.message(m1).push_issues, 2)
  assert.equal(f.message(m1).attempts, 0)
  assert.deepEqual(
    f.store.load().push_audit!.map((a) => `${a.kind}:${a.issue}`),
    ["renewed:2"],
  )
  assert.equal((await f.reviewer.call("pull", { channel: "team", wake_id: legacy.id })).isError, true)
  await stopWatch(second)
})

test("cancelled reservations give the charge back: four races leave the budget intact, from a fresh head and from a legacy alert", async (t) => {
  const f = fixture(t)
  await f.joinBoth()
  const m1 = await f.send("races")
  const scope = await foreground(f, "reviewer")
  const clock = { t: T0 }
  const sent: PushNotice[] = []
  // `active` is asked once when the reservation is made and once just before the transport call: false the second time.
  const raced = () => {
    let asked = 0
    return signalPending(
      f.store,
      f.reviewer.owner,
      async (n) => void sent.push(n),
      scope,
      () => ++asked !== 2,
      { now: () => clock.t },
    )
  }
  for (let i = 0; i < 4; i++) {
    await raced()
    assert.equal(f.message(m1).push_notice, undefined, "the unsent reservation is gone")
    assert.equal(f.message(m1).push_issues, undefined, `race ${i + 1}: nothing was spent`)
  }
  assert.equal(sent.length, 0)
  const s = scanner(f, "reviewer", clock)
  await s.scan({ scope })
  assert.equal(f.message(m1).push_issues, 1, "a real attempt is counted once")
  assert.equal(s.sent.length, 1)

  // From a legacy alert: no count, a due notice. The cancelled renewal returns to 1, never to zero and never to 4.
  await mutate(f, (state) => {
    state.messages[m1]!.push_notice = { id: hex(), at: T0, state: "sent" }
    delete state.messages[m1]!.push_issues
    delete state.messages[m1]!.push_recorded
  })
  clock.t = T0 + NOTICE_TTL_MS
  for (let i = 0; i < 4; i++) {
    await raced()
    assert.equal(f.message(m1).push_issues, 1, `legacy race ${i + 1}`)
  }
  await s.scan({ scope })
  assert.equal(f.message(m1).push_issues, 2)
  assert.equal(s.sent.length, 2, "no fifth alert, one fresh one")
})

test("a stop and resume between the reservation and the send cancels it, even with nothing stopped now", async (t) => {
  const f = fixture(t)
  await f.joinBoth()
  const m1 = await f.send("epoch race")
  const scope = await foreground(f, "reviewer")
  let locks = 0
  const store = Object.create(f.store) as typeof f.store
  store.withLock = (<T>(fn: () => T | Promise<T>) => {
    locks++
    return f.store.withLock(async () => {
      if (locks === 2) {
        const state = f.store.load()
        state.coordination_epoch = hex()
        f.store.save(state)
      }
      return fn()
    })
  }) as typeof f.store.withLock
  const sent: PushNotice[] = []
  await signalPending(store, f.reviewer.owner, async (n) => void sent.push(n), scope)
  assert.equal(sent.length, 0, "the transport was never called")
  assert.equal(f.message(m1).push_notice, undefined)
  assert.equal(f.message(m1).push_issues, undefined, "and nothing was charged")
  const s = scanner(f, "reviewer", { t: T0 })
  await s.scan({ scope })
  assert.equal(s.sent.length, 1, "the next scan sends under the new epoch")
  assert.equal(f.message(m1).push_notice!.epoch, f.store.load().coordination_epoch)
})

test("a foreground generation cannot be used after the member switches to MCP, even if a notice was left behind", async (t) => {
  const f = fixture(t)
  await f.joinBoth()
  const m1 = await f.send("generation")
  const scope = await foreground(f, "reviewer")
  const clock = { t: T0 }
  const fg = scanner(f, "reviewer", clock)
  await fg.scan({ scope })
  const old = f.message(m1).push_notice!
  assert.equal(old.route, "watch")
  await mutate(f, (state) => {
    delete state.channels.team!.members.find((m) => m.session_id === "reviewer")!.push_receiver // switched away, notice left
  })
  assert.equal((await f.reviewer.call("pull", { channel: "team", wake_id: old.id })).isError, true, "invalid at once")
  const mcp = scanner(f, "reviewer", clock)
  await mcp.scan({ mcp: hex() })
  const fresh = f.message(m1).push_notice!
  assert.notEqual(fresh.id, old.id)
  assert.equal(fresh.route, "mcp")
  assert.deepEqual(
    f.store.load().push_audit!.map((a) => a.kind),
    ["renewed"],
  )
})

test("observations are per route: two MCP processes and alternating scans leave a stable file, including after the interval", async (t) => {
  const f = fixture(t)
  await f.joinBoth()
  await f.send("observed")
  const clock = { t: T0 }
  const a = scanner(f, "reviewer", clock)
  const b = scanner(f, "reviewer", clock)
  const A = hex()
  const B = hex()
  await a.scan({ mcp: A })
  await b.scan({ mcp: B })
  const settled = digest(f)
  for (let i = 0; i < 8; i++) {
    clock.t += 5000 // inside the minute and the notice deadline
    await (i % 2 ? a : b).scan({ mcp: i % 2 ? A : B })
  }
  assert.equal(digest(f), settled, "taking turns rewrites nothing")
  assert.equal(a.sent.length + b.sent.length, 1)
  assert.equal(f.store.load().push_audit, undefined, "no audit growth")
})

test("two actual MCP watchers on one fixture: one notification, then no rewrites or audit growth across many ticks", async (t) => {
  const f = fixture(t)
  await f.joinBoth()
  const m1 = await f.send("two watchers")
  const notices: PushNotice[] = []
  const closers = [0, 1].map(() =>
    watchLinkedPush({
      store: f.store,
      owner: f.reviewer.owner,
      notify: async (n) => void notices.push(n),
      onStop: () => undefined,
    }),
  )
  t.after(() => closers.forEach((close) => close()))
  await waitFor(() => f.message(m1).push_notice?.state === "sent")
  await new Promise((r) => setTimeout(r, 700))
  const settled = digest(f)
  await new Promise((r) => setTimeout(r, 1800)) // several file polls
  assert.equal(digest(f), settled, "no further rewrites")
  assert.equal(notices.length, 1, "one notification")
  assert.equal(f.store.load().push_audit, undefined)
})

test("an MCP watcher keeps serving other channels after one channel's transport fails, and the held one is visible", async (t) => {
  const f = fixture(t)
  await f.joinBoth("team")
  await f.joinBoth("second")
  const mTeam = await f.send("on team", "team")
  const mSecond = await f.send("on second", "second")
  const calls: string[] = []
  let failFirst = true
  const close = watchLinkedPush({
    store: f.store,
    owner: f.reviewer.owner,
    notify: async (n) => {
      calls.push(n.channel)
      if (failFirst) {
        failFirst = false
        throw new Error("transport refused")
      }
    },
    onStop: () => undefined,
  })
  t.after(close)
  await waitFor(() => !!f.message(mTeam).push_notice && !!f.message(mSecond).push_notice)
  await waitFor(() => [f.message(mTeam), f.message(mSecond)].some((m) => m.push_notice?.state === "sent"))
  const states = [f.message(mTeam).push_notice!.state, f.message(mSecond).push_notice!.state].sort()
  assert.deepEqual(states, ["sent", "uncertain"], "one channel is held visibly, the other was served")
  assert.equal(calls.length, 2, "the failed one is never resent")
  assert.deepEqual(
    f.store.load().push_audit!.map((a) => a.kind),
    ["held"],
  )
})

test("validation refuses impossible new shapes before activation and keeps valid old ones", async (t) => {
  const f = fixture(t)
  await f.joinBoth()
  const m1 = await f.send("shapes")
  const base = JSON.parse(readFileSync(f.store.file, "utf8")) as State
  const check = (change: (state: State) => void) => {
    const copy = structuredClone(base)
    change(copy)
    return validateState(copy).ok
  }
  const id = hex()
  const ok = { id, at: T0, state: "sent" as const }
  // Valid, old and new.
  assert.equal(
    check((s) => void (s.messages[m1]!.push_notice = ok)),
    true,
    "old shape",
  )
  assert.equal(
    check(
      (s) =>
        void (s.messages[m1]!.push_notice = { ...ok, receiver: hex(), route: "watch", expires_at: T0, epoch: null }),
    ),
    true,
  )
  assert.equal(
    check((s) => {
      s.messages[m1]!.push_notice = { ...ok, held: "limit" }
      s.messages[m1]!.push_issues = 4
    }),
    true,
  )
  // Refused.
  assert.equal(
    check((s) => void (s.messages[m1]!.push_notice = { ...ok, at: -1 })),
    false,
    "negative notice time",
  )
  assert.equal(
    check((s) => void (s.messages[m1]!.push_notice = { ...ok, route: "watch" })),
    false,
    "a route without a receiver",
  )
  assert.equal(
    check((s) => {
      s.messages[m1]!.push_notice = { ...ok, held: "limit" }
      s.messages[m1]!.push_issues = 1
    }),
    false,
    "held at the limit with one notice used",
  )
  assert.equal(
    check((s) => {
      s.messages[m1]!.push_notice = ok
      s.messages[m1]!.push_issues = 0
    }),
    false,
    "a notice with no notice ever issued",
  )
  assert.equal(
    check((s) => void (s.messages[m1]!.push_notice = { ...ok, content: "x" } as never)),
    false,
    "an unknown field",
  )
  // The audit: typed, closed, bounded.
  const entry = { at: T0, channel: "team", member: "reviewer", kind: "held" as const, from: "sent" as const, issue: 1 }
  assert.equal(
    check((s) => void (s.push_audit = Array.from({ length: 100 }, () => entry))),
    true,
    "100 entries",
  )
  assert.equal(
    check((s) => void (s.push_audit = Array.from({ length: 101 }, () => entry))),
    false,
    "101 entries",
  )
  assert.equal(
    check((s) => void (s.push_audit = [{ ...entry, kind: ["held"] as never }])),
    false,
    "an array for kind",
  )
  assert.equal(
    check((s) => void (s.push_audit = [{ ...entry, from: ["sent"] as never }])),
    false,
    "an array for from",
  )
  assert.equal(
    check((s) => void (s.push_audit = [{ ...entry, at: -5 }])),
    false,
    "negative time",
  )
  assert.equal(
    check((s) => void (s.push_audit = [{ ...entry, content: "secret" } as never])),
    false,
    "an extra content field",
  )
  assert.equal(
    check((s) => void (s.push_audit = [{ ...entry, issue: "2" as never }])),
    false,
    "a string for issue",
  )
})

for (const order of [
  "pickup first, then the transport answers",
  "pickup first, then the transport fails",
  "transport answers, then pickup",
] as const) {
  test(`renewal race: ${order}: one bounded renewed record, delivered once, nothing uncertain, no resend`, async (t) => {
    const f = fixture(t)
    await f.joinBoth()
    const m1 = await f.send("fast pickup")
    const scope = await foreground(f, "reviewer")
    const clock = { t: T0 }
    const first = scanner(f, "reviewer", clock)
    await first.scan({ scope })
    clock.t = T0 + NOTICE_TTL_MS
    const picked: string[] = []
    let rawIds: string[] = []
    const scanOnce = () =>
      signalPending(
        f.store,
        f.reviewer.owner,
        async (notice) => {
          rawIds.push(notice.wake_id)
          if (order !== "transport answers, then pickup") {
            const payload = await f.reviewer.pull({ channel: "team", wake_id: notice.wake_id }) // the recipient wins the race
            picked.push(...payload.message_ids)
            if (order === "pickup first, then the transport fails") throw new Error("late transport error")
          }
        },
        scope,
        () => true,
        { now: () => clock.t },
      )
    await scanOnce() // never rejects: the delivery is confirmed, so a late error is not an outcome
    if (order === "transport answers, then pickup") {
      const payload = await f.reviewer.pull({ channel: "team", wake_id: rawIds[0]! })
      picked.push(...payload.message_ids)
    }
    assert.deepEqual(picked, [m1], "delivered exactly once")
    assert.equal(f.message(m1).push_notice, undefined)
    assert.equal(f.message(m1).push_issues, 2)
    assert.deepEqual(
      f.store.load().push_audit!.map((a) => `${a.kind}:${a.from}:${a.issue}`),
      ["renewed:sent:2"],
      "exactly one bounded record",
    )
    assert.equal(f.store.load().errors.length, 0, "nothing was called uncertain")
    // Nothing is resent, whatever the clock does afterwards.
    clock.t += 20 * NOTICE_TTL_MS
    await first.scan({ scope })
    await scanOnce().catch(() => undefined)
    assert.equal(rawIds.length, 1)
    assert.equal(first.sent.length, 1)
    assert.ok(!JSON.stringify(f.store.load().push_audit).includes(rawIds[0]!), "no pickup-usable id in the audit")
  })
}

test("a cancelled renewal records no transition at all", async (t) => {
  const f = fixture(t)
  await f.joinBoth()
  await f.send("cancel")
  const scope = await foreground(f, "reviewer")
  const clock = { t: T0 }
  const s = scanner(f, "reviewer", clock)
  await s.scan({ scope })
  clock.t = T0 + NOTICE_TTL_MS
  let asked = 0
  await signalPending(
    f.store,
    f.reviewer.owner,
    async () => undefined,
    scope,
    () => ++asked !== 2,
    { now: () => clock.t },
  )
  assert.equal(f.store.load().push_audit, undefined, "nothing was attempted, so nothing is recorded")
})

test("negative controls: only a settled push pickup is evidence; an ordinary pull, an unsettled receipt and a falsy failure are not", async (t) => {
  type Kind = "ordinary pull" | "unsettled push pickup" | "falsy rejection"
  for (const kind of ["ordinary pull", "unsettled push pickup", "falsy rejection"] as Kind[]) {
    const f = fixture(t)
    await f.joinBoth()
    const m1 = await f.send("control " + kind)
    const scope = await foreground(f, "reviewer")
    const clock = { t: T0 }
    await scanner(f, "reviewer", clock).scan({ scope })
    clock.t = T0 + NOTICE_TTL_MS
    let rejected = false
    try {
      await signalPending(
        f.store,
        f.reviewer.owner,
        async (notice) => {
          if (kind === "ordinary pull") {
            const own = await f.reviewer.call("pull", { channel: "team" }) // no wake: recorded as a pull
            await own.afterWrite?.(true)
          } else if (kind === "unsettled push pickup") {
            await f.reviewer.call("pull", { channel: "team", wake_id: notice.wake_id }) // output never confirmed
          }
          return Promise.reject(kind === "falsy rejection" ? undefined : new Error("transport failed"))
        },
        scope,
        () => true,
        { now: () => clock.t },
      )
    } catch {
      rejected = true
    }
    assert.equal(rejected, true, `${kind}: the failure stays a failure`)
    const kinds = (f.store.load().push_audit ?? []).map((a) => a.kind)
    assert.ok(!kinds.includes("renewed"), `${kind}: no false evidence of a confirmed renewal`)
    if (kind === "falsy rejection") {
      assert.deepEqual(kinds, ["held"], "a failure with no pickup is held as uncertain, once")
      assert.equal(f.message(m1).push_notice!.state, "uncertain")
    } else assert.deepEqual(kinds, [], `${kind}: nothing is recorded`)
    if (kind === "ordinary pull") assert.equal(f.message(m1).delivery_method, "pull")
  }
})

for (const transport of ["succeeds", "rejects"] as const)
  test(`unsettled pickup then settlement: the transport ${transport} while the pickup is in flight, the output is confirmed afterwards: one renewal record`, async (t) => {
    const f = fixture(t)
    await f.joinBoth()
    const m1 = await f.send("in flight")
    const scope = await foreground(f, "reviewer")
    const clock = { t: T0 }
    await scanner(f, "reviewer", clock).scan({ scope })
    clock.t = T0 + NOTICE_TTL_MS
    let pending: Awaited<ReturnType<typeof f.reviewer.call>> | undefined
    let rejected = false
    try {
      await signalPending(
        f.store,
        f.reviewer.owner,
        async (notice) => {
          pending = await f.reviewer.call("pull", { channel: "team", wake_id: notice.wake_id }) // output not yet confirmed
          if (transport === "rejects") throw new Error("transport failed")
        },
        scope,
        () => true,
        { now: () => clock.t },
      )
    } catch {
      rejected = true
    }
    assert.equal(rejected, transport === "rejects", "a failure with no settled receipt stays a failure")
    assert.equal(f.store.load().push_audit?.some((a) => a.kind === "renewed") ?? false, false, "nothing is claimed yet")
    assert.equal(f.message(m1).delivery_status, "in_flight")
    await pending!.afterWrite?.(true) // the host confirms the output
    assert.equal(f.message(m1).delivery_status, "delivered")
    assert.equal(f.message(m1).delivery_method, "push")
    assert.equal(f.message(m1).attempts, 1, "one delivery, one receipt")
    assert.deepEqual(
      f.store.load().push_audit!.map((a) => `${a.kind}:${a.issue}`),
      ["renewed:2"],
      "exactly one renewal event",
    )
    assert.equal((await f.reviewer.call("pull", { channel: "team" })).isError ?? false, false)
    assert.equal(f.message(m1).attempts, 1, "nothing was delivered a second time")
  })

test("a failed or missing output never confers push delivery or a renewal record", async (t) => {
  const f = fixture(t)
  await f.joinBoth()
  const m1 = await f.send("output lost")
  const scope = await foreground(f, "reviewer")
  const clock = { t: T0 }
  await scanner(f, "reviewer", clock).scan({ scope })
  clock.t = T0 + NOTICE_TTL_MS
  let pending: Awaited<ReturnType<typeof f.reviewer.call>> | undefined
  await signalPending(
    f.store,
    f.reviewer.owner,
    async (notice) => {
      pending = await f.reviewer.call("pull", { channel: "team", wake_id: notice.wake_id })
    },
    scope,
    () => true,
    { now: () => clock.t },
  )
  await pending!.afterWrite?.(false) // the write failed
  assert.notEqual(f.message(m1).delivery_method, "push")
  assert.equal(f.store.load().push_audit?.some((a) => a.kind === "renewed") ?? false, false)
})

test("one record per actual head and issue: two successive heads at issue 2, and a rolled-over log, never merge or duplicate", async (t) => {
  const f = fixture(t)
  await f.joinBoth()
  const scope = await foreground(f, "reviewer")
  const clock = { t: T0 }
  const s = scanner(f, "reviewer", clock)
  const heads: string[] = []
  for (const text of ["first head", "second head"]) {
    heads.push(await f.send(text))
    await s.scan({ scope })
    clock.t += NOTICE_TTL_MS
    // The renewal is redeemed while the transport call is still open, and its output is confirmed afterwards.
    let pending: Awaited<ReturnType<typeof f.reviewer.call>> | undefined
    await signalPending(
      f.store,
      f.reviewer.owner,
      async (notice) => {
        pending = await f.reviewer.call("pull", { channel: "team", wake_id: notice.wake_id })
      },
      scope,
      () => true,
      { now: () => clock.t },
    )
    await pending!.afterWrite?.(true)
    assert.equal(f.message(heads.at(-1)!).push_issues, 2)
    assert.equal(f.message(heads.at(-1)!).push_recorded, 2)
  }
  assert.deepEqual(
    f.store.load().push_audit!.map((a) => `${a.kind}:${a.issue}`),
    ["renewed:2", "renewed:2"],
    "each head has its own record, nothing merged",
  )
  // Roll the bounded log over completely, then let the recipient's half of the evidence arrive again.
  await mutate(f, (state) => {
    state.push_audit = Array.from({ length: 100 }, () => ({
      at: T0,
      channel: "second",
      member: "coordinator",
      kind: "cleared" as const,
      from: "none" as const,
      issue: 0,
    }))
    assert.equal(recordSettledRenewals(state, "reviewer", heads, T0), false, "the head, not the log, is the authority")
  })
  assert.equal(f.store.load().push_audit!.length, 100)
  assert.ok(
    f.store.load().push_audit!.every((a) => a.kind === "cleared"),
    "no second event for either head",
  )
})

test("validation of the renewal accounting: bounded, never above the count, valid old shapes unchanged", async (t) => {
  const f = fixture(t)
  await f.joinBoth()
  const m1 = await f.send("accounting")
  const base = JSON.parse(readFileSync(f.store.file, "utf8")) as State
  const check = (change: (state: State) => void) => {
    const copy = structuredClone(base)
    change(copy)
    return validateState(copy).ok
  }
  assert.equal(
    check(() => undefined),
    true,
    "an older store",
  )
  assert.equal(
    check((state) => {
      state.messages[m1]!.push_issues = 2
      state.messages[m1]!.push_recorded = 2
    }),
    true,
  )
  assert.equal(
    check((state) => void (state.messages[m1]!.push_recorded = 1)),
    false,
    "recorded without any issue",
  )
  assert.equal(
    check((state) => {
      state.messages[m1]!.push_issues = 1
      state.messages[m1]!.push_recorded = 2
    }),
    false,
    "recorded above the count",
  )
  assert.equal(
    check((state) => {
      state.messages[m1]!.push_issues = 2
      state.messages[m1]!.push_recorded = 0
    }),
    false,
  )
})
