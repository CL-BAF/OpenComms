/** Linked OpenCode lifecycle and handover. All SDK calls stay in this process. */
import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createOpencodeClient } from "@opencode-ai/sdk/client"
import { OpenCommsPlugin } from "../../../src/plugin.js"
import { StateStore } from "../../../src/core/store.js"
import { createChannel, disconnectChannel, joinChannel, markStale, sendMessage } from "../../../src/core/engine.js"
import { createDeliveryController } from "../../../src/hosts/opencode/delivery.js"
import type { State } from "../../../src/core/types.js"

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "oc-linked-review-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new StateStore(dir)
  const shared = { channel: "work", project_id: "p", worktree: dir, role_prompt: "fixture" }
  const linked = {
    ...shared,
    session_id: "linked",
    role: "Worker",
    host: "opencode",
    surface: "cli",
    delivery_mode: "push",
    host_session_id: "linked",
  } as const
  const initial = store.load()
  assert.ok(createChannel(initial, { ...shared, session_id: "lead", role: "Lead" }).ok)
  assert.ok(joinChannel(initial, linked).ok)
  store.save(initial)
  const member = (state = store.load()) => state.channels.work!.members.find((m) => m.session_id === "linked")!
  const replace = (state: State) => {
    const retired = member(state)
    assert.ok(disconnectChannel(state, { channel: "work", session_id: "linked" }).ok)
    assert.ok(joinChannel(state, linked).ok)
    member(state).joined_at = retired.joined_at
    assert.notEqual(member(state).membership_id, retired.membership_id)
  }
  const enqueue = (state: State) => {
    assert.ok(sendMessage(state, { channel: "work", to: "linked", content: "read the fixture" }, "lead").ok)
    return Object.values(state.messages).at(-1)!.message_id
  }
  return { dir, store, member, replace, enqueue }
}

function deferred() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

async function lifecycle(t: TestContext) {
  const f = fixture(t)
  const row = { id: "linked", directory: f.dir, projectID: "p" }
  const seen = deferred()
  const resume = deferred()
  let gets = 0,
    prompts = 0
  const hooks = await OpenCommsPlugin({
    client: {
      session: {
        async get() {
          gets++
          seen.release()
          await resume.promise
          return { data: row }
        },
        async promptAsync() {
          prompts++
          return { response: { status: 204 } }
        },
      },
    },
    project: { id: "p" },
    directory: f.dir,
    worktree: f.dir,
  } as never)
  const event = (type: string, properties: unknown) => hooks.event!({ event: { type, properties } } as never)
  const dispose = () => event("server.instance.disposed", { directory: f.dir })
  t.after(async () => {
    resume.release()
    await dispose()
  })
  const idle = () => event("session.idle", { sessionID: "linked" })
  const busy = () => event("session.status", { sessionID: "linked", status: { type: "busy" } })
  const deleted = (info = row) => event("session.deleted", { info })
  async function system() {
    const output = { system: [] as string[] }
    await hooks["experimental.chat.system.transform"]!({ sessionID: "linked" } as never, output)
    return output.system
  }
  async function tool(name: string, args: object) {
    const value = await hooks.tool![name]!.execute(args as never, { sessionID: "linked" } as never)
    return JSON.parse(String(value))
  }
  async function pause() {
    const result = { parts: [] }
    await hooks["command.execute.before"]!(
      { command: "OpenComms", arguments: "Pause Channel=work", sessionID: "linked" } as never,
      result,
    )
    return f.store.load().channels.work!.paused
  }
  return {
    ...f,
    seen,
    resume,
    idle,
    busy,
    deleted,
    dispose,
    system,
    tool,
    pause,
    row,
    gets: () => gets,
    prompts: () => prompts,
  }
}

for (const newer of ["deletion", "busy", "disposal", "rejoin"] as const) {
  test("OpenCode stale root check cannot undo a newer " + newer, { timeout: 5000 }, async (t) => {
    const f = await lifecycle(t)
    await f.deleted()
    assert.equal(f.member().stale, true)
    const check = f.idle()
    await f.seen.promise
    if (newer === "deletion") await f.deleted()
    if (newer === "busy") await f.busy()
    if (newer === "disposal") await f.dispose()
    if (newer === "rejoin") {
      await f.store.withLock(() => {
        const state = f.store.load()
        f.replace(state)
        markStale(state, "linked")
        f.store.save(state)
      })
    }
    f.resume.release()
    await check
    assert.equal(f.member().stale, true)
    assert.equal(f.prompts(), 0)
    if (newer !== "disposal") {
      await f.idle()
      assert.equal(f.member().stale, false)
      assert.equal(f.gets(), 2)
    }
  })
}

