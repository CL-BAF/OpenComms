/** Local CLI safety checks. No host, network service or existing project needed. */
import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, writeFileSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { joinChannel } from "../../../src/core/engine.js"
import { StateStore } from "../../../src/core/store.js"
import { ArchiveStore } from "../../../src/core/archive.js"
import { rosterRevision } from "../../../src/orchestrator/channels.js"
import { invalidArguments } from "../../../src/cli/arguments.js"

const main = fileURLToPath(new URL("../../../src/cli/main.js", import.meta.url))
function fixture(t: TestContext) {
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), "oc-session-choice ")))
  t.after(() => rmSync(project, { recursive: true, force: true, maxRetries: 3 }))
  const store = new StateStore(project)
  const invoke = (...args: string[]) => {
    const run = spawnSync(process.execPath, [main, "--project", project, "session", ...args], {
      cwd: project,
      encoding: "utf8",
      windowsHide: true,
      timeout: 15000,
      env: { ...process.env, OPENCOMMS_NO_SPAWN: "1", OPENCOMMS_CONFIG_DIR: join(project, "config") },
    })
    assert.ifError(run.error)
    assert.equal(run.signal, null)
    return run
  }
  const json = (code: number, ...args: string[]) => {
    const run = invoke(...args, "--json")
    assert.equal(run.status, code, run.stdout + run.stderr)
    const response = JSON.parse(run.stdout)
    assert.equal(response.ok, code === 0)
    return response
  }
  const id = json(0, "create", "demo").data.channel_id
  const state = store.load()
  assert.ok(
    joinChannel(state, {
      channel: "demo",
      session_id: "work-member",
      worktree: project,
      project_id: "fixture",
      role: "Reviewer",
      role_prompt: "private-role-context",
      host: "codex",
      surface: "mcp",
      delivery_mode: "pull",
      host_session_id: "native-host",
    }).ok,
  )
  state.channels.demo!.description = "First line\nExample Bearer fixture-private"
  store.save(state)
  return { store, id, json, invoke, project }
}

test("session inspection provides a routing member, separate native identity and current roster without prompts", (t) => {
  const { json, id, store, invoke } = fixture(t)
  const ch = store.load().channels.demo!
  const before = readFileSync(store.file)
  const detail = json(0, "get", "--channel-id", id, "demo").data
  assert.equal(detail.channel_id, id)
  assert.equal(detail.roster_revision, rosterRevision(ch))
  assert.equal(detail.lifecycle, "active")
  assert.equal(detail.members.length, 1)
  assert.equal(detail.members[0].member_id, "work-member")
  assert.equal(detail.members[0].host_session_id, "native-host")
  assert.equal(detail.members[0].stale, false)
  assert.doesNotMatch(JSON.stringify(detail), /private-role-context|fixture-private/)
  const list = json(0, "list").data
  assert.equal(list.live[0].roster_revision, detail.roster_revision)
  assert.deepEqual(list.saved, [])
  assert.deepEqual(json(0).data, list)
  assert.doesNotMatch(invoke("get", "demo").stdout, /fixture-private|\nExample/)
  assert.deepEqual(before, readFileSync(store.file))
})

