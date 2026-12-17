import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { runAgentCommand, setAgentCommandDeps } from "../../../src/cli/agent.js"
import { doctorReport } from "../../../src/cli/doctor.js"
import { joinCommandFor } from "../../../src/cli/join-command.js"
import { onboardingCommand } from "../../../src/cli/onboarding.js"
import { pinPayload } from "../../../src/mcp/identity.js"
import { projectMcpServer } from "../../../src/integrations/shared-artifacts.js"
import { projectVerification } from "../../../src/integrations/verification.js"
import { StateStore } from "../../../src/core/store.js"
import { commitDelivery, drainQueue, joinChannel, sendMessage } from "../../../src/core/engine.js"

function project(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "ocm-cli-checks-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test("CLI status and doctor expose the same passive verification stages without enrolling providers", async (t) => {
  const dir = project(t)
  const expected = await projectVerification(dir)
  const status = await onboardingCommand("init", ["--status", "--json"], dir)
  assert.equal(status.code, 0)
  const result = JSON.parse(status.output)
  const doctor = JSON.parse((await onboardingCommand("doctor", ["--json"], dir)).output)
  assert.deepEqual(result.connectors, expected)
  assert.deepEqual(doctor.connectors, expected)
  assert.ok(expected.some((c) => c.mode === "managed"))
  assert.ok(expected.some((c) => c.mode === "profile"))
  assert.equal(result.providers.length, 6)
  for (const provider of result.providers) {
    const match = expected.find((c) => c.id === provider.id)!
    assert.ok(!["managed", "profile"].includes(match.mode))
    assert.deepEqual(provider.stages, match.stages)
    assert.equal(provider.application, match.application)
    assert.equal(provider.runtime, "unknown")
    assert.equal(provider.authentication, "unverified")
    assert.equal(provider.model_communication, "unverified")
  }
  const human = await onboardingCommand("init", ["--status"], dir)
  assert.match(human.output, /validated unknown/)
  assert.match(human.output, /operations remain unverified/)
  const other = await onboardingCommand("init", ["--host", "codex-managed", "--install", "--json"], dir)
  assert.equal(other.code, 2)
  assert.deepEqual(readdirSync(dir), [])
})

test("doctor checks a Gemini project default against the exact member and host", async (t) => {
  const dir = project(t)
  const pins = join(dir, ".opencomms", "pins")
  mkdirSync(pins, { recursive: true })
  writeFileSync(join(pins, "other.json"), pinPayload(dir, "other", "codex", "test-thread"))
  const server = projectMcpServer(dir, "gemini-cli")
  server.env.OPENCOMMS_MEMBER_ID = "gemini-member"
  mkdirSync(join(dir, ".gemini"))
  const settings = join(dir, ".gemini", "settings.json")
  const content = JSON.stringify({ mcpServers: { opencomms: server } })
  writeFileSync(settings, content)
  const check = async () => (await doctorReport(dir, { fix: false })).checks.find((c) => c.id === "pins")!
  const missing = await check()
  assert.equal(missing.status, "warn")
  assert.match(missing.detail, /1 references without pins/)
  const file = join(pins, "gemini-member.json")
  writeFileSync(file, pinPayload(dir, "gemini-member", "claude-code"))
  const mismatch = await check()
  assert.equal(mismatch.status, "fail")
  assert.match(mismatch.detail, /conflict/)
  writeFileSync(file, pinPayload(dir, "gemini-member", "gemini-cli"))
  const memberOnly = await check()
  assert.equal(memberOnly.status, "ok")
  assert.match(memberOnly.detail, /1 member-only/)
  assert.doesNotMatch(memberOnly.detail, /1 unbound|without pins/)
  assert.equal(readFileSync(settings, "utf8"), content)
})

test("CLI reports malformed Gemini settings without copying their contents or overwriting them", async (t) => {
  const dir = project(t)
  mkdirSync(join(dir, ".gemini"))
  const settings = join(dir, ".gemini", "settings.json")
  const malformed = '{"private-fixture-value":'
  writeFileSync(settings, malformed)
  const report = await doctorReport(dir, { fix: false })
  assert.equal(report.checks.find((c) => c.id === "host:gemini-cli")?.status, "fail")
  const gemini = report.connectors!.find((c) => c.id === "gemini-cli")!
  assert.equal(gemini.stages.configuration_detected, true)
  assert.equal(gemini.stages.configuration_validated, false)
  const summary = await onboardingCommand("init", ["--status", "--json"], dir)
  assert.doesNotMatch(summary.output + JSON.stringify(report), /private-fixture-value/)
  assert.equal(readFileSync(settings, "utf8"), malformed)
  assert.deepEqual(readdirSync(dir), [".gemini"])
})

test("ChatGPT join instructions require an independently deployed authenticated service", () => {
  const advice = joinCommandFor("review", "chatgpt")
  assert.ok("where" in advice)
  assert.match(advice.where, /authenticated.*project-scoped HTTPS MCP service/)
  assert.match(advice.where, /scaffold provides no service or conversation control/)
  assert.match(advice.command, /opencomms_join/)
})

