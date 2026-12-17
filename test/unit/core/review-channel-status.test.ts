/** Offline operator diagnostics with active and retained channels in one project. */
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { runCli } from "../../../src/cli/main.js"
import { createChannel, setSessionPausedAsOperator, status } from "../../../src/core/engine.js"
import { StateStore } from "../../../src/core/store.js"
import type { StatusReport } from "../../../src/core/types.js"
import { setCoordination } from "../../../src/orchestrator/channels.js"
import { OrchestratorStore } from "../../../src/orchestrator/state.js"

function fixture(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "oc-channel-status-")))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const store = new StateStore(root)
  const journal = new OrchestratorStore(root, store)
  const state = store.load()
  for (const channel of ["work", "manual", "saved-work", "deleted-work"]) {
    const created = createChannel(state, {
      channel,
      session_id: "member-" + channel,
      project_id: "fixture",
      worktree: root,
      role: "Reviewer",
      role_prompt: "Private fixture prompt",
      host: "codex",
      surface: "mcp",
      delivery_mode: "pull",
      host_session_id: "native-" + channel,
    })
    assert.ok(created.ok, created.message)
  }
  assert.ok(setSessionPausedAsOperator(state, { channel: "manual", paused: true }).ok)
  state.channels["saved-work"]!.lifecycle = "saved"
  state.channels["deleted-work"]!.lifecycle = "deleted"
  store.save(state)
  const cli = (...args: string[]) => runCli([...args, "--project", root])
  return { store, journal, cli }
}

test("the emergency pause ledger includes only automatically paused active channels across restarts", async (t) => {
  const { store, journal } = fixture(t)
  const before = store.load()
  const id = before.channels.work!.id
  for (let pass = 0; pass < 2; pass++) {
    assert.ok((await setCoordination(store, journal, false)).ok)
    const stopped = store.load()
    assert.equal(stopped.coordination_stopped, true)
    assert.equal(stopped.channels.work!.paused, true)
    assert.deepEqual(stopped.emergency_pause_ids, [id])
    assert.deepEqual(journal.load().coordination, {
      stopped: true,
      paused_ids: [id],
      emergency_paused_channels: ["work"],
    })
    for (const key of ["manual", "saved-work", "deleted-work"]) {
      assert.deepEqual(stopped.channels[key], before.channels[key])
    }
  }
  const reopened = new StateStore(store.projectDir)
  assert.ok((await setCoordination(reopened, new OrchestratorStore(store.projectDir, reopened), true)).ok)
  const resumed = reopened.load()
  assert.equal(resumed.coordination_stopped, false)
  assert.deepEqual(resumed.emergency_pause_ids, [])
  assert.deepEqual(resumed.channels, before.channels)
})

test("a repeated emergency stop drops retained IDs from older ledgers without clearing manual pauses", async (t) => {
  const { store, journal } = fixture(t)
  const state = store.load()
  const saved = state.channels["saved-work"]!
  saved.paused = true
  saved.paused_at = Date.now()
  state.coordination_stopped = true
  state.emergency_pause_ids = [saved.id]
  store.save(state)
  assert.ok((await setCoordination(store, journal, false)).ok)
  assert.deepEqual(store.load().emergency_pause_ids, [state.channels.work!.id])
  assert.deepEqual(journal.load().coordination?.emergency_paused_channels, ["work"])
  assert.ok((await setCoordination(store, journal, true)).ok)
  assert.deepEqual(store.load().channels["saved-work"], saved)
  assert.equal(store.load().channels.manual!.paused, true)
})

test("status reports lifecycle while preserving member scope and existing visibility rules", (t) => {
  const { store } = fixture(t)
  const state = store.load()
  const scoped = status(state, { session_id: "member-saved-work" }).data as StatusReport
  assert.deepEqual(
    scoped.channels.map((c) => [c.name, c.lifecycle]),
    [["saved-work", "saved"]],
  )
  assert.deepEqual(scoped.errors, [])
  assert.deepEqual((status(state, { session_id: "outsider", channel: "saved-work" }).data as StatusReport).channels, [])
  const full = status(state, {}).data as StatusReport
  assert.deepEqual(
    full.channels.map((c) => c.lifecycle),
    ["active", "active", "saved", "deleted"],
  )
  assert.doesNotMatch(JSON.stringify(full), /Private fixture prompt|native-work/)
})

test("legacy CLI labels retained rosters and accepts normalized member lookups without writing state", (t) => {
  const { store, cli } = fixture(t)
  const before = readFileSync(store.file)
  const live = cli("members", " WoRk ")
  assert.equal(live.code, 0)
  assert.equal(live.output, cli("members", "work").output)
  assert.match(live.output, /^Reviewer: host=codex surface=mcp delivery=pull$/)
  const all = cli("channels")
  const summary = cli("status")
  assert.match(all.output, /^work \(1 members\)$/m)
  assert.match(all.output, /^manual \[paused\]/m)
  assert.match(summary.output, /manual \[PAUSED\]/)
  for (const phase of ["saved", "deleted"]) {
    const members = cli("members", " " + phase.toUpperCase() + "-WORK ")
    assert.equal(members.code, 0)
    for (const report of [summary, all, members]) {
      assert.ok(report.output.includes(phase + "-work [" + phase + ", read only]"), report.output)
      assert.doesNotMatch(report.output, /Private fixture prompt|native-work/)
    }
  }
  assert.deepEqual(readFileSync(store.file), before)
})