test("CLI retains the reviewed channel through stale rosters, archival and name reuse", (t) => {
  const { json, id, store, project } = fixture(t)
  const old = ["--channel-id", id, "--expected-roster", json(0, "get", "demo").data.roster_revision]
  json(0, "pause", ...old, "demo")
  assert.equal(store.load().channels.demo!.paused, true)
  const state = store.load()
  state.channels.demo!.members[0]!.host_session_id = "changed"
  store.save(state)
  for (const args of [
    ["unpause", "demo"],
    ["save", "--summary", "stale", "demo"],
    ["delete", "demo", "--confirm"],
  ]) {
    assert.match(json(1, ...args, ...old).message, /roster changed/i)
    assert.equal(store.load().channels.demo!.paused, true)
  }
  const latest = ["--channel-id", id, "--expected-roster", json(0, "get", "demo").data.roster_revision]
  json(0, "unpause", "demo", ...latest)
  json(0, "save", ...latest, "--summary", "Manual handoff", "demo")
  const archived = json(0, "get", id, "--channel-id", id).data
  assert.equal(archived.lifecycle, "saved")
  assert.equal(archived.roster_revision, null)
  assert.equal(archived.summary, "Manual handoff")
  assert.equal(archived.messages, undefined)
  assert.equal(json(0, "list").data.saved[0].channel_id, id)
  assert.match(json(1, "delete", "demo", ...latest, "--confirm").message, /lifecycle changed/i)
  const next = json(0, "create", "demo").data.channel_id
  assert.notEqual(id, next)
  assert.equal(json(0, "get", " DEMO ").data.channel_id, next)
  assert.match(json(1, "delete", " demo ", "--channel-id", id, "--confirm").message, /identity changed/i)
  assert.match(json(1, "get", "demo", "--channel-id", id).message, /identity changed/i)
  assert.match(json(1, "pause", "demo", ...latest).message, /identity changed/i)
  json(0, "resume", id, "--as", "resumed", "--channel-id", id)
  assert.equal(store.load().channels.resumed!.parent_channel_id, id)
  json(0, "delete", id, "--channel-id", id, "--lifecycle", "saved", "--confirm")
  assert.equal(new ArchiveStore(project).get(id), null)
  assert.equal(store.load().channels.demo!.id, next)
})

test("invalid selectors stop before any mutation and session JSON errors remain parseable", (t) => {
  const { json, id, store } = fixture(t)
  const before = readFileSync(store.file)
  for (const args of [
    ["pause", "demo", "--expected-roster", "a".repeat(64)],
    ["save", "--channel-id", id, "demo", "--expected-roster", "bad"],
    ["delete", "demo", "--channel-id", id, "--lifecycle", "bogus", "--confirm"],
    ["delete", "demo", "--lifecycle", "saved", "--confirm"],
    ["delete", "demo", "--lifecycle", "saved", "--channel-id", id, "--expected-roster", "b".repeat(64), "--confirm"],
    ["create", "other", "--max-hops", "0x10"],
    ["unpause", "demo", "--channel-id", "constructor"],
    ["get", "demo", "--channel-id", id, "--channel-id", id],
  ])
    json(2, ...args)
  assert.equal(invalidArguments(["session", "save", "--summary", "--confirm", "demo"]) !== undefined, true)
  assert.deepEqual(before, readFileSync(store.file))
  assert.match(json(1, "get", "not-here").message, /no live or archived/i)
})

test("project option never supplies or displaces a required value", (t) => {
  const { invoke, store, project } = fixture(t)
  const before = readFileSync(store.file)
  const run = spawnSync(
    process.execPath,
    [main, "session", "save", "--summary", "--project", project, "alpha", "demo", "--json"],
    { cwd: project, encoding: "utf8", windowsHide: true, timeout: 15000 },
  )
  assert.equal(run.status, 2, run.stdout)
  assert.match(JSON.parse(run.stdout).message, /summary/)
  assert.deepEqual(before, readFileSync(store.file))
  assert.equal(invoke("list").status, 0)
})

test("CLI separates inactive retained records from live channels and real archives", (t) => {
  const { json, store } = fixture(t)
  const state = store.load()
  state.channels.demo!.lifecycle = "deleted"
  store.save(state)
  const { live, saved, inactive } = json(0, "list").data
  assert.deepEqual(live, [])
  assert.deepEqual(saved, [])
  assert.equal(inactive[0].lifecycle, "deleted")
  assert.equal(json(0, "get", "demo").data.roster_revision, null)
})

test("unknown lifecycle cannot reactivate mail while absent legacy lifecycle still loads", (t) => {
  const { store } = fixture(t)
  const s = JSON.parse(readFileSync(store.file, "utf8"))
  delete s.channels.demo.lifecycle
  writeFileSync(store.file, JSON.stringify(s))
  assert.equal(store.load().channels.demo!.lifecycle, "active")
  s.channels.demo.lifecycle = "unrecognized"
  const damaged = JSON.stringify(s)
  writeFileSync(store.file, damaged)
  assert.equal(store.load().recovery_required, true)
  assert.equal(readFileSync(store.file, "utf8"), damaged)
})
