/** End-to-end CLI to ephemeral loopback coordinator with real credentials. */
import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createServer } from "node:http"
import { promisify } from "node:util"
import { fileURLToPath } from "node:url"
import { mkdtempSync, realpathSync, rmSync, mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { exposeConsoleKey } from "../../../src/gui/access.js"
import { startGuiServer } from "../../../src/gui/server.js"
import { StateStore } from "../../../src/core/store.js"
import { drainQueue, joinChannel, markDeliveryUncertain } from "../../../src/core/engine.js"
import { OrchestratorStore } from "../../../src/orchestrator/state.js"
import { consoleRequest } from "../../../src/cli/console-client.js"

const command = fileURLToPath(new URL("../../../src/cli/main.js", import.meta.url))
const execute = promisify(execFile)
const run = (port: number, dir: string, ...args: string[]) => runAt(port, process.cwd(), ...args, "--project", dir)
const runAt = async (port: number, cwd: string, ...args: string[]) => {
  const params = [command, ...args, "--json"]
  try {
    return {
      code: 0,
      ...(await execute(process.execPath, params, {
        cwd,
        timeout: 15000,
        env: { ...process.env, OPENCOMMS_ORCH_API_PORT: String(port) },
        windowsHide: true,
      })),
    }
  } catch (err) {
    if ((err as { signal?: string }).signal) throw err
    return err as { code: number; stdout: string; stderr: string }
  }
}

test("Console actions default to the caller's project, including reads and scheduler writes", async (t) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "oc active project ")))
  const other = join(dir, "other")
  mkdirSync(other)
  const config = process.env.OPENCOMMS_CONFIG_DIR
  process.env.OPENCOMMS_CONFIG_DIR = join(dir, "config")
  t.after(() => {
    if (config === undefined) delete process.env.OPENCOMMS_CONFIG_DIR
    else process.env.OPENCOMMS_CONFIG_DIR = config
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  const server = await startGuiServer({ projectDir: dir, hostname: "127.0.0.1", port: 0 })
  const key = exposeConsoleKey(server.port, server.token)
  const sent: string[] = []
  server.server.on("request", (req) => {
    if (req.url !== "/" && req.url !== "/api/workspace") sent.push(req.url!)
  })
  try {
    for (const args of [
      ["scheduler", "enable"],
      ["scheduler", "status"],
      ["agent", "list"],
      ["task", "list"],
      ["message", "list", "--channel", "review"],
      ["workspace", "changes"],
    ]) {
      const result = await runAt(server.port, other, ...args)
      assert.equal(result.code, 3, args.join(" ") + " " + result.stdout)
      assert.match(result.stdout, /different project/i)
      assert.ok(!result.stdout.includes(server.token))
    }
    assert.deepEqual(sent, [])
    const local = await runAt(server.port, dir, "scheduler", "status")
    assert.equal(local.code, 0, local.stdout)
    assert.equal(JSON.parse(local.stdout).data.enabled, false)
    const explicit = await runAt(server.port, other, "task", "list", "--project", dir)
    assert.equal(explicit.code, 0, explicit.stdout)
    const missing = await runAt(server.port, other, "task", "list", "--project", join(other, "absent"))
    assert.equal(missing.code, 2, missing.stdout)
    assert.match(missing.stdout, /existing project|project directory/i)
  } finally {
    key.close()
    await server.close()
  }
})

