/** Standalone MCP can read durable records. It does not own a managed runtime. */
import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { pinPayload } from "../../../src/mcp/identity.js"
import { orchestratorTools } from "../../../src/mcp/orchestrator-tools.js"
import type { OrchestratorApi } from "../../../src/orchestrator/api.js"

const main = fileURLToPath(new URL("../../../src/mcp/main.js", import.meta.url))
const member = "fixture-member"
const lifecycle = [
  {
    name: "opencomms_agent_create",
    arguments: { name: "worker", role: "Engineer", role_prompt: "Test", model: "test/model" },
  },
  { name: "opencomms_agent_stop", arguments: { agent_id: "agt_test" } },
  { name: "opencomms_agent_restart", arguments: { agent_id: "agt_test" } },
]
const _meta = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
}

function probe(host: string, admin: boolean, expectedNative?: string, native?: string) {
  const dir = mkdtempSync(join(tmpdir(), "ocm-mcp-caps-"))
  try {
    const pins = join(dir, ".opencomms", "pins")
    mkdirSync(pins, { recursive: true })
    const pin = join(pins, member + ".json")
    const text = pinPayload(dir, member, host, expectedNative)
    writeFileSync(pin, text)
    const requests = [
      { method: "tools/list", params: {} },
      { method: "tools/list", params: { _meta } },
      ...lifecycle.map((params) => ({ method: "tools/call", params })),
      { method: "tools/call", params: { ...lifecycle[0], _meta } },
    ]
    const child = spawnSync(process.execPath, [main, dir, "--host", host, ...(admin ? ["--admin"] : [])], {
      cwd: dir,
      env: { SystemRoot: process.env.SystemRoot, OPENCOMMS_MEMBER_ID: member, CODEX_THREAD_ID: native },
      input: requests.map((r, id) => JSON.stringify({ id, jsonrpc: "2.0", ...r }) + "\n").join(""),
      encoding: "utf8",
      windowsHide: true,
      timeout: 10_000,
    })
    assert.equal(child.status, 0, child.error?.message ?? child.stderr)
    assert.deepEqual(readdirSync(join(dir, ".opencomms")), ["pins"])
    assert.deepEqual(readdirSync(pins), [member + ".json"])
    assert.equal(readFileSync(pin, "utf8"), text)
    const replies = child.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    assert.deepEqual(
      replies.map((r) => r.id),
      requests.map((_, i) => i),
    )
    const tools = replies[0].result.tools.map((t: { name: string }) => t.name)
    assert.deepEqual(replies[0].result.tools, replies[1].result.tools)
    for (const { name } of lifecycle) assert.ok(!tools.includes(name))
    assert.ok(tools.includes("opencomms_agent_list"))
    assert.ok(tools.includes("opencomms_agent_status"))
    assert.ok(!child.stderr.includes(member))
    return { tools, calls: replies.slice(2), log: child.stderr }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test("standalone MCP admin sees task assignment and gets typed guidance for cached managed lifecycle calls", () => {
  const { tools, calls, log } = probe("mcp", true)
  assert.ok(tools.includes("opencomms_task_assign"))
  assert.match(log, /routing checks: passed.*native ID: unavailable.*admin: yes.*authentication: unverified/)
  for (const reply of calls) {
    assert.equal(reply.result.isError, true)
    const payload = JSON.parse(reply.result.content[0].text)
    assert.equal(payload.ok, false)
    assert.equal(payload.code, "unsupported")
    assert.match(payload.message, /active OpenComms controller.*operator console/)
  }
})

for (const [host, admin] of [
  ["mcp", false],
  ["chatgpt", true],
  ["claude-desktop", true],
] as const) {
  test("standalone MCP retains member-only discovery and authorization for " + host, () => {
    const { tools, calls, log } = probe(host, admin)
    assert.ok(!tools.includes("opencomms_task_assign"))
    assert.match(log, /admin: no/)
    for (const reply of calls) assert.equal(reply.error.code, -32602)
  })
}

test("configured member with conflicting native identity never reports a successful routing check", () => {
  const { tools, calls, log } = probe("codex", true, "expected-native", "different-native")
  assert.ok(!tools.includes("opencomms_task_assign"))
  assert.match(log, /member: configured.*routing checks: failed.*native ID: supplied.*admin: no/)
  assert.doesNotMatch(log, /expected-native|different-native/)
  for (const reply of calls) assert.equal(reply.error.code, -32602)
})

test("standalone MCP forwards typed backend errors without attached data", async () => {
  const api = {
    listAgents: () => ({ ok: false, code: "temporarily_unavailable", message: "Try again.", data: { private: true } }),
  } as unknown as OrchestratorApi
  const list = orchestratorTools(api, true).find((tool) => tool.name === "opencomms_agent_list")!
  const payload = await list.execute({})
  assert.equal(payload.isError, true)
  assert.deepEqual(JSON.parse(payload.text), { ok: false, code: "temporarily_unavailable", message: "Try again." })
})