test("an external stop and resume requires fresh linked idle evidence without dropping queued work", async (t) => {
  const { setCoordination } = await import("../../../src/orchestrator/channels.js")
  const { OrchestratorStore } = await import("../../../src/orchestrator/state.js")
  const f = fixture(t)
  const state = f.store.load()
  const id = f.enqueue(state)
  f.store.save(state)
  const peer = new StateStore(f.dir)
  const journal = new OrchestratorStore(f.dir, peer)
  let prompts = 0
  const controller = createDeliveryController({
    store: f.store,
    load: () => f.store.load(),
    recordError: (message) => assert.fail(message),
    client: {
      session: {
        async prompt() {
          assert.fail("Expected the asynchronous SDK path")
        },
        async promptAsync() {
          prompts++
          return { response: { status: 204 } }
        },
      },
    },
  })
  t.after(() => controller.dispose())
  controller.markIdle("linked")
  assert.equal((await setCoordination(peer, journal, false)).ok, true)
  const stopped = peer.load()
  assert.match(stopped.coordination_epoch!, /^[0-9a-f]{32}$/)
  assert.equal((await setCoordination(peer, journal, true)).ok, true)
  assert.notEqual(peer.load().coordination_epoch, stopped.coordination_epoch)
  await controller.deliverPending("linked")
  assert.equal(prompts, 0)
  assert.equal(peer.load().messages[id]!.attempts, 0)
  controller.markIdle("linked")
  await controller.deliverPending("linked")
  assert.equal(prompts, 1)
  assert.equal(peer.load().messages[id]!.delivery_status, "delivered")
})

test("OpenCode deletion scopes events to the project directory and withholds stale role, tools and slash commands", async (t) => {
  const f = await lifecycle(t)
  assert.equal((await f.system()).length, 1)
  await f.deleted({ ...f.row, directory: join(f.dir, "different") })
  assert.equal(f.member().stale, false)
  await f.deleted()
  assert.deepEqual(await f.system(), [])
  assert.equal((await f.tool("opencomms_pause", { channel: "work" })).ok, false)
  assert.equal((await f.tool("opencomms_history", { channel: "work" })).ok, false)
  assert.equal((await f.tool("opencomms_status", { channel: "work" })).data.channels.length, 0)
  assert.equal(await f.pause(), false)
  f.resume.release()
  await f.idle()
  assert.equal((await f.system()).length, 1)
  assert.equal((await f.tool("opencomms_history", { channel: "work" })).ok, true)
})

test("OpenCode stale root checks defer to a newer deletion from a second controller", { timeout: 5000 }, async (t) => {
  const f = await lifecycle(t)
  await f.deleted()
  const expected = f.member().stale_at
  const checking = f.idle()
  await f.seen.promise
  const observer = await OpenCommsPlugin({
    project: { id: "p" },
    directory: f.dir,
    worktree: f.dir,
    client: { session: {} },
  } as never)
  await observer.event!({ event: { type: "session.deleted", properties: { info: f.row } } } as never)
  await observer.event!({ event: { type: "server.instance.disposed", properties: { directory: f.dir } } })
  f.resume.release()
  await checking
  assert.equal(f.member().stale, true)
  assert.equal(f.member().stale_at, expected)
  await f.idle()
  assert.equal(f.member().stale, false)
})

for (const invalidate of ["deletion", "disposal", "none"] as const) {
  test("OpenCode simultaneous registrations recheck the root after " + invalidate, { timeout: 5000 }, async (t) => {
    const f = await lifecycle(t)
    const create = (channel: string) =>
      f.tool("opencomms_create", { channel, role: "Worker", role_prompt: "Scope to this channel." })
    const result = Promise.all([create("one"), create("two")])
    await f.seen.promise
    if (invalidate === "deletion") await f.deleted()
    if (invalidate === "disposal") await f.dispose()
    f.resume.release()
    const registered = invalidate === "none"
    assert.deepEqual(
      (await result).map((r) => r.ok),
      [registered, registered],
    )
    const channels = f.store.load().channels
    assert.equal(!!channels.one, registered)
    assert.equal(!!channels.two, registered)
  })
}

test("OpenCode activity, role and tool access require the original project even at the same path", async (t) => {
  const f = await lifecycle(t)
  const state = f.store.load()
  const id = f.enqueue(state)
  state.channels.work!.project_id = "different"
  f.store.save(state)
  await f.idle()
  assert.equal(f.prompts(), 0)
  assert.deepEqual(await f.system(), [])
  assert.equal((await f.tool("opencomms_history", { channel: "work" })).ok, false)
  assert.equal(f.store.load().messages[id]!.delivery_status, "pending")
})