test("CLI proves the live console, checks the target, preserves timeline pages and schedules only after opt-in", async (t) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "oc operator-cli ")))
  const other = join(dir, "other")
  mkdirSync(other)
  const config = process.env.OPENCOMMS_CONFIG_DIR
  process.env.OPENCOMMS_CONFIG_DIR = join(dir, "config")
  t.after(() => {
    if (config === undefined) delete process.env.OPENCOMMS_CONFIG_DIR
    else process.env.OPENCOMMS_CONFIG_DIR = config
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 })
  })
  const server = await startGuiServer({ projectDir: dir, hostname: "127.0.0.1", port: 0 })
  const key = exposeConsoleKey(server.port, server.token)
  try {
    const cli = async (...args: string[]) => {
      const result = await run(server.port, dir, ...args)
      assert.equal(result.stdout.includes(server.token), false)
      assert.equal(result.stderr.includes(server.token), false)
      assert.equal(result.code, 0, result.stdout + result.stderr)
      return JSON.parse(result.stdout)
    }
    const mismatch = await run(server.port, other, "scheduler", "enable")
    assert.equal(mismatch.code, 3, mismatch.stdout)
    assert.match(mismatch.stdout, /different project/i)
    assert.equal((await cli("agent", "list")).ok, true)
    assert.equal((await cli("task", "list")).ok, true)
    assert.equal((await cli("session", "create", "standup")).ok, true)
    const store = new StateStore(dir)
    await store.withLock(() => {
      const state = store.load()
      for (const id of ["alex", "jo"]) {
        const joined = joinChannel(state, {
          channel: "standup",
          role: id,
          role_prompt: "local",
          worktree: dir,
          project_id: "fixture",
          session_id: id,
          host: "claude-code",
          surface: "mcp",
          delivery_mode: "pull",
        })
        assert.equal(joined.ok, true, joined.message)
      }
      store.save(state)
    })
    const sent = await cli("message", "send", "--channel", "standup", "--broadcast", "--text", "Operator broadcast")
    assert.equal(sent.data.message_ids.length, 2)
    const history = ["message", "list", "--channel", "standup", "--limit", "1"]
    const last = (await cli(...history)).data
    assert.equal(last.messages[0].operator_origin, true)
    assert.equal(last.messages[0].delivery_status, "pending")
    assert.equal(last.next_before_id, last.messages[0].message_id)
    assert.match(last.roster_revision, /^[a-f0-9]{64}$/)
    const reviewed = ["--channel-id", last.channel_id, "--expected-roster", last.roster_revision]
    const first = (await cli(...history, "--channel-id", last.channel_id, "--before-id", last.next_before_id)).data
    assert.equal(first.next_before_id, null)
    assert.equal(first.messages[0].timestamp, last.messages[0].timestamp)
    assert.notEqual(first.messages[0].message_id, last.messages[0].message_id)
    const reply = await cli(
      "message",
      "send",
      "--channel",
      "standup",
      "--to",
      "alex",
      "--text",
      "A follow-up",
      "--reply-to",
      first.messages[0].message_id,
      ...reviewed,
    )
    assert.equal(reply.data.correlation_id, sent.data.correlation_id)
    const plan = join(dir, "scope.json")
    writeFileSync(plan, JSON.stringify({ channel: "standup", description: "Read a fixture", required_role: "Reader" }))
    const planned = ["task", "plan", "--record-file", plan, "--request-id", "single-plan"]
    await cli(...planned)
    await cli(...planned)
    const managed = new OrchestratorStore(dir, store)
    assert.equal(managed.load().tasks.length, 1)
    assert.equal((await cli("scheduler", "status")).data.enabled, false)
    writeFileSync(
      plan,
      JSON.stringify({ channel: "standup", description: "Inspect dependencies", template: "research" }),
    )
    await cli("workflow", "create", "--record-file", plan)
    assert.equal(managed.load().tasks.length, 4)
    assert.equal((await cli("workflow", "list")).data.workflows.length, 1)
    const disabled = (await cli("scheduler", "status")).data.policy_revision
    assert.match(disabled, /^[a-f0-9]{64}$/)
    await cli("scheduler", "enable", "--concurrency", "2", "--fallback", "off", "--expected-policy", disabled)
    const active = (await cli("scheduler", "status")).data.policy_revision
    await cli("scheduler", "pause")
    const stale = await run(server.port, dir, "scheduler", "resume", "--expected-policy", active)
    assert.equal(stale.code, 3, stale.stdout)
    assert.equal(JSON.parse(stale.stdout).code, "snapshot_changed")
    assert.equal((await run(server.port, dir, "scheduler", "resume", "--expected-policy", "invalid")).code, 2)
    assert.equal(managed.load().scheduler?.paused, true)
    assert.equal(managed.load().scheduler?.concurrency, 2)
    assert.equal((await run(server.port, dir, "scheduler", "run")).code !== 0, true)
    const paused = (await cli("scheduler", "status")).data.policy_revision
    await cli("scheduler", "resume", "--expected-policy", paused)
    await cli("scheduler", "pause")
    await cli("scheduler", "resume")
    await cli("scheduler", "run")
    await cli("scheduler", "disable")
    assert.equal(managed.load().scheduler?.enabled, false)
    assert.equal(
      managed.load().tasks.every((task) => task.dispatch_state === "planned"),
      true,
    )
    assert.equal(Object.keys(store.load().messages).length, 3)
    const messageId = first.messages[0].message_id
    await store.update((state) => {
      const [attempt] = drainQueue(state, "alex", { limit: 1 })
      assert.equal(attempt?.message_id, messageId)
      markDeliveryUncertain(state, "alex", [messageId], "fixture handover")
      state.channels.standup!.members[1]!.host_session_id = "new-member-session"
    })
    const resolve = [
      "message",
      "resolve",
      "--id",
      messageId,
      "--channel",
      "standup",
      "--decision",
      "reject",
      "--confirm",
    ]
    const remove = ["members", "remove", "--confirm", "standup", "alex"]
    for (const args of [
      ["message", "send", "--channel", "standup", "--broadcast", "--text", "No stale send", ...reviewed],
      [...remove, ...reviewed],
      [...resolve, "--attempts", "1", ...reviewed],
    ]) {
      const result = await run(server.port, dir, ...args)
      assert.notEqual(result.code, 0)
      assert.match(JSON.parse(result.stdout).message, /roster changed/i)
    }
    const latest = (await cli(...history)).data
    const current = ["--channel-id", last.channel_id, "--expected-roster", latest.roster_revision]
    const incorrect = await run(server.port, dir, ...resolve, "--attempts", "0", ...current)
    assert.match(JSON.parse(incorrect.stdout).message, /attempt changed/i)
    assert.equal(store.load().messages[messageId]!.delivery_status, "uncertain")
    for (const args of [
      [...resolve, ...current],
      [...resolve, "--attempts", "1"],
      [...remove, "--expected-roster", last.roster_revision],
      ["message", "list", "--channel", "standup", "--limit", "0x2"],
      [
        "message",
        "send",
        "--channel",
        "standup",
        "--to",
        "alex",
        "--text",
        "Refuse invalid selection",
        "--expected-roster",
        last.roster_revision,
      ],
    ]) {
      const result = await run(server.port, dir, ...args)
      assert.equal(result.code, 2, result.stdout)
      assert.equal(JSON.parse(result.stdout).ok, false)
    }
    assert.equal(Object.keys(store.load().messages).length, 3)
    await cli(...resolve, "--attempts", "1", ...current)
    assert.equal(store.load().messages[messageId]!.delivery_status, "rejected")
    await cli("members", "remove", ...current, "standup", "alex", "--confirm")
    assert.deepEqual(
      store.load().channels.standup!.members.map((m) => m.session_id),
      ["jo"],
    )
    key.close()
    assert.equal((await run(server.port, dir, "agent", "list")).code, 4)
  } finally {
    key.close()
    await server.close()
  }
})

