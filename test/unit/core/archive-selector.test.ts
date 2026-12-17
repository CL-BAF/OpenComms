/** Deterministic operator and linked session records. No vendor process or user workspace. */
import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { documentRevision } from "../../../src/core/atomic-file.js"
import { ArchiveStore } from "../../../src/core/archive.js"
import { joinChannel } from "../../../src/core/engine.js"
import { StateStore } from "../../../src/core/store.js"
import { startGuiServer } from "../../../src/gui/server.js"
import type { ApiResult } from "../../../src/orchestrator/api.js"
import { dispatchBridgeCommand } from "../../../src/orchestrator/bridge.js"
import { channelOperations, rosterRevision } from "../../../src/orchestrator/channels.js"
import { OrchestratorStore } from "../../../src/orchestrator/state.js"
import type { Call } from "../../../src/tui/backend.js"
import { entries, snapshot } from "../../../src/tui/data.js"

function data<T>(out: ApiResult): T {
  assert.equal(out.ok, true, out.message)
  return out.data as T
}

type Timeline = {
  total: number
  channel_id: string
  lifecycle: string
  messages: { message_id: string; content: string; reply_member_id: string | null }[]
  next_before_id: string | null
  roster_revision: string | null
}

const main = fileURLToPath(new URL("../../../src/cli/main.js", import.meta.url))

async function fixture(t: TestContext, reuseName = false) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "oc archive selector ")))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }))
  const store = new StateStore(dir)
  const archives = new ArchiveStore(dir)
  const ops = channelOperations(store, archives, new OrchestratorStore(dir, store))
  async function channel(name: string, member: string) {
    data(await ops.sessionCreate({ name }))
    const state = store.load()
    const bound = joinChannel(state, {
      channel: name,
      project_id: "gui-local-project",
      worktree: dir,
      role: "Reader",
      role_prompt: "Read only.",
      session_id: member,
      host: "codex",
      surface: "mcp",
      delivery_mode: "pull",
      host_session_id: "fixture-" + member,
    })
    assert.equal(bound.ok, true, bound.message)
    store.save(state)
    const c = state.channels[name]!
    return { name, channel_id: c.id, expected_lifecycle: "active", expected_roster: rosterRevision(c) }
  }
  const first = await channel("origin", "original")
  const send = (name: string, to: string, content: string) => ops.messageSend({ channel: name, to, content })
  data(await send(first.name, "original", "Older archived entry"))
  data(await send(first.name, "original", "Latest archived entry"))
  const id = data<{ archive_id: string }>(
    await ops.sessionSave({ ...first, summary: "Recorded decisions." }),
  ).archive_id
  assert.equal(id, first.channel_id)
  const active = await channel(reuseName ? first.name : id, "current")
  const queued = data<{ message_ids: string[] }>(await send(active.name, "current", "Active entry")).message_ids[0]!
  const saved = { name: id, channel_id: id, expected_lifecycle: "saved" }
  const liveIntact = () => {
    const state = store.load()
    assert.equal(state.channels[active.name]?.id, active.channel_id)
    assert.equal(state.messages[queued]?.delivery_status, "pending")
    assert.deepEqual(state.queues.current, [queued])
  }
  const cli = (expected: number, ...args: string[]) => {
    const out = spawnSync(process.execPath, [main, "session", ...args, "--project", dir, "--json"], {
      cwd: dir,
      windowsHide: true,
      timeout: 15000,
      encoding: "utf8",
      env: { ...process.env, OPENCOMMS_NO_SPAWN: "1", OPENCOMMS_CONFIG_DIR: join(dir, "profile") },
    })
    assert.ifError(out.error)
    assert.equal(out.status, expected, out.stdout + out.stderr)
    const response = JSON.parse(out.stdout)
    assert.equal(response.ok, expected === 0)
    return response
  }
  return { dir, store, archives, ops, active, saved, first, id, cli, liveIntact, send }
}

test("An ambiguous archive ID cannot remove a live channel or its pending envelopes, even on replay", async (t) => {
  const { store, archives, id, cli, liveIntact } = await fixture(t)
  const before = readFileSync(store.file)
  const remove = ["delete", id, "--channel-id", id, "--lifecycle", "saved"]
  assert.match(cli(1, "delete", id, "--confirm").message, /ambiguous|identity/i)
  cli(1, "delete", id, "--confirm", "--channel-id", id)
  cli(1, ...remove)
  assert.ok(archives.get(id))
  assert.deepEqual(readFileSync(store.file), before)
  const version = documentRevision(store.file)
  cli(0, ...remove, "--confirm")
  assert.equal(archives.get(id), null)
  assert.equal(documentRevision(store.file), version, "an archive-only deletion cannot rewrite live state")
  liveIntact()
  cli(1, ...remove, "--confirm")
  cli(1, "delete", id, "--confirm")
  cli(1, "resume", id, "--channel-id", id)
  liveIntact()
})

