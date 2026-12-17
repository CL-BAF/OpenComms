/** Independent review through the compiled command line, with no vendor programs or user credentials. */
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { StateStore } from "../../../src/core/store.js"
import { consoleProof, exposeConsoleKey, newConsoleKey } from "../../../src/gui/access.js"
import { startGuiServer } from "../../../src/gui/server.js"
import { newAgentId, OrchestratorStore } from "../../../src/orchestrator/state.js"

const execute = promisify(execFile)
const command = fileURLToPath(new URL("../../../src/cli/main.js", import.meta.url))

function setup(t: TestContext) {
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), "oc operator review ")))
  const config = join(project, "config")
  const previous = process.env.OPENCOMMS_CONFIG_DIR
  process.env.OPENCOMMS_CONFIG_DIR = config
  const close: Array<() => void | Promise<void>> = []
  t.after(async () => {
    try {
      for (const done of close.reverse()) await done()
    } finally {
      if (previous === undefined) delete process.env.OPENCOMMS_CONFIG_DIR
      else process.env.OPENCOMMS_CONFIG_DIR = previous
      rmSync(project, { recursive: true, force: true, maxRetries: 4 })
    }
  })
  function publish(port: number, secret: string) {
    const key = exposeConsoleKey(port, secret)
    close.push(() => key.close())
    return async (...args: string[]) => {
      const result = await execute(process.execPath, [command, "--project", project, ...args], {
        cwd: project,
        windowsHide: true,
        timeout: 15000,
        env: {
          SystemRoot: process.env.SystemRoot,
          PATH: "",
          HOME: project,
          USERPROFILE: project,
          OPENCOMMS_NO_SPAWN: "1",
          OPENCOMMS_CONFIG_DIR: config,
          OPENCOMMS_ORCH_API_PORT: String(port),
        },
      }).then(
        ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
        (err: { code: number; signal?: string; stdout: string; stderr: string }) => {
          if (err.signal) throw err
          return err
        },
      )
      assert.equal((result.stdout + result.stderr).includes(secret), false, "private console key in command output")
      assert.equal(result.stderr.trim(), "", "compiled command should not crash or write a stack trace")
      return { code: result.code, output: result.stdout.trim() }
    }
  }
  async function real() {
    const instance = await startGuiServer({ projectDir: project, hostname: "127.0.0.1", port: 0 })
    close.push(() => instance.close())
    return publish(instance.port, instance.token)
  }
  // Deliberately malformed or lost replies can be exercised without changing the real coordinator.
  async function synthetic(respond: (response: ServerResponse) => void) {
    const secret = newConsoleKey()
    const seen: { method: string; url: string; body: Record<string, unknown> }[] = []
    const server = createServer((request, response) => {
      if (request.url === "/" && request.method === "GET") {
        const challenge = request.headers["x-opencomms-challenge"]
        if (typeof challenge === "string" && !request.headers.authorization) {
          response.writeHead(204, { "X-OpenComms-Proof": consoleProof(secret, challenge) })
          response.end()
          return
        }
      }
      if (request.headers.authorization !== "Bearer " + secret) {
        response.writeHead(401)
        response.end()
        return
      }
      response.setHeader("Content-Type", "application/json")
      if (request.url === "/api/workspace") {
        response.end(JSON.stringify({ ok: true, data: { current_project: project, project_epoch: "review" } }))
        return
      }
      if (request.headers["x-opencomms-project"] !== "review") {
        response.writeHead(409)
        response.end(JSON.stringify({ ok: false, message: "Expected project epoch" }))
        return
      }
      let content = ""
      request.setEncoding("utf8")
      request.on("data", (block: string) => (content += block))
      request.on("end", () => {
        seen.push({ method: request.method!, url: request.url!, body: JSON.parse(content || "{}") })
        respond(response)
      })
    })
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
    close.push(() => new Promise<void>((done) => server.close(() => done())))
    const { port } = server.address() as { port: number }
    return { run: publish(port, secret), seen }
  }
  return { project, real, synthetic }
}