test("historical messages without both sender receipts cannot prove current two-way delivery", async (t) => {
  const dir = project(t)
  const channel = "history"
  const init = (...args: string[]) => onboardingCommand("init", ["--channel", channel, "--json", ...args], dir)
  const setup = await init("--create-channel")
  assert.equal(setup.code, 0)
  const challenge = JSON.parse(setup.output).challenge
  const verify = () => init("--verify", "--challenge", challenge)
  const store = new StateStore(dir)
  const state = store.load()
  for (const host of ["codex", "claude-code"] as const) {
    const joined = joinChannel(state, {
      channel,
      project_id: "cli-local-project",
      worktree: dir,
      session_id: host,
      role: host === "codex" ? "Engineer" : "Reviewer",
      role_prompt: "Synthetic handover",
      host,
      surface: "mcp",
      delivery_mode: "pull",
      host_session_id: "native-" + host,
    })
    assert.ok(joined.ok, joined.message)
  }
  function deliver(from: string, to: string, content: string, reply_to?: string) {
    const sent = sendMessage(state, { channel, to, content, reply_to }, from)
    assert.ok(sent.ok, sent.message)
    const [message] = drainQueue(state, to)
    assert.ok(message)
    commitDelivery(state, to, [message.message_id], "pull")
    assert.ok(message.sender_endpoint)
    return message
  }
  const request = deliver("codex", "claude-code", "OpenComms check " + challenge)
  const reply = deliver("claude-code", "codex", "OpenComms reply " + challenge + " 01234567", request.message_id)
  store.save(state)
  assert.equal((await verify()).code, 0)
  for (const message of [request, reply]) {
    const original = message.sender_endpoint
    for (const replacement of [undefined, message.delivery_recipient]) {
      if (replacement === undefined) delete message.sender_endpoint
      else message.sender_endpoint = replacement
      store.save(state)
      const before = readFileSync(store.file)
      const result = await verify()
      assert.equal(result.code, 1)
      assert.equal(JSON.parse(result.output).exchange, null)
      assert.match(result.output, /fresh challenge/)
      assert.deepEqual(readFileSync(store.file), before)
    }
    message.sender_endpoint = original
  }
  store.save(state)
  assert.equal((await verify()).code, 0)
})

const agent = {
  id: "agt_test",
  name: "Test",
  node_id: "local",
  host: "codex",
  runtime: "codex",
  mode: "managed",
  member_id: "test-member",
  host_session_id: "test-thread",
  status: "running",
  role: "Engineer",
}

function fixture(t: TestContext, data: unknown, status = 200) {
  const calls: string[] = []
  setAgentCommandDeps({
    fetch: async (url) => {
      calls.push(url)
      return new Response(JSON.stringify({ ok: true, data }), { status })
    },
  })
  t.after(() => setAgentCommandDeps(null))
  return calls
}

test("agent validation returns JSON errors and prevents malformed or duplicate actions", async (t) => {
  const calls = fixture(t, {})
  for (const args of [
    ["create"],
    ["list", "--unknown"],
    ["stop", "a", "b"],
    ["restart", "a", "--force"],
    ["create", "--project", "--json"],
    ["stop", "a", "--force", "--force"],
    ["create", "--name", "user-input", "--name", "other"],
  ]) {
    const result = await runAgentCommand([...args, "--json"])
    assert.equal(result.code, 2)
    assert.equal(JSON.parse(result.output).ok, false)
    assert.doesNotMatch(result.output, /user-input/)
  }
  const usage = await runAgentCommand(["create"])
  assert.match(usage.output, /OpenCode requires provider\/model.*Codex.*native model ID.*ACP.*local only/)
  assert.equal(calls.length, 0)
})

test("agent list distinguishes recorded state and live scoped observations", async (t) => {
  const health = {
    runtime_reachable: true,
    authentication_verified: true,
    account_reported: true,
    model_communication_verified: true,
  }
  fixture(t, {
    agents: [
      agent,
      { ...agent, id: "agt_b", health },
      { ...agent, id: "agt_c", health: { ...health, model_communication_verified: false } },
      { ...agent, id: "agt_d", health, status: "stopped" },
    ],
  })
  const reply = await runAgentCommand(["list"])
  assert.equal(reply.code, 0)
  const rows = reply.output.split("\n")
  assert.match(rows[0]!, /runtime=unknown authentication=unverified model-response=unverified/)
  assert.match(rows[1]!, /runtime=reachable authentication=verified model-response=verified/)
  assert.match(rows[2]!, /runtime=reachable authentication=unverified model-response=unverified/)
  assert.match(rows[3]!, /runtime=unknown authentication=unverified model-response=unverified/)
})

