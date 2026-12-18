import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { drainQueue, markDeliveryUncertain, sendOperatorMessage } from "../../src/core/engine.js"
import { ArchiveStore } from "../../src/core/archive.js"
import { StateStore } from "../../src/core/store.js"
import { OpenCommsPlugin } from "../../src/plugin.js"

const SESSION_A = "sess_wiring_a"
const SESSION_B = "sess_wiring_b"
const OUTSIDER = "sess_wiring_outsider"
const PROJECT_ID = "proj_wiring"

type ToolMap = Record<string, { execute: (args: never, ctx: never) => Promise<string> }>

interface Harness {
  dir: string
  tools: ToolMap
  event: (type: string, properties: object) => Promise<void>
  native: { parentID?: string; projectID: string; lookup?: () => Promise<void> }
  cleanup: () => void
}

async function makeHarness(): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "oc-plugin-"))
  const native: Harness["native"] = { projectID: PROJECT_ID }
  const hooks = (await (OpenCommsPlugin as (input: unknown) => Promise<unknown>)({
    client: {
      session: {
        get: async ({ path }: { path: { id: string } }) => {
          const { lookup, ...root } = native
          await lookup?.()
          return { data: { id: path.id, directory: dir, ...root } }
        },
        prompt: async () => ({ data: null }),
      },
    },
    project: { id: PROJECT_ID },
    directory: dir,
    worktree: dir,
  })) as unknown as { tool: ToolMap; event: (input: unknown) => Promise<void> }
  return {
    dir,
    tools: hooks.tool,
    native,
    event: (type, properties) => hooks.event({ event: { type, properties } }),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

test("opencomms_status tool scopes the roster to the calling session", async () => {
  const h = await makeHarness()
  try {
    const created = JSON.parse(
      await h.tools["opencomms_create"]!.execute(
        { channel: "wiring", role: "Builder", role_prompt: "p" } as never,
        { sessionID: SESSION_A } as never,
      ),
    )
    assert.equal(created.ok, true, `create failed: ${created.message}`)

    const mine = JSON.parse(
      await h.tools["opencomms_status"]!.execute({ channel: undefined } as never, { sessionID: SESSION_A } as never),
    )
    assert.ok(Array.isArray(mine.data?.channels), "status must return a channels array")
    assert.equal(mine.data.channels.length, 1)
    assert.equal(mine.data.channels[0].name, "wiring")

    const outsider = JSON.parse(
      await h.tools["opencomms_status"]!.execute({ channel: "wiring" } as never, { sessionID: OUTSIDER } as never),
    )
    assert.equal(outsider.data?.channels?.length ?? 0, 0, "non-member must not see the roster")
  } finally {
    h.cleanup()
  }
})

test("OpenCode holds a join if its target was replaced during root verification", async (t) => {
  const { call, dir, native } = await archivedPlugin(t)
  const channel = "verified-target"
  const create = () => call("create", { channel, role: "Builder", role_prompt: "work" })
  assert.ok((await create()).ok)
  let proceed!: () => void
  native.lookup = () =>
    new Promise<void>((r) => {
      proceed = r
    })
  const args = { channel, role: "Review", role_prompt: "verify" }
  const pending = call("join", args, SESSION_B)
  delete native.lookup
  try {
    assert.ok((await call("delete_session", { channel, confirm: true })).ok)
    assert.ok((await create()).ok)
  } finally {
    proceed()
  }
  assert.equal((await pending).ok, false)
  assert.equal(new StateStore(dir).load().channels[channel]!.members.length, 1)
  assert.ok((await call("join", args, SESSION_B)).ok)
})

test("OpenCode invalidates archive lookups for the deleted root only", async (t) => {
  const { call, dir, id, native, event } = await archivedPlugin(t)
  let reply!: () => void
  const waiting = new Promise<void>((r) => {
    reply = r
  })
  native.lookup = () => waiting
  const args = { channel: id, mode: "summary" }
  const a = call("archive", args),
    b = call("archive", args, SESSION_B)
  await event("session.deleted", { info: { id: SESSION_A, projectID: PROJECT_ID, directory: dir } })
  reply()
  const [first, second] = await Promise.all([a, b])
  assert.equal(first.ok, false)
  assert.doesNotMatch(JSON.stringify(first), /archive A/)
  assert.equal(second.ok, true)
})

test("OpenCode refuses to switch a pending resume to a newer archive with the same name", async (t) => {
  const { call, dir, id, channel } = await archivedPlugin(t)
  const project = new StateStore(dir)
  const archives = new ArchiveStore(dir)
  const earlier = archives.get(id)!
  const release = await busyProject(project, () =>
    archives.save({
      ...earlier,
      channel_id: "chn_later",
      messages: [],
      message_count: 0,
      saved_at: earlier.saved_at + 100,
      summary: "different",
    }),
  )
  const late = call("resume_session", { channel, new_name: "wrong" })
  await release()
  assert.equal((await late).ok, false)
  assert.equal(project.load().channels.wrong, undefined)
  const retry = await call("resume_session", { channel: id, new_name: "verified" })
  assert.equal(retry.data.parent_channel_id, id)
})

test("OpenCode does not deliver to a replacement peer when a named role changes under lock", async (t) => {
  const { call, dir } = await archivedPlugin(t)
  const channel = "targets"
  assert.ok((await call("create", { channel, role: "Builder", role_prompt: "work" })).ok)
  assert.ok((await call("join", { channel, role: "Review", role_prompt: "read" }, SESSION_B)).ok)
  const project = new StateStore(dir)
  const release = await busyProject(project, () => {
    const state = project.load()
    const peer = state.channels[channel]!.members.find((m) => m.session_id === SESSION_B)!
    peer.joined_at++
    project.save(state)
  })
  const late = call("send", { channel, to: "Review", content: "queued before rejoin" })
  await release()
  assert.equal((await late).ok, false)
  assert.ok(!Object.values(project.load().messages).some((m) => m.content === "queued before rejoin"))
  assert.ok((await call("send", { channel, to: "Review", content: "reviewed after rejoin" })).ok)
})

/** Keep the writer in another async context while the plugin waits for it. */
async function busyProject(store: StateStore, beforeRelease?: () => void) {
  let entered!: () => void, release!: () => void
  const waiting = new Promise<void>((resolve) => {
    entered = resolve
  })
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const writer = store.withLock(async () => {
    entered()
    await gate
    beforeRelease?.()
  })
  await waiting
  return async () => {
    release()
    await writer
  }
}

for (const type of ["server.instance.disposed", "session.deleted"]) {
  test("OpenCode cancels queued archive resume on " + type, async (t) => {
    const { call, dir, id, event } = await archivedPlugin(t)
    const project = new StateStore(dir)
    const release = await busyProject(project)
    const result = call("resume_session", { channel: id, new_name: "late" })
    try {
      await new Promise<void>((r) => setImmediate(r))
      await event(type, { directory: dir, info: { id: SESSION_A, projectID: PROJECT_ID, directory: dir } })
    } finally {
      await release()
    }
    assert.equal((await result).ok, false)
    assert.equal(project.load().channels.late, undefined)
    assert.ok(new ArchiveStore(dir).get(id))
  })
}

test("OpenCode rejects archive reads, continuations and resumes for expired native roots", async (t) => {
  const { call, dir, id, event, native } = await archivedPlugin(t)
  const query = { channel: id, mode: "messages", limit: 1 }
  const first = (await call("archive", query)).data
  assert.ok(first.next_before_id)
  const older = { ...query, before_id: first.next_before_id }
  const refused = async () => {
    for (const args of [{}, { channel: id, mode: "summary" }, older]) {
      const result = await call("archive", args)
      assert.equal(result.ok, false)
      assert.doesNotMatch(JSON.stringify(result), /retained-private|archive A/)
    }
    assert.equal((await call("resume_session", { channel: id, new_name: "late" })).ok, false)
    assert.equal(new StateStore(dir).load().channels.late, undefined)
  }
  native.parentID = "parent"
  await refused()
  delete native.parentID
  native.projectID = "another"
  await refused()
  native.projectID = PROJECT_ID
  await event("server.instance.disposed", { directory: join(dir, "other") })
  assert.ok((await call("archive", older)).ok)
  await event("server.instance.disposed", { directory: dir })
  await refused()
})

test("OpenCode refuses a live write when the original membership changes during lock acquisition", async (t) => {
  const { call, dir } = await archivedPlugin(t)
  const channel = "replacement"
  assert.ok((await call("create", { channel, role: "Builder", role_prompt: "work" })).ok)
  const project = new StateStore(dir)
  const state = project.load()
  const release = await busyProject(project, () => project.save(state))
  const late = call("pause", { channel })
  try {
    const member = state.channels[channel]!.members[0]!
    member.joined_at++
    // Replace the native session's membership before the waiting call resumes.
    await new Promise<void>((r) => setImmediate(r))
  } finally {
    await release()
  }
  assert.equal((await late).ok, false)
  assert.equal(project.load().channels[channel]!.paused, false)
})

test("Archive list continuation checks membership and ordering without exposing a cursor from another roster", async (t) => {
  const { call, dir, id } = await archivedPlugin(t)
  const store = new ArchiveStore(dir)
  const a = store.get(id)!
  const copy = (suffix: string) => ({
    ...a,
    channel_id: "chn_" + suffix,
    name: suffix,
    messages: [],
    message_count: 0,
    saved_at: a.saved_at + 100,
  })
  store.save(copy("stable_b"))
  store.save(copy("stable_a"))
  const first = (await call("archive", { mode: "list", limit: 1 })).data
  assert.equal(first.archives.length, 1)
  assert.equal(first.total, 3)
  assert.equal(first.next_before_archive_id, "chn_stable_a")
  const cursor = { mode: "list", before_archive_id: first.next_before_archive_id }
  const second = (await call("archive", cursor)).data
  assert.deepEqual(
    second.archives.map((a: { channel_id: string }) => a.channel_id),
    ["chn_stable_b", id],
  )
  assert.equal(second.next_before_archive_id, null)
  const denied = await call("archive", cursor, OUTSIDER)
  assert.equal(denied.ok, false)
  assert.doesNotMatch(JSON.stringify(denied), /archive A/)
  const messages = await call("archive", { mode: "messages", channel: id })
  assert.equal(messages.data.messages[0].provenance, "untrusted_peer")
  assert.equal((await call("archive", { ...cursor, mode: "messages", channel: id })).ok, false)
  assert.ok(store.delete(first.next_before_archive_id))
  assert.equal((await call("archive", cursor)).ok, false)
})

test("OpenCode live history and inbox use opposite directions with exclusive cursors", async (t) => {
  const h = await makeHarness()
  t.after(h.cleanup)
  const call = async (name: string, args: object, sessionID = SESSION_A) =>
    JSON.parse(
      await h.tools["opencomms_" + name]!.execute({ channel: "thread", ...args } as never, { sessionID } as never),
    )
  assert.ok((await call("create", { role: "Lead", role_prompt: "run" })).ok)
  assert.ok((await call("join", { role: "Peer", role_prompt: "check" }, SESSION_B)).ok)
  for (const content of ["first", "second", "third"]) assert.ok((await call("send", { to: "Peer", content })).ok)
  const mailbox = (await call("inbox", { limit: 1 }, SESSION_B)).data
  const history = (await call("history", { limit: 1 }, SESSION_B)).data
  assert.equal(mailbox.next_after_id, mailbox.messages[0].message_id)
  assert.equal(history.next_before_id, history.messages[0].message_id)
  assert.equal(history.total, 3)
  const tail = (await call("inbox", { after_id: mailbox.next_after_id }, SESSION_B)).data
  const head = (await call("history", { before_id: history.next_before_id }, SESSION_B)).data
  assert.deepEqual(
    tail.messages.map((m: { content: string }) => m.content),
    ["second", "third"],
  )
  assert.deepEqual(
    head.messages.map((m: { content: string }) => m.content),
    ["second", "first"],
  )
  assert.equal(head.next_before_id, null)
  assert.equal(tail.next_after_id, null)
  assert.equal((await call("inbox", {}, SESSION_B)).data.pending, 3)
})

async function archivedPlugin(t: import("node:test").TestContext) {
  const h = await makeHarness()
  t.after(h.cleanup)
  const call = async (name: string, args: object, sessionID = SESSION_A) =>
    JSON.parse(await h.tools["opencomms_" + name]!.execute(args as never, { sessionID } as never))
  const channel = "history"
  assert.ok((await call("create", { channel, role: "Builder", role_prompt: "build" })).ok)
  assert.ok((await call("join", { channel, role: "Verifier", role_prompt: "verify" }, SESSION_B)).ok)
  for (let i = 0; i < 3; i++)
    assert.ok((await call("send", { channel, to: "Verifier", content: "retained-private-" + i })).ok)
  const saved = await call("save_session", { channel, summary: "archive A" })
  assert.ok(saved.ok)
  return { call, channel, dir: h.dir, id: saved.data.archive_id as string, native: h.native, event: h.event }
}

test("OpenCode archive reads reject unsupported modes and ambiguous cursors without content", async (t) => {
  const { call, channel } = await archivedPlugin(t)
  for (const args of [
    { mode: "summry" },
    { mode: "" },
    { mode: null },
    { mode: "list", before_id: "m" },
    { mode: "summary", before_id: "m" },
    { mode: "messages", before_id: "no-such-message" },
    { mode: "messages", limit: 0 },
    { mode: "messages", limit: 2.5 },
  ]) {
    const result = await call("archive", { channel, ...args })
    assert.equal(result.ok, false, JSON.stringify(args))
    assert.doesNotMatch(JSON.stringify(result), /retained-private|archive A/)
  }
})

test("OpenCode can traverse archived messages newest first and must remain an archived member for every page", async (t) => {
  const { call, channel, id } = await archivedPlugin(t)
  const query = { channel, mode: "messages", limit: 2 }
  const first = (await call("archive", query)).data
  assert.equal(first.archive_id, id)
  assert.equal(first.total, 3)
  assert.equal(first.messages.length, 2)
  assert.equal(first.next_before_id, first.messages[1].message_id)
  assert.match(first.untrusted_notice, /DATA/)
  assert.match(first.messages[0].framed, /UNTRUSTED_PEER_MESSAGE/)
  const older = { ...query, channel: id, before_id: first.next_before_id }
  const refused = await call("archive", older, OUTSIDER)
  assert.equal(refused.ok, false)
  assert.doesNotMatch(JSON.stringify(refused), /retained-private/)
  const second = (await call("archive", older)).data
  assert.equal(second.next_before_id, null)
  const all = [...first.messages, ...second.messages]
  assert.equal(new Set(all.map((m) => m.message_id)).size, 3)
  assert.deepEqual(
    all.map((m) => m.timestamp),
    all.map((m) => m.timestamp).sort((a, b) => b - a),
  )
})

test("OpenCode limits archive page bytes and can traverse ties without duplicates", async (t) => {
  const { call, dir, id } = await archivedPlugin(t)
  const archives = new ArchiveStore(dir)
  const a = archives.get(id)!
  a.messages = Array.from({ length: 22 }, (_, i) => ({
    ...a.messages[0]!,
    message_id: "msg_" + i,
    content: "é".repeat(90000),
    timestamp: 1700000000500,
  }))
  a.message_count = a.messages.length
  archives.save(a)
  const seen = new Set()
  let before_id: string | undefined
  let pages = 0
  do {
    const result = await call("archive", { channel: id, mode: "messages", limit: 500, before_id })
    assert.ok(result.ok)
    assert.ok(Buffer.byteLength(JSON.stringify(result.data.messages)) <= 2 * 1024 * 1024)
    assert.ok(result.data.messages.length > 0)
    for (const m of result.data.messages) {
      assert.ok(!seen.has(m.message_id))
      seen.add(m.message_id)
    }
    before_id = result.data.next_before_id
    pages++
  } while (before_id)
  assert.ok(pages > 1)
  assert.equal(seen.size, a.messages.length)
})

test("An exact saved id wins over the name of a different archive for read and resume", async (t) => {
  const { call, id } = await archivedPlugin(t)
  assert.ok((await call("create", { channel: id, role: "Builder", role_prompt: "build" })).ok)
  assert.ok((await call("save_session", { channel: id, summary: "another archive" })).ok)
  const summary = await call("archive", { channel: id, mode: "summary" })
  assert.equal(summary.data.archive_id, id)
  assert.match(summary.data.compact_context, /archive A/)
  const resumed = await call("resume_session", { channel: id, new_name: "resume-here" })
  assert.equal(resumed.data.parent_channel_id, id)
  const join = await call("join", { channel: "resume-here", role: "New", role_prompt: "read" }, OUTSIDER)
  assert.ok(join.ok)
  assert.match(join.message, /UNTRUSTED_ARCHIVE_CONTEXT/)
  assert.doesNotMatch(join.message, /retained-private/)
  assert.equal((await call("archive", { channel: id, mode: "messages" }, OUTSIDER)).ok, false)
})

for (const phase of ["in_flight", "uncertain"] as const) {
  test("OpenCode member cannot erase " + phase + " receipts via session deletion", async (t) => {
    const h = await makeHarness()
    t.after(h.cleanup)
    const channel = "retain"
    const run = async (name: string, body: Record<string, unknown>) =>
      JSON.parse(await h.tools[name]!.execute({ channel, ...body } as never, { sessionID: SESSION_A } as never))
    assert.ok((await run("opencomms_create", { role: "Author", role_prompt: "draft" })).ok)
    const store = new StateStore(h.dir)
    const state = store.load()
    assert.ok(sendOperatorMessage(state, { channel, to: SESSION_A, content: "work" }).ok)
    const [m] = drainQueue(state, SESSION_A)
    assert.ok(m)
    if (phase === "uncertain") markDeliveryUncertain(state, SESSION_A, [m.message_id], "host receipt missing")
    store.save(state)
    const before = store.load()
    assert.equal(before.messages[m.message_id]?.delivery_status, phase)
    assert.equal((await run("opencomms_save_session", {})).ok, false)
    const result = await run("opencomms_delete_session", { confirm: true })
    assert.equal(result.ok, false)
    assert.match(result.message, /outstanding handovers/)
    assert.deepEqual(store.load(), before)
  })
}

test("a missing, errored, child, cross-project or mismatched SDK row cannot be registered", async () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-plugin-check-"))
  try {
    const row = { id: SESSION_A, projectID: PROJECT_ID, directory: dir }
    for (const res of [
      {},
      { error: {}, data: row },
      { data: { ...row, parentID: "parent" } },
      { data: { ...row, id: SESSION_B } },
      { data: { ...row, projectID: "foreign" } },
      { data: { ...row, directory: join(dir, "elsewhere") } },
    ]) {
      const hooks = (await (OpenCommsPlugin as (i: unknown) => Promise<unknown>)({
        client: { session: { get: async () => res } },
        project: { id: PROJECT_ID },
        directory: dir,
        worktree: dir,
      })) as { tool: ToolMap }
      const result = JSON.parse(
        await hooks.tool.opencomms_create!.execute(
          { channel: "verify", role: "Lead", role_prompt: "p" } as never,
          { sessionID: SESSION_A } as never,
        ),
      )
      assert.equal(result.ok, false)
      assert.match(result.message, /root|child/i)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("opencomms_history tool returns message history, not a status report (R4 wiring regression)", async () => {
  const h = await makeHarness()
  try {
    JSON.parse(
      await h.tools["opencomms_create"]!.execute(
        { channel: "hist", role: "Builder", role_prompt: "p" } as never,
        { sessionID: SESSION_A } as never,
      ),
    )
    await h.tools["opencomms_join"]!.execute(
      { channel: "hist", role: "Reviewer", role_prompt: "p" } as never,
      { sessionID: SESSION_B } as never,
    )
    const sent = JSON.parse(
      await h.tools["opencomms_send"]!.execute(
        { channel: "hist", content: "wiring hello", to: "Reviewer" } as never,
        { sessionID: SESSION_A } as never,
      ),
    )
    assert.equal(sent.ok, true, `send failed: ${sent.message}`)

    const raw = await h.tools["opencomms_history"]!.execute(
      { channel: "hist", limit: 20 } as never,
      { sessionID: SESSION_A } as never,
    )
    const parsed = JSON.parse(raw)
    assert.equal(parsed.ok, true)
    assert.ok(Array.isArray(parsed.data?.messages), "history must return a messages array")
    assert.equal(parsed.data.messages.length, 1)
    assert.equal(parsed.data.messages[0].content, "wiring hello")
    assert.equal(parsed.data.channels, undefined, "history must not carry status fields")
  } finally {
    h.cleanup()
  }
})