test("Pinned archive inspection and resume remain distinct from the current live roster", async (t) => {
  const { store, archives, id, active, cli, liveIntact } = await fixture(t)
  const saved = cli(0, "get", id, "--channel-id", id).data
  assert.equal(saved.lifecycle, "saved")
  assert.equal(saved.summary, "Recorded decisions.")
  assert.equal(saved.members[0].member_id, "original")
  const live = cli(0, "get", id, "--channel-id", active.channel_id).data
  assert.equal(live.lifecycle, "active")
  assert.equal(live.members[0].member_id, "current")
  assert.equal(live.roster_revision, active.expected_roster)
  cli(1, "resume", id, "--channel-id", active.channel_id, "--as", "wrong")
  cli(0, "resume", id, "--channel-id", id, "--as", "restored")
  const state = store.load()
  assert.equal(state.channels.wrong, undefined)
  assert.equal(state.channels.restored?.parent_channel_id, id)
  assert.deepEqual(state.channels.restored?.members, [])
  assert.equal(archives.get(id)?.message_count, 2)
  liveIntact()
})

test("An active delete needs its original roster and cannot remove the matching saved archive", async (t) => {
  const { ops, store, archives, id, active, saved, liveIntact } = await fixture(t)
  const guard = { ...active, confirm: true }
  for (const args of [
    { ...guard, expected_roster: "0".repeat(64) },
    { ...guard, channel_id: id },
    { ...guard, expected_lifecycle: "saved" },
    { ...saved, confirm: false },
    { ...saved, confirm: true, expected_roster: active.expected_roster },
  ])
    assert.equal((await ops.sessionDelete(args)).ok, false)
  liveIntact()
  data(await ops.sessionDelete(guard))
  assert.equal(store.load().channels[active.name], undefined)
  assert.equal((await ops.sessionDelete(guard)).ok, false)
  assert.equal(archives.get(id)?.message_count, 2)
  data(await ops.sessionResume({ ...saved, new_name: "again" }))
  assert.equal(store.load().channels.again?.parent_channel_id, id)
})

test("Reusing an ordinary name cannot rebind stale pins or silently choose a delete target", async (t) => {
  const { ops, active, id, first, saved, archives, liveIntact } = await fixture(t, true)
  assert.equal(ops.messagesList(first).ok, false)
  assert.equal((await ops.sessionResume({ ...first, expected_lifecycle: "saved", new_name: "wrong" })).ok, false)
  assert.equal((await ops.sessionDelete({ name: first.name, confirm: true })).ok, false)
  assert.equal((await ops.sessionDelete({ ...first, confirm: true })).ok, false)
  assert.equal(data<Timeline>(ops.messagesList(saved)).channel_id, id)
  assert.equal(data<Timeline>(ops.messagesList(active)).channel_id, active.channel_id)
  liveIntact()
  data(await ops.sessionDelete({ ...active, confirm: true }))
  assert.ok(archives.get(id))
})

test("A deleted archive ID cannot select a newer archive named after it", async (t) => {
  const { ops, archives, id, saved, active, store } = await fixture(t)
  const other = data<{ archive_id: string }>(await ops.sessionSave({ ...active, summary: "Later alias" })).archive_id
  assert.notEqual(other, id)
  assert.equal((await ops.sessionDelete({ name: id, confirm: true })).ok, false)
  assert.equal(data<Timeline>(ops.messagesList({ name: id })).channel_id, id)
  data(await ops.sessionDelete({ ...saved, confirm: true }))
  assert.equal(archives.get(id), null)
  for (const args of [{ name: id }, saved]) {
    assert.equal((await ops.sessionResume({ ...args, new_name: "wrong" })).ok, false)
    assert.equal((await ops.sessionDelete({ ...args, confirm: true })).ok, false)
  }
  assert.equal(store.load().channels.wrong, undefined)
  assert.equal(archives.get(other)?.message_count, 1)
  data(await ops.sessionResume({ name: other, channel_id: other, expected_lifecycle: "saved", new_name: "valid" }))
  assert.equal(store.load().channels.valid?.parent_channel_id, other)
})

test("Legacy archive keys also remain protected against a repeated bare delete", async (t) => {
  const { ops, archives, id, store } = await fixture(t)
  const legacy = "chn_old_key"
  const original = archives.get(id)!
  archives.save({ ...original, channel_id: legacy, name: "legacy", messages: [], message_count: 0 })
  data(await ops.sessionCreate({ name: legacy }))
  const fresh = store.load().channels[legacy]!.id
  const pinned = { name: legacy, channel_id: legacy, expected_lifecycle: "saved", confirm: true }
  assert.equal((await ops.sessionDelete({ name: legacy, confirm: true })).ok, false)
  data(await ops.sessionDelete(pinned))
  assert.equal(archives.get(legacy), null)
  assert.equal((await ops.sessionDelete({ name: legacy, confirm: true })).ok, false)
  assert.equal(store.load().channels[legacy]?.id, fresh)
  data(await ops.sessionDelete({ name: legacy, channel_id: fresh, expected_lifecycle: "active", confirm: true }))
  assert.equal(store.load().channels[legacy], undefined)
})