test("OpenCode v1 SDK client recognises a scoped root lookup and an asynchronous 204 with offline fetch", async (t) => {
  const f = fixture(t)
  const state = f.store.load()
  const id = f.enqueue(state)
  markStale(state, "linked")
  f.store.save(state)
  const calls: string[] = []
  const client = createOpencodeClient({
    baseUrl: "http://127.0.0.1:1",
    directory: f.dir,
    async fetch(request) {
      const url = new URL(request.url)
      calls.push(request.method + " " + url.pathname)
      if (request.method === "GET") {
        assert.equal(url.searchParams.get("directory"), f.dir)
        return Response.json({ id: "linked", projectID: "p", directory: f.dir })
      }
      assert.equal(request.headers.get("x-opencode-directory"), encodeURIComponent(f.dir))
      const body = (await request.json()) as { parts: { text: string }[] }
      assert.match(body.parts[0]!.text, /<<<UNTRUSTED_PEER_MESSAGE>>>/)
      return new Response(null, { status: 204 })
    },
  })
  const hooks = await OpenCommsPlugin({ project: { id: "p" }, directory: f.dir, worktree: f.dir, client } as never)
  t.after(() => hooks.event!({ event: { type: "server.instance.disposed", properties: { directory: f.dir } } }))
  await hooks.event!({
    event: { type: "session.status", properties: { sessionID: "linked", status: { type: "idle" } } },
  })
  assert.deepEqual(calls, ["GET /session/linked", "POST /session/linked/prompt_async"])
  assert.equal(f.store.load().messages[id]!.delivery_status, "delivered")
})

for (const step of ["before_drain", "before_submit", "after_refusal", "other_lease", "duplicate_idle"] as const) {
  test("OpenCode idle approval and outcome stay with the original membership and lease at " + step, async (t) => {
    const f = fixture(t)
    const initial = f.store.load()
    let messageId = step === "before_drain" ? "" : f.enqueue(initial)
    f.store.save(initial)
    let prompts = 0
    const controller = createDeliveryController({
      store: {
        dir: f.store.dir,
        file: f.store.file,
        withLock: (fn) => f.store.withLock(fn),
        save(state) {
          if (step === "before_submit" && state.messages[messageId]?.delivery_status === "in_flight") f.replace(state)
          if (step === "duplicate_idle" && state.messages[messageId]?.delivery_status === "in_flight")
            controller.markIdle("linked", state)
          f.store.save(state)
        },
      },
      load: () => f.store.load(),
      recordError: (message) => assert.fail(message),
      client: {
        session: {
          async prompt() {
            assert.fail("only the asynchronous SDK contract applies")
          },
          async promptAsync() {
            prompts++
            const state = f.store.load()
            if (step === "after_refusal") f.replace(state)
            if (step === "other_lease") {
              const lease = state.messages[messageId]!
              lease.attempts++
              lease.delivery_started_at = (lease.delivery_started_at ?? 0) + 1
            }
            f.store.save(state)
            return { response: { status: step === "after_refusal" ? 409 : 204 } }
          },
        },
      },
    })
    t.after(() => controller.dispose())
    controller.markIdle("linked")
    if (step === "before_drain") {
      const state = f.store.load()
      f.replace(state)
      messageId = f.enqueue(state)
      f.store.save(state)
    }
    await controller.deliverPending("linked")
    const msg = f.store.load().messages[messageId]!
    if (step === "duplicate_idle") {
      assert.equal(prompts, 1)
      assert.equal(msg.delivery_status, "delivered")
      assert.equal(msg.attempts, 1)
    } else if (step === "other_lease") {
      assert.equal(prompts, 1)
      assert.equal(msg.delivery_status, "in_flight")
      assert.equal(msg.attempts, 2)
    } else if (step === "before_drain") {
      assert.equal(prompts, 0)
      assert.equal(msg.delivery_status, "pending")
      controller.markIdle("linked")
      await controller.deliverPending("linked")
      assert.equal(prompts, 1)
      assert.equal(f.store.load().messages[messageId]!.delivery_status, "delivered")
    } else {
      assert.equal(prompts, step === "after_refusal" ? 1 : 0)
      assert.equal(msg.delivery_status, "rejected")
      assert.equal(f.store.load().queues.linked?.length ?? 0, 0)
    }
  })
}
