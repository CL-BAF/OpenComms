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
import { joinChannel } from "../../../src/core/engine.js"
import { OrchestratorStore } from "../../../src/orchestrator/state.js"
import { consoleRequest } from "../../../src/cli/console-client.js"

const command = fileURLToPath(new URL("../../../src/cli/main.js", import.meta.url))
const execute = promisify(execFile)
const run = async (port: number, dir: string, ...args: string[]) => {
  const params = [command, ...args, "--json", "--project", dir]
  try {
    return {
      code: 0,
      ...(await execute(process.execPath, params, {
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
    const first = (await cli(...history, "--before-id", last.next_before_id)).data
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
    await cli("scheduler", "enable", "--concurrency", "2", "--fallback", "off")
    await cli("scheduler", "pause")
    assert.equal(managed.load().scheduler?.paused, true)
    assert.equal(managed.load().scheduler?.concurrency, 2)
    assert.equal((await run(server.port, dir, "scheduler", "run")).code !== 0, true)
    await cli("scheduler", "resume")
    await cli("scheduler", "run")
    await cli("scheduler", "disable")
    assert.equal(managed.load().scheduler?.enabled, false)
    assert.equal(
      managed.load().tasks.every((task) => task.dispatch_state === "planned"),
      true,
    )
    assert.equal(Object.keys(store.load().messages).length, 3)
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