test("a different listener receives no credentials, project name or mutation and cannot redirect a client", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "oc-listener-"))
  const previous = { port: process.env.OPENCOMMS_ORCH_API_PORT, config: process.env.OPENCOMMS_CONFIG_DIR }
  const log: string[] = []
  const server = createServer((req, res) => {
    log.push(req.method + " " + req.url + " " + String(req.headers.authorization))
    res.writeHead(302, { location: "/other-service" })
    res.end()
  })
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  const port = (server.address() as { port: number }).port
  process.env.OPENCOMMS_ORCH_API_PORT = String(port)
  process.env.OPENCOMMS_CONFIG_DIR = dir
  const key = exposeConsoleKey(port, "X".repeat(43))
  t.after(async () => {
    key.close()
    await new Promise<void>((done) => server.close(() => done()))
    if (previous.port === undefined) delete process.env.OPENCOMMS_ORCH_API_PORT
    else process.env.OPENCOMMS_ORCH_API_PORT = previous.port
    if (previous.config === undefined) delete process.env.OPENCOMMS_CONFIG_DIR
    else process.env.OPENCOMMS_CONFIG_DIR = previous.config
    rmSync(dir, { recursive: true, force: true })
  })
  const result = await consoleRequest("/api/sessions", { method: "POST", body: { name: "unrelated" } }, dir)
  assert.equal(result.payload.ok, false)
  assert.deepEqual(log, ["GET / undefined"])
})