test("agent reads reject missing collections, invalid rows and mismatched status records", async (t) => {
  for (const data of [
    null,
    {},
    { agents: {} },
    { agents: [null] },
    { agents: [{ id: "agt_test" }] },
    { agents: [{ ...agent, name: "\u001b[0m" }] },
  ]) {
    fixture(t, data)
    const reply = await runAgentCommand(["list", "--json"])
    assert.equal(reply.code, 1)
    assert.equal(JSON.parse(reply.output).ok, false)
  }
  fixture(t, agent)
  assert.equal((await runAgentCommand(["status", "different"])).code, 1)
  assert.match((await runAgentCommand(["status", agent.id])).output, /member_id: test-member/)
})

test("conflicting success after an agent mutation is uncertain and never retried", async (t) => {
  const calls = fixture(t, {}, 503)
  const reply = await runAgentCommand(["stop", agent.id, "--json"])
  assert.equal(reply.code, 6)
  assert.equal(JSON.parse(reply.output).outcome, "uncertain")
  assert.equal(calls.length, 1)
})

const create = [
  "create",
  "--name",
  "worker",
  "--host",
  "acp",
  "--role",
  "Engineer",
  "--prompt",
  "fixture private instructions",
]

test("creation uses a single durable operation ID in transport, body and CLI receipt", async (t) => {
  const seen: string[] = []
  setAgentCommandDeps({
    fetch: async (_url, init) => {
      const body = JSON.parse(init!.body!)
      seen.push(body.operation_id)
      assert.equal(body.operation_id, init!.headers?.["X-OpenComms-Operation-Id"])
      return new Response(
        JSON.stringify({
          ok: true,
          request_id: body.operation_id,
          data: { id: "agt_fixture", reused: seen.length > 1 },
        }),
      )
    },
  })
  t.after(() => setAgentCommandDeps(null))
  const first = await runAgentCommand([...create, "--json"])
  assert.equal(first.code, 0)
  const receipt = JSON.parse(first.output)
  assert.match(receipt.operation_id, /^[a-f0-9-]{36}$/)
  assert.equal(receipt.operation_id, receipt.request_id)
  const repeat = await runAgentCommand([...create, "--request-id", receipt.operation_id])
  assert.equal(repeat.code, 0)
  assert.match(repeat.output, /^existing: agt_fixture/)
  assert.ok(repeat.output.includes(receipt.operation_id))
  assert.deepEqual(seen, [receipt.operation_id, receipt.operation_id])
})

test("creation with missing receipt or a lost reply is uncertain and correlated without retry", async (t) => {
  for (const missing of [false, true]) {
    let sent = ""
    let count = 0
    setAgentCommandDeps({
      fetch: async (_url, init) => {
        count++
        sent = JSON.parse(init!.body!).operation_id
        if (!missing) throw new Error("fixture private instructions")
        return new Response(JSON.stringify({ ok: true, data: {} }))
      },
    })
    t.after(() => setAgentCommandDeps(null))
    const result = await runAgentCommand([...create, "--json"])
    assert.notEqual(result.code, 0)
    const receipt = JSON.parse(result.output)
    assert.equal(receipt.ok, false)
    assert.equal(receipt.outcome, "uncertain")
    assert.equal(receipt.request_id, sent)
    assert.equal(receipt.operation_id, sent)
    assert.doesNotMatch(result.output, /fixture private instructions/)
    assert.equal(count, 1)
  }
})

test("creation rejects secret-shaped request IDs before dispatch and retains typed controller refusals", async (t) => {
  let count = 0
  setAgentCommandDeps({
    fetch: async () => {
      count++
      return new Response(
        JSON.stringify({
          ok: false,
          code: "unsupported",
          message: "Unavailable. fixture private instructions",
          data: { role_prompt: "fixture private instructions" },
        }),
        { status: 400 },
      )
    },
  })
  t.after(() => setAgentCommandDeps(null))
  const invalid = await runAgentCommand([...create, "--request-id", "sk-syntheticSecret", "--json"])
  assert.equal(invalid.code, 2)
  assert.doesNotMatch(invalid.output, /syntheticSecret/)
  assert.equal(count, 0)
  const denied = await runAgentCommand([...create, "--request-id", "public-op", "--json"])
  const receipt = JSON.parse(denied.output)
  assert.equal(denied.code, 2)
  assert.equal(receipt.code, "unsupported")
  assert.equal(receipt.operation_id, "public-op")
  assert.doesNotMatch(denied.output, /fixture private instructions/)
  assert.equal(count, 1)
})

test("an unrelated creation receipt never replaces the caller's correlation or discloses its contents", async (t) => {
  setAgentCommandDeps({
    fetch: async () =>
      new Response(JSON.stringify({ ok: true, request_id: "unrelated-id", data: { id: "other-agent" } })),
  })
  t.after(() => setAgentCommandDeps(null))
  const result = await runAgentCommand([...create, "--request-id", "local-operation", "--json"])
  const receipt = JSON.parse(result.output)
  assert.notEqual(result.code, 0)
  assert.equal(receipt.outcome, "uncertain")
  assert.equal(receipt.operation_id, "local-operation")
  assert.doesNotMatch(result.output, /unrelated-id|other-agent/)
})
