/** Exercise the linked test guard and the installed SDK against an in-memory transport.
 * Never import the vendor entry points or consult the host's real environment. */
import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { SessionMessagesResponse } from "@opencode-ai/sdk/client"
import { joinCommandFor } from "../../../src/cli/join-command.js"
import { createAcpRuntime } from "../../../src/orchestrator/runtimes/acp.js"
import { completedReply, managedSettings, resumeRecord } from "../../live/managed-check.js"
import { formatUntrustedMessage } from "../../../src/core/engine.js"
import type { MessageEnvelope } from "../../../src/core/types.js"
import {
  linkedClient,
  linkedSettings,
  listProjectSessions,
  receivedFrame,
  sentMessage,
  toolForPrompt,
  withLinkedPair,
} from "../../live/linked-opencode.js"

function fixture(t: TestContext) {
  const project = mkdtempSync(join(tmpdir(), "provider test \u2603 "))
  t.after(() => rmSync(project, { recursive: true, force: true }))
  const env = {
    OPENCOMMS_LIVE: "1",
    OPENCODE_SERVER_URL: "http://127.0.0.1:4096",
    OPENCODE_SERVER_PASSWORD: "local-fixture",
    OPENCOMMS_LIVE_PROJECT: project,
    OPENCODE_LIVE_MODEL: "fixture/tenant/model",
  }
  const settings = linkedSettings(env)
  assert.ok(settings)
  return { env, settings }
}

test("Managed live checks need a separate explicit host, credentials and disposable project", (t) => {
  const { env, settings } = fixture(t)
  const base = { ...env, OPENCOMMS_VENDOR_LIVE_PROJECT: settings.project, OPENCOMMS_VENDOR_LIVE_HOST: "opencode" }
  assert.equal(managedSettings(base), null)
  assert.equal(managedSettings({ ...base, OPENCOMMS_VENDOR_LIVE: "0" }), null)
  assert.throws(() => managedSettings({ ...base, OPENCOMMS_VENDOR_LIVE: "yes" }), /OPENCOMMS_VENDOR_LIVE/)
  const opt = { ...base, OPENCOMMS_VENDOR_LIVE: "1" }
  assert.throws(() => managedSettings({ ...opt, OPENCOMMS_VENDOR_LIVE_HOST: "other" }), /OPENCOMMS_VENDOR_LIVE_HOST/)
  assert.throws(() => managedSettings({ ...opt, OPENCOMMS_VENDOR_LIVE_PROJECT: "" }), /OPENCOMMS_VENDOR_LIVE_PROJECT/)
  assert.throws(() => managedSettings({ ...opt, OPENCODE_SERVER_PASSWORD: "" }), /OPENCODE_SERVER_PASSWORD/)
  assert.throws(
    () => managedSettings({ ...opt, OPENCODE_SERVER_URL: "http://localhost:8080/work" }),
    /OPENCODE_SERVER_URL/,
  )
  const selected = managedSettings({ ...opt, OPENCODE_SERVER_URL: undefined })
  assert.ok(selected && selected.host === "opencode")
  assert.equal(selected.origin, "http://127.0.0.1:4096")
  const acp = { ...opt, OPENCOMMS_VENDOR_LIVE_HOST: "acp" }
  assert.throws(() => managedSettings(acp), /OPENCOMMS_ACP_COMMAND/)
  assert.throws(
    () => managedSettings({ ...acp, OPENCOMMS_ACP_COMMAND: "node test\\fixtures\\other.mjs" }),
    /Protocol fixtures/,
  )
  assert.throws(() => managedSettings({ ...acp, OPENCOMMS_ACP_COMMAND: "node acp-agent.mjs" }), /Protocol fixtures/)
  assert.equal(managedSettings({ ...acp, OPENCOMMS_ACP_COMMAND: "fixture-unavailable --acp" })?.host, "acp")
})

test("Managed verification preserves the created route, role, model and native identity for explicit load", async (t) => {
  const { settings } = fixture(t)
  const request = {
    agent_id: "live",
    name: "fixture",
    role: "Verifier",
    role_prompt: "Verify",
    worktree: settings.project,
  }
  const result = { host_session_id: "native-test", spawn_cmd_redacted: "runtime" }
  const record = resumeRecord("acp", request, result)
  assert.equal(record.id, request.agent_id)
  assert.equal(record.host, "acp")
  assert.equal(record.runtime, "acp")
  assert.equal(record.role_prompt, request.role_prompt)
  assert.equal(record.host_session_id, result.host_session_id)
  assert.equal(record.worktree, settings.project)
  assert.equal(record.model, null)
  assert.equal(resumeRecord("opencode", { ...request, model: "fixture/test" }, result).model, "fixture/test")
  // No live process. The fixture passes the identity gate and must stop at the explicit no-reconnect gate.
  const runtime = createAcpRuntime({ projectDir: settings.project, env: {}, command: "fixture-unavailable" })
  try {
    const checked = await runtime.resume(record, { allowReconnect: false })
    assert.equal(checked.ok, false)
    if (!checked.ok) assert.match(checked.message, /explicitly resume/i)
  } finally {
    await runtime.shutdownNode()
  }
})

