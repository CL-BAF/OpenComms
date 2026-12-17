import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { onboardingCommand } from "../../../src/cli/onboarding.js"
import {
  createChannel,
  createSessionAsOperator,
  drainQueue,
  joinChannel,
  markDeliveryUncertain,
  sendMessage,
} from "../../../src/core/engine.js"
import { diagnosticExport } from "../../../src/core/diagnostics.js"
import { StateStore } from "../../../src/core/store.js"
import { newAgentId, OrchestratorStore } from "../../../src/orchestrator/state.js"

function setup(t: TestContext) {
  const parent = realpathSync.native(tmpdir())
  const dir = mkdtempSync(join(parent, "oc-restore-"))
  t.after(() => {
    assert.equal(dirname(realpathSync.native(dir)), parent)
    assert.ok(basename(dir).startsWith("oc-restore-"))
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const state = new StateStore(dir)
  const orchestrator = new OrchestratorStore(dir)
  const backup = (...args: string[]) => onboardingCommand("backup", ["--json", ...args], dir)
  const restore = (store: string, file: string, ...args: string[]) =>
    onboardingCommand("restore", ["--json", "--store", store, "--file", file, ...args], dir)
  return { dir, state, orchestrator, backup, restore }
}
const sensitive = "private-fixture-data-do-not-export"

test("a handover staged while restore waits for the lease prevents replacing its history", async (t) => {
  const { dir, state, backup, restore } = setup(t)
  const source = state.load()
  const origin = { role_prompt: "fixture", worktree: dir, channel: "review", project_id: "local-project" }
  assert.ok(createChannel(source, { ...origin, session_id: "writer", role: "Writer" }).ok)
  assert.ok(joinChannel(source, { ...origin, session_id: "reader", role: "Reader" }).ok)
  state.save(source)
  const name = JSON.parse((await backup()).output).backups[0].file
  let ready!: () => void, release!: () => void
  const acquired = new Promise<void>((r) => (ready = r))
  const gate = new Promise<void>((r) => (release = r))
  const writing = state.withLock(async () => {
    ready()
    await gate
    const live = state.load()
    assert.ok(sendMessage(live, { channel: "review", content: sensitive }, "writer").ok)
    assert.equal(drainQueue(live, "reader").length, 1)
    state.save(live)
  })
  await Promise.race([writing, acquired])
  const pending = restore("state", name, "--confirm")
  release()
  await writing
  const denied = await pending
  assert.equal(denied.code, 1)
  assert.match(denied.output, /outstanding handovers/)
  const live = state.load()
  markDeliveryUncertain(live, "reader", Object.keys(live.messages), "fixture result lost")
  state.save(live)
  assert.equal((await restore("state", name, "--confirm")).code, 1)
  assert.equal(Object.values(state.load().messages)[0]?.delivery_status, "uncertain")
  assert.ok(!readdirSync(state.dir).some((file) => file.includes("pre-restore")))
})

test("managed worktree records stay project-scoped and a restore cannot orphan a running runtime", async (t) => {
  const { dir, state, orchestrator, backup, restore } = setup(t)
  const registry = orchestrator.load()
  const name = JSON.parse((await backup("--store", "orchestrator")).output).backups[0].file
  const worktree = join(dir, "separate-worktree")
  const channels = state.load()
  assert.ok(createSessionAsOperator(channels, { channel: "work", project_id: "local-project", worktree }).ok)
  state.save(channels)
  assert.equal(diagnosticExport(dir).health.state, "wrong_project")
  const preview = () => onboardingCommand("init", ["--bind-project", "--project", dir, "--json"], dir)
  assert.equal((await preview()).code, 1)
  registry.agents.push({
    id: newAgentId(),
    name: "fixture",
    role: "Reviewer",
    role_prompt: "fixture",
    host: "fixture",
    runtime: "fixture",
    node_id: registry.local_node_id,
    worktree,
    status: "running",
    host_session_id: "managed-fixture",
    spawn_cmd_redacted: "fixture",
    designated: null,
    channel_ids: [],
    last_heartbeat: Date.now(),
    created_at: Date.now(),
    restart_count: 0,
    model: null,
  })
  orchestrator.save(registry)
  assert.equal(diagnosticExport(dir).health.state, "ok")
  const before = readFileSync(state.file)
  const scoped = await preview()
  assert.equal(scoped.code, 0, scoped.output)
  assert.equal(JSON.parse(scoped.output).status, "bound")
  assert.deepEqual(readFileSync(state.file), before)
  const rejected = await restore("orchestrator", name, "--confirm")
  assert.equal(rejected.code, 1)
  assert.match(rejected.output, /stop managed runtimes/)
  assert.equal(orchestrator.load().agents[0]?.status, "running")
  assert.ok(!existsSync(worktree))
})

test("backup verifies both exact document images without including their contents in output", async (t) => {
  const { dir, state, orchestrator, backup } = setup(t)
  assert.equal((await backup()).code, 1)
  assert.deepEqual(readdirSync(dir), [])
  const source = state.load()
  source.errors.push({ at: Date.now(), message: sensitive })
  state.save(source)
  const only = await backup()
  assert.deepEqual(JSON.parse(only.output).absent, ["orchestrator"])
  assert.ok(!existsSync(orchestrator.file))
  const token = orchestrator.load().trust.owner_confirm_token
  const first = await backup()
  assert.equal(first.code, 0, first.output)
  assert.ok(!first.output.includes(token))
  assert.ok(!first.output.includes(sensitive))
  const { backups } = JSON.parse(first.output)
  assert.equal(backups.length, 2)
  for (const item of backups) {
    const bytes = readFileSync(item.store === "state" ? state.file : orchestrator.file)
    assert.equal(item.sha256, createHash("sha256").update(bytes).digest("hex"))
    assert.deepEqual(readFileSync(join(state.dir, item.file)), bytes)
    assert.equal(item.size_bytes, bytes.length)
  }
  const before = readdirSync(state.dir)
  assert.deepEqual(await backup("--store", "both"), first)
  assert.deepEqual(readdirSync(state.dir), before)
})

test("restore requires exact scope, matching store, local filename, digest and confirmation", async (t) => {
  const { state, backup, restore } = setup(t)
  state.save(state.load())
  const name = JSON.parse((await backup()).output).backups[0].file as string
  const path = join(state.dir, name)
  const before = readFileSync(state.file)
  assert.equal((await restore("state", name)).code, 2)
  for (const file of ["../" + name, path, "state.json", "state.backup.json", "state.backup.unknown.json"]) {
    assert.equal((await restore("state", file, "--confirm")).code, 2)
  }
  assert.equal((await restore("orchestrator", name, "--confirm")).code, 2)
  const other = setup(t)
  mkdirSync(other.state.dir)
  copyFileSync(path, join(other.state.dir, name))
  assert.equal((await other.restore("state", name, "--confirm")).code, 1)
  assert.ok(!existsSync(other.state.file))
  writeFileSync(path, JSON.stringify({ ...state.load(), coordination_stopped: true }))
  assert.equal((await restore("state", name, "--confirm")).code, 1)
  assert.deepEqual(readFileSync(state.file), before)
  assert.equal((await backup()).code, 1)
  assert.deepEqual(readFileSync(state.file), before)
})

test("a corrupt document can be restored while retaining prior bytes and blocking uncertain mail", async (t) => {
  const { dir, state, backup, restore } = setup(t)
  const original = state.load()
  const origin = { role_prompt: "fixture", worktree: dir, channel: "project", project_id: "local-project" }
  assert.ok(createChannel(original, { ...origin, session_id: "writer", role: "Writer" }).ok)
  assert.ok(joinChannel(original, { ...origin, session_id: "reviewer", role: "Reviewer" }).ok)
  assert.ok(sendMessage(original, { channel: "project", content: sensitive }, "writer").ok)
  state.save(original)
  const name = JSON.parse((await backup()).output).backups[0].file as string
  const bad = Buffer.from([0xff, 0x00, 0x7b, 0x22])
  writeFileSync(state.file, bad)
  assert.equal((await backup("--store", "state")).code, 1)
  const result = await restore("state", name, "--confirm")
  assert.equal(result.code, 0, result.output)
  assert.ok(!result.output.includes(sensitive))
  const restored = state.load()
  assert.equal(restored.coordination_stopped, true)
  assert.equal(Object.values(restored.messages)[0]?.delivery_status, "uncertain")
  assert.deepEqual(restored.queues, {})
  const retained = readdirSync(state.dir).find((f) => f.startsWith("state.pre-restore."))
  assert.ok(retained)
  assert.deepEqual(readFileSync(join(state.dir, retained)), bad)
  assert.equal((await restore("state", retained, "--confirm")).code, 1)
  assert.deepEqual(state.load(), restored)
})

test("orchestrator restoration stops dispatch, rotates the owner credential and keeps the channel store separate", async (t) => {
  const { state, orchestrator, backup, restore } = setup(t)
  state.save(state.load())
  const before = readFileSync(state.file)
  const token = orchestrator.load().trust.owner_confirm_token
  const image = await backup("--store", "orchestrator")
  const name = JSON.parse(image.output).backups[0].file
  const outcome = await restore("orchestrator", name, "--confirm")
  assert.equal(outcome.code, 0, outcome.output)
  const restored = orchestrator.load()
  assert.notEqual(restored.trust.owner_confirm_token, token)
  assert.equal(restored.coordination?.stopped, true)
  assert.deepEqual(readFileSync(state.file), before)
  assert.ok(!outcome.output.includes(token))
  assert.ok(!outcome.output.includes(restored.trust.owner_confirm_token))
})

test("a hard-linked backup cannot be read for recovery or replaced during a new backup", async (t) => {
  const { state, backup, restore } = setup(t)
  state.save(state.load())
  const name = JSON.parse((await backup()).output).backups[0].file as string
  const path = join(state.dir, name)
  linkSync(path, join(state.dir, "extra-link"))
  const before = readFileSync(path)
  assert.equal((await restore("state", name, "--confirm")).code, 1)
  assert.equal((await backup()).code, 1)
  assert.deepEqual(readFileSync(path), before)
  assert.deepEqual(readFileSync(state.file), before)
})

test("compiled CLI dispatch supports non-TTY inspection, structured diagnostics and local recovery", async (t) => {
  const { dir, state } = setup(t)
  const cli = fileURLToPath(new URL("../../../src/cli/main.js", import.meta.url))
  const call = (...args: string[]) => {
    const response = spawnSync(process.execPath, [cli, ...args, "--project", dir], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 15000,
      env: { ...process.env, OPENCOMMS_CONFIG_DIR: join(dir, "isolated-preferences"), OPENCOMMS_NO_SPAWN: "1" },
    })
    assert.equal(response.status, 0, response.stderr || response.stdout)
    return response.stdout
  }
  assert.match(call("init"), /unverified/)
  assert.equal(JSON.parse(call("diagnostics", "--json")).health.state, "absent")
  assert.ok(Array.isArray(JSON.parse(call("doctor", "--json")).checks))
  assert.match(call("doctor"), /OpenComms doctor/)
  assert.deepEqual(readdirSync(dir), [])
  call("init", "--channel", "private", "--create-channel")
  const name = JSON.parse(call("backup", "--json")).backups[0].file
  call("restore", "--store", "state", "--file", name, "--confirm")
  assert.equal(state.load().coordination_stopped, true)
})
