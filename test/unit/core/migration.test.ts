/** One-time migration preserves legacy data and rejects tampered state. */

import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs, { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { StateStore, emptyState } from "../../../src/core/store.js"
import { MIGRATION_MARKER } from "../../../src/core/types.js"
import { createSessionAsOperator, joinChannel } from "../../../src/core/engine.js"

function tmpProject(): string {
  return mkdtempSync(join(tmpdir(), "oc-migrate-"))
}

/** A realistic v1 fixture: live channel, members, queue, timer, message. */
function v1Fixture(): Record<string, any> {
  const now = Date.now() - 60_000
  return {
    schema_version: 1,
    channels: {
      "feat-x": {
        id: "chn_test123",
        name: "feat-x",
        project_id: "proj1",
        worktree: "C:\\repo",
        created_at: now,
        paused: false,
        paused_at: null,
        members: [
          {
            session_id: "sess_v1_a",
            role: "Builder",
            role_prompt: "build things",
            joined_at: now,
            stale: false,
            stale_at: null,
          },
          {
            session_id: "sess_v1_b",
            role: "Reviewer",
            role_prompt: "review things",
            joined_at: now,
            stale: false,
            stale_at: null,
          },
        ],
        max_members: 8,
        rate: { window_start: now, count: 3 },
        cooldown_until: { sess_v1_b: now + 1000 },
        seen_content: { "sess_v1_a:abc": now },
        processed_correlations: ["cor_1"],
        max_hops: 4,
        rate_limit: 20,
        delivery_cooldown_ms: 1000,
        stale_event_ms: 300_000,
        timer: {
          active_member_id: "sess_v1_a",
          segment_started_at: now,
          elapsed_ms: { sess_v1_a: 5000 },
          limit_ms: 60_000,
          limit_member_id: null,
        },
      },
    },
    messages: {
      ocm_1: {
        message_id: "ocm_1",
        channel_id: "chn_test123",
        sender_session_id: "sess_v1_a",
        sender_role: "Builder",
        recipient_session_id: "sess_v1_b",
        recipient_role: "Reviewer",
        timestamp: now,
        message_type: "manual",
        content: "hello from v1",
        reply_to: null,
        hop_count: 0,
        delivery_status: "pending",
        correlation_id: "cor_1",
        delivered_at: null,
        attempts: 0,
      },
    },
    queues: { sess_v1_b: ["ocm_1"] },
    delivered_to: {},
    errors: [],
  }
}

test("v1 state migrates to v2 on first load: members enriched, queues/messages preserved", () => {
  const dir = tmpProject()
  try {
    mkdirSync(join(dir, ".opencode-comms"), { recursive: true })
    writeFileSync(join(dir, ".opencode-comms", "state.json"), JSON.stringify(v1Fixture()), "utf8")

    const store = new StateStore(dir)
    const state = store.load()

    assert.equal(state.schema_version, 2)
    assert.ok(state.errors.some((e: { message: string }) => e.message.includes("Migrated")))

    const channel = state.channels["feat-x"]
    assert.ok(channel, "channel preserved")
    assert.equal(channel.members.length, 2)
    const first = channel.members[0]!
    assert.equal(first.session_id, "sess_v1_a")
    assert.equal(first.role, "Builder")
    assert.equal(first.host, "opencode-comms")
    assert.equal(first.surface, "cli")
    assert.equal(first.delivery_mode, "push")
    assert.deepEqual(first.stale_policy, { mode: "window", window_ms: 300_000 })
    assert.deepEqual(state.queues["sess_v1_b"], ["ocm_1"])
    assert.equal(state.messages["ocm_1"]?.content, "hello from v1")
    assert.equal(channel.timer.active_member_id, "sess_v1_a")
    assert.equal(channel.timer.elapsed_ms["sess_v1_a"], 5000)
    assert.ok(existsSync(join(dir, ".opencomms", "state.v1.bak.json")))
    assert.ok(existsSync(join(dir, ".opencomms", MIGRATION_MARKER)))
    assert.ok(existsSync(join(dir, ".opencode-comms", "state.json")))
    assert.equal(JSON.parse(readFileSync(join(dir, ".opencode-comms", "state.json"), "utf8")).schema_version, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("an interrupted marker write cannot resurrect an imported and later emptied project", () => {
  const dir = tmpProject()
  try {
    mkdirSync(join(dir, ".opencode-comms"))
    writeFileSync(join(dir, ".opencode-comms", "state.json"), JSON.stringify(v1Fixture()))
    const store = new StateStore(dir)
    const live = store.load()
    assert.equal(live.migrated_from_v1, true)
    const marker = join(dir, ".opencomms", MIGRATION_MARKER)
    rmSync(marker)
    Object.assign(live, emptyState())
    store.save(live)
    const reloaded = store.load()
    assert.deepEqual(reloaded.channels, {})
    assert.deepEqual(reloaded.messages, {})
    assert.ok(existsSync(marker))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("second load does NOT re-migrate (marker discipline)", () => {
  const dir = tmpProject()
  try {
    mkdirSync(join(dir, ".opencode-comms"), { recursive: true })
    writeFileSync(join(dir, ".opencode-comms", "state.json"), JSON.stringify(v1Fixture()), "utf8")

    const first = new StateStore(dir).load()
    assert.equal(first.schema_version, 2)
    const noticeCount1 = first.errors.filter((e: { message: string }) => e.message.includes("Migrated")).length
    assert.equal(noticeCount1, 1)

    const second = new StateStore(dir).load()
    assert.equal(second.schema_version, 2)
    assert.equal(second.errors.filter((e: { message: string }) => e.message.includes("Migrated")).length, noticeCount1)
    assert.equal(second.channels["feat-x"]!.members[0]!.joined_at, first.channels["feat-x"]!.members[0]!.joined_at)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("legacy state recovers over an empty GUI placeholder with the same channel name", () => {
  const dir = tmpProject()
  try {
    mkdirSync(join(dir, ".opencode-comms"), { recursive: true })
    writeFileSync(join(dir, ".opencode-comms", "state.json"), JSON.stringify(v1Fixture()), "utf8")

    // An older GUI may have created the v2 file before this migration path
    // existed. It is safe to replace only because it contains no activity.
    const placeholder = emptyState()
    const created = createSessionAsOperator(placeholder, {
      channel: "feat-x",
      project_id: "gui-local-project",
      worktree: dir,
    })
    assert.equal(created.ok, true)
    const store = new StateStore(dir)
    store.save(placeholder)

    const state = store.load()
    assert.equal(state.channels["feat-x"]!.members.length, 2)
    assert.equal(state.messages["ocm_1"]?.content, "hello from v1")
    assert.ok(state.errors.some((e) => e.message.includes("recovered over empty GUI placeholders")))
    assert.ok(existsSync(join(dir, ".opencomms", "state.v1.bak.json")))
    assert.ok(existsSync(join(dir, ".opencomms", "state.v2.empty.bak.json")))
    assert.ok(existsSync(join(dir, ".opencomms", MIGRATION_MARKER)))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

function retainedLegacy(t: TestContext) {
  const dir = fs.realpathSync.native(tmpProject())
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
  const store = new StateStore(dir)
  const marker = join(store.dir, MIGRATION_MARKER)
  const legacy = join(dir, ".opencode-comms", "state.json")
  const v1 = v1Fixture()
  v1.channels["feat-x"].worktree = dir
  const source = JSON.stringify(v1)
  mkdirSync(join(dir, ".opencode-comms"))
  writeFileSync(legacy, source)
  const state = emptyState()
  const opts = { channel: "review", worktree: dir, project_id: "fixture" }
  assert.ok(createSessionAsOperator(state, opts).ok)
  assert.ok(joinChannel(state, { ...opts, role: "Lead", role_prompt: "Fixture", session_id: "lead" }).ok)
  // v1.5.0 channel state predates project binding.
  mkdirSync(store.dir)
  const original = JSON.stringify(state)
  writeFileSync(store.file, original)
  const cli = (...args: string[]) => {
    const child = spawnSync(process.execPath, [resolve("dist/cli/main.js"), ...args, "--project", ".", "--json"], {
      cwd: dir,
      windowsHide: true,
      encoding: "utf8",
      timeout: 20_000,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        USERPROFILE: dir,
        HOME: dir,
        TEMP: dir,
        TMP: dir,
        OPENCOMMS_CONFIG_DIR: join(dir, "config"),
        OPENCOMMS_NO_SPAWN: "1",
        OPENCOMMS_NO_WIZARD: "1",
      },
    })
    assert.equal(child.error, undefined)
    assert.equal(child.status, 0, child.stderr || child.stdout)
    return JSON.parse(child.stdout)
  }
  return { store, legacy, source, original, marker, cli }
}

for (const bind of [true, false]) {
  test(`archiving the last ${bind ? "reviewed" : "unbound"} v2 channel cannot activate a dormant v1 queue`, (t) => {
    const { store, legacy, source, original, marker, cli } = retainedLegacy(t)
    const preview = cli("init", "--bind-project")
    assert.equal(preview.status, "review_required")
    assert.equal(existsSync(marker), false)
    assert.equal(readFileSync(store.file, "utf8"), original)
    if (bind) {
      const applied = cli("init", "--bind-project", "--revision", preview.revision, "--confirm")
      assert.equal(applied.changed, true)
      assert.equal(readFileSync(join(store.dir, applied.backup.file), "utf8"), original)
    }
    assert.equal(cli("session", "save", "review").ok, true)
    const archived = readFileSync(store.file, "utf8")
    const listed = cli("session", "list")
    assert.deepEqual(listed.data.live, [])
    assert.equal(listed.data.saved.length, 1)
    assert.equal(listed.data.saved[0].name, "review")
    const decision = readFileSync(marker, "utf8")
    const recorded = JSON.parse(decision)
    assert.equal(recorded.reason, "existing-v2")
    assert.ok(Number.isSafeInteger(recorded.skipped_at))
    assert.equal(recorded.migrated_at, undefined)
    const next = store.load()
    assert.deepEqual(next.channels, {})
    assert.deepEqual(next.messages, {})
    assert.deepEqual(Object.values(next.queues).flat(), [])
    assert.equal(next.project_binding !== undefined, bind)
    assert.equal(next.migrated_from_v1, undefined)
    assert.equal(readFileSync(store.file, "utf8"), archived)
    assert.equal(readFileSync(marker, "utf8"), decision)
    assert.equal(readFileSync(legacy, "utf8"), source)
    assert.equal(existsSync(join(store.dir, "state.v1.bak.json")), false)
    assert.equal(existsSync(join(store.dir, "state.v2.empty.bak.json")), false)
  })
}

test("a failed decision write blocks the transition to empty v2 and preserves both inputs", async (t) => {
  const { store, legacy, source, original, marker } = retainedLegacy(t)
  const link = fs.linkSync
  let locked = false
  const failure = t.mock.method(fs, "linkSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (to === marker) {
      locked = existsSync(join(store.dir, ".state.lock"))
      throw new Error("Fixture marker publication refused")
    }
    return link(from, to)
  })
  syncBuiltinESMExports()
  try {
    await assert.rejects(
      store.update((state) => {
        state.channels = {}
      }),
      /migration decision/i,
    )
  } finally {
    failure.mock.restore()
    syncBuiltinESMExports()
  }
  assert.equal(locked, true)
  assert.equal(existsSync(marker), false)
  assert.equal(readFileSync(store.file, "utf8"), original)
  assert.equal(readFileSync(legacy, "utf8"), source)
  assert.ok(store.load().channels.review)
  assert.equal(JSON.parse(readFileSync(marker, "utf8")).reason, "existing-v2")
})

test("tampered legacy state is never migrated; starts empty with recorded reason", () => {
  const dir = tmpProject()
  try {
    mkdirSync(join(dir, ".opencode-comms"), { recursive: true })
    const bad = v1Fixture()
    bad.channels["feat-x"].members = undefined as never
    writeFileSync(join(dir, ".opencode-comms", "state.json"), JSON.stringify(bad), "utf8")

    const state = new StateStore(dir).load()
    assert.equal(Object.keys(state.channels).length, 0)
    assert.ok(state.errors.some((e: { message: string }) => e.message.includes("Legacy state rejected")))
    assert.ok(existsSync(join(dir, ".opencode-comms", "state.json")))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("no legacy dir: plain empty state, no migration noise", () => {
  const dir = tmpProject()
  try {
    const store = new StateStore(dir)
    const state = store.load()
    assert.equal(state.schema_version, 2)
    assert.equal(Object.keys(state.channels).length, 0)
    assert.equal(state.errors.filter((e: { message: string }) => e.message.includes("Migrated")).length, 0)
    assert.equal(existsSync(store.dir), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