test("Managed OpenCode reply evidence requires the exact session, token and successful completion", () => {
  const complete = { sessionID: "test", role: "assistant", time: { completed: 100 } }
  const reply = (info: object = {}, text = "TOKEN") => ({
    info: { ...complete, ...info },
    parts: [{ type: "text", text }],
  })
  assert.equal(completedReply([reply()], "test", "TOKEN"), true)
  for (const row of [
    reply({ role: "user" }),
    reply({ sessionID: "other" }),
    reply({ error: {} }),
    reply({ error: { data: { message: "failed" } } }),
    reply({ time: {} }),
    reply({}, "TOKEN and some other text"),
  ]) {
    assert.equal(completedReply([row], "test", "TOKEN"), false)
  }
  assert.equal(completedReply([reply(), reply({ error: {} })], "test", "TOKEN"), false)
})

test("ChatGPT join guidance makes membership provisioning explicit and never offers a local join action", () => {
  const result = joinCommandFor("Review", "chatgpt")
  assert.ok("where" in result)
  assert.match(result.where, /scope helper excludes membership changes/)
  assert.match(result.command, /provision membership in "review"/)
  assert.match(result.command, /separately offers and authorises/)
  assert.doesNotMatch(result.command, /opencomms_join\(/)
})

test("Linked OpenCode live checks default to no host access and require explicit scoped prerequisites", (t) => {
  const { env, settings } = fixture(t)
  assert.equal(linkedSettings({}), null)
  assert.equal(linkedSettings({ ...env, OPENCOMMS_LIVE: "0" }), null)
  assert.equal(linkedSettings({ ...env, OPENCOMMS_LIVE: undefined, OPENCOMMS_VENDOR_LIVE: "1" }), null)
  assert.throws(() => linkedSettings({ ...env, OPENCOMMS_LIVE: "yes" }), /OPENCOMMS_LIVE/)
  for (const name of [
    "OPENCODE_SERVER_PASSWORD",
    "OPENCODE_SERVER_URL",
    "OPENCOMMS_LIVE_PROJECT",
    "OPENCODE_LIVE_MODEL",
  ])
    assert.throws(() => linkedSettings({ ...env, [name]: "" }), new RegExp(name))
  assert.throws(() => linkedSettings({ ...env, OPENCOMMS_LIVE_PROJECT: "." }), /absolute/)
  assert.throws(
    () => linkedSettings({ ...env, OPENCOMMS_LIVE_PROJECT: join(settings.project, "missing") }),
    /disposable/,
  )
  assert.deepEqual(settings.model, { providerID: "fixture", modelID: "tenant/model" })
  assert.equal(settings.username, "opencode")
  assert.equal(linkedSettings({ ...env, OPENCODE_SERVER_URL: "http://[::1]:4111/" })?.origin, "http://[::1]:4111")
  for (const url of [
    "http://private-fixture@127.0.0.1:4096",
    "http://example.invalid",
    "http://127.0.0.1:4096?private-fixture",
    "http://localhost/test",
    "http://127.0.0.1:4096#fragment",
    "http://127.1:4096",
    "file:///tmp",
  ]) {
    assert.throws(
      () => linkedSettings({ ...env, OPENCODE_SERVER_URL: url }),
      (error) => {
        assert.match(String(error), /loopback/)
        assert.doesNotMatch(String(error), /private-fixture/)
        return true
      },
    )
  }
})

test("Linked OpenCode live clients refuse V2 before reaching a session route", async (t) => {
  const { settings } = fixture(t)
  const paths: string[] = []
  const client = linkedClient(settings, async (input) => {
    paths.push(input instanceof URL ? input.pathname : "session")
    return Response.json({ healthy: true, version: "2.0.0" })
  })
  await assert.rejects(() => listProjectSessions(client, settings.project), /V1/)
  assert.deepEqual(paths, ["/global/health"])
})

test("Linked OpenCode SDK scopes all requests, refuses redirects and removes only confirmed test roots", async (t) => {
  const { settings } = fixture(t)
  const project = settings.project
  const sessions = new Map<string, { id: string; directory: string; title: string }>()
  const deleted: string[] = []
  let calls = 0
  const client = linkedClient(settings, async (input, opts) => {
    if (input instanceof URL && input.pathname === "/global/health") {
      assert.equal(input.searchParams.get("directory"), project)
      assert.equal(opts?.redirect, "error")
      return Response.json({ healthy: true, version: "1.18.25" })
    }
    assert.ok(input instanceof Request)
    const url = new URL(input.url)
    assert.equal(url.origin, settings.origin)
    assert.deepEqual(url.searchParams.getAll("directory"), [project])
    assert.equal(opts?.redirect, "error")
    assert.ok(opts?.signal)
    assert.equal(
      input.headers.get("authorization"),
      "Basic " + Buffer.from("opencode:local-fixture").toString("base64"),
    )
    calls++
    if (url.pathname === "/session") {
      if (input.method === "GET") return Response.json([...sessions.values()])
      const data = (await input.json()) as { title: string }
      const id = "ses_" + sessions.size
      const row = { id, title: data.title, directory: project }
      sessions.set(id, row)
      return Response.json(row)
    }
    const id = url.pathname.split("/")[2]!
    if (input.method === "DELETE") {
      deleted.push(id)
      return Response.json(sessions.delete(id))
    }
    if (url.pathname.endsWith("/message"))
      return Response.json(input.method === "GET" ? [] : { info: { sessionID: id } })
    return Response.json(sessions.get(id))
  })
  await assert.rejects(() => client.session.list({ query: { directory: join(project, "other") } }), /outside/)
  assert.equal(calls, 0)
  await withLinkedPair(client, project, "test", async (a, b) => {
    assert.notEqual(a, b)
    assert.equal((await listProjectSessions(client, project)).length, 2)
    const opts = { path: { id: a }, query: { directory: project } }
    const prompt = await client.session.prompt({
      ...opts,
      body: { model: settings.model, parts: [{ type: "text", text: "fixture" }] },
    })
    assert.equal(prompt.data?.info.sessionID, a)
    assert.deepEqual((await client.session.messages(opts)).data, [])
  })
  assert.deepEqual(deleted.sort(), ["ses_0", "ses_1"])
  assert.equal(sessions.size, 0)
})

test("Linked OpenCode refuses existing sessions and cleans up partial creation without deleting a foreign root", async (t) => {
  const { settings } = fixture(t)
  const project = settings.project
  const root = { id: "ses_fresh", directory: project, title: "test-builder" }
  const removed: string[] = []
  let count = 0
  const client = linkedClient(settings, async (input) => {
    if (input instanceof URL && input.pathname === "/global/health")
      return Response.json({ healthy: true, version: "1.18.25" })
    assert.ok(input instanceof Request)
    const path = new URL(input.url).pathname
    if (path === "/session" && input.method === "GET") return Response.json(count ? [root] : [])
    if (input.method === "POST") {
      count++
      return Response.json(
        count === 1 ? root : { id: "ses_foreign", directory: join(project, "unrelated"), title: "test-reviewer" },
      )
    }
    if (input.method === "DELETE") {
      removed.push(path)
      return Response.json(true)
    }
    return Response.json(root)
  })
  const never = async () => assert.fail("An unverified pair cannot be used")
  await assert.rejects(withLinkedPair(client, project, "test", never), /unique test root/)
  await assert.rejects(withLinkedPair(client, project, "test", never), /already contains sessions/)
  assert.deepEqual(removed, ["/session/ses_fresh"])
  assert.equal(count, 2)
})

test("A second send is judged by its own tool result and the exact recipient", () => {
  const result = { ok: true, data: { message_ids: ["ocm_probe"], recipients: ["b"] } }
  const messages = ["first", "second"].map((id, index) => ({
    info: { role: "assistant", sessionID: "a", parentID: id, id: "assistant-" + id },
    parts: [
      {
        type: "tool",
        sessionID: "a",
        messageID: "assistant-" + id,
        tool: "opencomms_send",
        state: { status: "completed", output: JSON.stringify(index ? { ok: false, message: "paused" } : result) },
      },
    ],
  })) as unknown as SessionMessagesResponse
  const first = toolForPrompt(messages, "a", "first", "opencomms_send")
  assert.ok(first)
  assert.equal(sentMessage(first, "b"), "ocm_probe")
  assert.throws(() => sentMessage(first, "c"), /intended recipient/)
  assert.equal(toolForPrompt(messages, "a", "second", "opencomms_send")?.ok, false)
  assert.equal(toolForPrompt(messages, "b", "second", "opencomms_send"), null)
  assert.equal(toolForPrompt(messages, "a", "unrelated", "opencomms_send"), null)
  assert.throws(() => toolForPrompt([...messages, ...messages], "a", "first", "opencomms_send"), /Ambiguous/)
})

test("Autonomous handover requires the exact framed content in the recorded recipient's user turn", () => {
  const message = {
    message_id: "ocm_probe",
    sender_session_id: "a",
    recipient_session_id: "b",
    sender_role: "Builder",
    content: "wake-token",
    message_type: "manual",
    reply_to: null,
    hop_count: 0,
    delivery_status: "delivered",
  } as MessageEnvelope
  const transcript = (text: string, sessionID = "b") =>
    [
      {
        info: { id: "prompt", sessionID, role: "user" },
        parts: [{ messageID: "prompt", type: "text", sessionID, text }],
      },
    ] as unknown as SessionMessagesResponse
  const frame = formatUntrustedMessage(message, "review")
  assert.equal(receivedFrame(transcript(frame), message, "review"), "prompt")
  assert.equal(receivedFrame(transcript(frame, "a"), message, "review"), null)
  assert.equal(receivedFrame(transcript(message.content), message, "review"), null)
  assert.equal(receivedFrame(transcript(frame), { ...message, delivery_status: "pending" }, "review"), null)
  assert.equal(receivedFrame(transcript(frame), { ...message, message_id: "ocm_other" }, "review"), null)
  assert.equal(receivedFrame(transcript(frame), message, "different"), null)
})