test("agent status resolves one existing agent on the real authenticated coordinator and reports an unknown ID", async (t) => {
  const { project, real } = setup(t)
  const store = new OrchestratorStore(project, new StateStore(project))
  const work = store.load()
  const id = newAgentId()
  work.agents.push({
    id,
    role: "Reader",
    name: "Review fixture",
    role_prompt: "Read local examples",
    model: null,
    host: "acp",
    runtime: "acp",
    worktree: project,
    node_id: work.local_node_id,
    status: "stopped",
    host_session_id: null,
    channel_ids: [],
    designated: null,
    spawn_cmd_redacted: "fixture",
    created_at: Date.now(),
    last_heartbeat: null,
    restart_count: 0,
  })
  store.save(work)
  const run = await real()
  const list = await run("agent", "list", "--json")
  assert.equal(JSON.parse(list.output).data.agents[0].id, id)
  const found = await run("agent", "status", id, "--json")
  assert.equal(found.code, 0, found.output)
  const { data } = JSON.parse(found.output)
  assert.equal(data.id, id)
  assert.equal(data.status, "stopped")
  const missing = await run("agent", "status", newAgentId(), "--json")
  assert.equal(missing.code, 5, missing.output)
  assert.equal(JSON.parse(missing.output).ok, false)
  assert.equal(store.load().agents[0]?.status, "stopped")
})

test("task transitions and handoffs bind the positional task even when earlier option values resemble IDs", async (t) => {
  const { synthetic } = setup(t)
  const { run, seen } = await synthetic((res) => res.end(JSON.stringify({ ok: true, message: "Recorded" })))
  const task = "tsk_" + "1".repeat(24)
  const ref = "tsk_" + "2".repeat(24)
  const change = await run(
    "task",
    "transition",
    "--blocker",
    ref,
    task,
    "--revision",
    "2",
    "--state",
    "blocked",
    "--json",
  )
  const move = await run(
    "task",
    "reassign",
    "--reason",
    ref,
    task,
    "--revision",
    "2",
    "--agent",
    newAgentId(),
    "--json",
  )
  assert.equal(change.code, 0, change.output)
  assert.equal(move.code, 0, move.output)
  assert.deepEqual(
    seen.map(({ url }) => url),
    ["/api/orchestrator/tasks/" + task + "/transition", "/api/orchestrator/tasks/" + task + "/reassign"],
  )
  assert.equal(seen[0]?.body.blocker, ref)
  assert.equal(seen[1]?.body.reason, ref)
})

test("--json preserves local validation failures as parseable errors and omits invalid file contents", async (t) => {
  const { project, synthetic } = setup(t)
  const { run, seen } = await synthetic((res) => res.end(JSON.stringify({ ok: true })))
  const doc = join(project, "invalid.json")
  const marker = "privateFixtureText"
  writeFileSync(doc, marker + " cannot be parsed")
  const invalid = [
    ["agent", "create"],
    ["task", "assign"],
    ["task", "transition", "tsk_01", "--revision", "1", "--state", "blocked", "--evidence-file", doc],
    ["task", "context", "add", "--record-file", doc],
    ["members", "remove", "work", "member"],
  ]
  const malformed: string[] = []
  for (const args of invalid) {
    const result = await run(...args, "--json")
    assert.equal(result.code, 2)
    let valid = false
    try {
      const value = JSON.parse(result.output)
      valid = value.ok === false && typeof value.message === "string" && !result.output.includes(marker)
    } catch {}
    if (!valid) malformed.push(args.slice(0, 2).join(" "))
  }
  assert.equal(seen.length, 0)
  assert.deepEqual(malformed, [])
})

test("a lost post-commit reply is uncertain, with the same request ID and no second POST", async (t) => {
  const { synthetic } = setup(t)
  const { run, seen } = await synthetic((res) => res.destroy())
  const result = await run(
    "task",
    "assign",
    "--agent",
    newAgentId(),
    "--title",
    "Read",
    "--body",
    "Review",
    "--channel",
    "work",
    "--json",
  )
  assert.notEqual(result.code, 0)
  assert.equal(seen.length, 1)
  assert.equal(seen[0]?.method, "POST")
  const data = JSON.parse(result.output)
  assert.equal(data.ok, false)
  assert.ok(data.request_id)
  assert.equal(data.request_id, seen[0]?.body.request_id)
  assert.match(data.message, /uncertain/i)
})