test("Two archived lifetimes require an explicit delete target and preserve ordinary unique name usage", async (t) => {
  const { ops, active, first, archives, id } = await fixture(t, true)
  const second = data<{ archive_id: string }>(await ops.sessionSave({ ...active, summary: "Later reuse" })).archive_id
  assert.equal((await ops.sessionDelete({ name: first.name, confirm: true })).ok, false)
  assert.ok(archives.get(id))
  assert.ok(archives.get(second))
  data(await ops.sessionDelete({ name: second, channel_id: second, expected_lifecycle: "saved", confirm: true }))
  assert.equal(archives.get(second), null)
  data(await ops.sessionDelete({ name: first.name, confirm: true }))
  assert.equal(archives.get(id), null)
})

test("Authenticated browser, bridge and TUI keep pages on a pinned archive through a live name collision", async (t) => {
  const { dir, id, active, saved, archives, ops, liveIntact, send } = await fixture(t)
  const previous = process.env.OPENCOMMS_CONFIG_DIR
  process.env.OPENCOMMS_CONFIG_DIR = join(dir, "profile")
  try {
    const handle = await startGuiServer({ projectDir: dir, hostname: "127.0.0.1", port: 0 })
    try {
      const deps = handle.bridgeDeps()!
      let n = 0
      const invoke: Call = (cmd, args = {}) =>
        dispatchBridgeCommand(
          deps,
          { cmd, id: "archive-" + ++n, args: { ...args, __workspace_epoch: deps.projectEpoch } },
          "tui",
        )
      const read = async (path: string) => {
        const res = await fetch("http://127.0.0.1:" + handle.port + "/api/sessions/" + id + path, {
          headers: {
            Authorization: "Bearer " + handle.token,
            "X-OpenComms-Project": deps.projectEpoch!,
          },
        })
        const response = (await res.json()) as ApiResult
        assert.equal(res.status, 200, response.message)
        return response
      }
      const detail = data<{ lifecycle: string; agents: { session_id: string }[]; messages?: unknown }>(
        await read("/members?channel_id=" + id),
      )
      assert.equal(detail.lifecycle, "saved")
      assert.equal(detail.agents[0]?.session_id, "original")
      assert.equal(detail.messages, undefined)
      const current = data<{ lifecycle: string; channel_id: string }>(await invoke("session_detail", active))
      assert.equal(current.lifecycle, "active")
      assert.equal(current.channel_id, active.channel_id)
      const first = data<Timeline>(await read("/messages?limit=1&channel_id=" + id))
      assert.equal(first.messages[0]?.content, "Latest archived entry")
      assert.equal(first.messages[0]?.reply_member_id, null)
      assert.equal(first.roster_revision, null)
      assert.equal(first.next_before_id, first.messages[0]?.message_id)
      liveIntact()
      data(await send(id, "current", "Later active entry"))
      const selected = await snapshot(invoke, {
        view: "Channels",
        timeline: "origin",
        archived: true,
        channelId: id,
        search: "",
        pages: [first.next_before_id!],
      })
      assert.deepEqual(selected.issues, [])
      assert.equal(selected.messages_list?.lifecycle, "saved")
      assert.deepEqual(
        entries(selected.messages_list?.messages).map((m) => m.content),
        ["Older archived entry"],
      )
      assert.equal(selected.messages_list?.next_before_id, null)
      const livePage = data<Timeline>(await read("/messages?channel_id=" + active.channel_id))
      assert.equal(livePage.lifecycle, "active")
      assert.deepEqual(
        livePage.messages.map((m) => m.content),
        ["Active entry", "Later active entry"],
      )
      assert.equal(ops.messagesList({ ...active, before_id: first.next_before_id }).ok, false)
      data(await invoke("session_resume", { ...saved, new_name: "bridge-resumed" }))
      assert.equal((await invoke("session_delete", { name: id, confirm: true })).ok, false)
      data(await invoke("session_delete", { ...saved, confirm: true }))
      assert.equal(archives.get(id), null)
      assert.equal((await invoke("messages_list", { ...saved, before_id: first.next_before_id })).ok, false)
      assert.equal((await invoke("session_detail", saved)).ok, false)
      assert.equal(data<Timeline>(await invoke("messages_list", active)).total, 2)
    } finally {
      await handle.close()
    }
  } finally {
    if (previous === undefined) delete process.env.OPENCOMMS_CONFIG_DIR
    else process.env.OPENCOMMS_CONFIG_DIR = previous
  }
})