test("a malformed post-commit HTTP response is uncertain and never reported as successful or retried", async (t) => {
  const { synthetic } = setup(t)
  const { run, seen } = await synthetic((res) => res.end("not JSON"))
  const result = await run("message", "send", "--channel", "work", "--to", "reader", "--text", "fixture", "--json")
  assert.notEqual(result.code, 0)
  assert.equal(seen.length, 1)
  const data = JSON.parse(result.output)
  assert.equal(data.ok, false)
  assert.match(data.message, /uncertain|inspect .*before retry/i)
})

test("a malformed JSON envelope after an authenticated mutation cannot crash the command", async (t) => {
  const { synthetic } = setup(t)
  const { run, seen } = await synthetic((res) => res.end("null"))
  const result = await run(
    "task",
    "assign",
    "--agent",
    newAgentId(),
    "--title",
    "Read",
    "--body",
    "Review",
    "--channel",
    "work",
    "--json",
  )
  assert.notEqual(result.code, 0)
  assert.equal(seen.length, 1)
  const data = JSON.parse(result.output)
  assert.equal(data.ok, false)
  assert.equal(data.request_id, seen[0]?.body.request_id)
  assert.match(data.message, /uncertain|inspect .*before retry/i)
})

test("a conflicting HTTP failure cannot become successful agent mutation output", async (t) => {
  const { synthetic } = setup(t)
  const { run, seen } = await synthetic((res) => {
    res.writeHead(503)
    res.end(JSON.stringify({ ok: true, message: "Contradictory response" }))
  })
  const result = await run("agent", "stop", newAgentId())
  assert.equal(seen.length, 1)
  assert.notEqual(result.code, 0)
  assert.doesNotMatch(result.output, /Contradictory response/)
})

test("task assignment preserves its operation ID and rejects unrelated body or header receipts without replay", async (t) => {
  const { synthetic } = setup(t)
  const cases = [
    { header: "local-op-1", body: "unrelated-id", status: 200 },
    { header: "unrelated-id", body: "local-op-2", status: 200 },
    { header: "local-op-3", body: null, status: 200 },
    { header: "local-op-4", body: "unrelated-id", status: 409 },
    { header: "local-op-5", body: "local-op-5", status: 200 },
  ]
  let index = 0
  const { run, seen } = await synthetic((res) => {
    const current = cases[index++]
    if (!current) return res.destroy()
    res.setHeader("X-OpenComms-Request-Id", current.header)
    res.writeHead(current.status)
    res.end(
      JSON.stringify({
        ok: current.status === 200,
        request_id: current.body,
        message: current.body === "local-op-5" ? "Recorded" : "unrelated-response",
      }),
    )
  })
  for (const [i] of cases.entries()) {
    const id = "local-op-" + (i + 1)
    const result = await run(
      "task",
      "assign",
      "--agent",
      newAgentId(),
      "--title",
      "Read",
      "--body",
      "Review",
      "--channel",
      "work",
      "--request-id",
      id,
      "--json",
    )
    assert.equal(seen.length, i + 1)
    assert.equal(seen[i]?.body.request_id, id)
    const receipt = JSON.parse(result.output)
    assert.equal(receipt.request_id, id)
    if (i === cases.length - 1) {
      assert.equal(result.code, 0)
      assert.equal(receipt.ok, true)
      assert.equal(receipt.message, "Recorded")
      continue
    }
    assert.notEqual(result.code, 0)
    assert.equal(receipt.ok, false)
    assert.equal(receipt.outcome, "uncertain")
    assert.match(receipt.message, /inspect .*before retry/i)
    assert.doesNotMatch(result.output, /unrelated-id|unrelated-response/)
  }
})
