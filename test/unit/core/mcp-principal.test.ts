/** Check authorization at dispatch and keep approval tokens out of responses and logs. */

import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { OrchestratorStore } from "../../../src/orchestrator/state.js"
import { OrchestratorApi } from "../../../src/orchestrator/api.js"
import { createOrchestratorFeed } from "../../../src/orchestrator/events.js"
import { orchestratorTools } from "../../../src/mcp/orchestrator-tools.js"
import { authorizePrincipal, pinClass } from "../../../src/mcp/principal.js"

function projectWithPin(principal: "member" | "operator"): string {
  const dir = mkdtempSync(join(tmpdir(), "ocm-mcp-"))
  const identityDir = join(dir, ".opencomms", "pins")
  mkdirSync(identityDir, { recursive: true })
  writeFileSync(
    join(identityDir, "member_test01.json"),
    JSON.stringify({ member_id: "member_test01", host: "mcp", principal }),
    "utf8",
  )
  return dir
}

const ENV = { OPENCOMMS_MEMBER_ID: "member_test01" }

test("M4.6 principal: pin class read + member default (additive backfill)", () => {
  const dir = projectWithPin("operator")
  try {
    assert.equal(pinClass(dir, "member_test01"), "operator")
    assert.equal(
      authorizePrincipal({ projectDir: dir, env: ENV, admin: false, required: "operator", state: { channels: {} } }).ok,
      false,
      "a project file alone must not grant operator authority",
    )
    assert.equal(pinClass(dir, "member_absent"), "member")
    writeFileSync(join(dir, ".opencomms", "pins", "member_bad.json"), "{broken", "utf8")
    assert.equal(pinClass(dir, "member_bad"), "member")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("M4.6 condition A: member-class pin invoking an operator tool is DENIED at dispatch", () => {
  const dir = projectWithPin("member")
  try {
    const auth = authorizePrincipal({
      projectDir: dir,
      env: ENV,
      admin: false,
      required: "operator",
      state: { channels: {} },
    })
    assert.equal(auth.ok, false)
    if (!auth.ok) assert.match(auth.message, /operator-class/)
    const withAdmin = authorizePrincipal({
      projectDir: dir,
      env: ENV,
      admin: true,
      required: "operator",
      state: { channels: {} },
    })
    assert.ok(withAdmin.ok)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("M4.6 condition B: --admin gate has both deny paths (no flag / no operator identity)", () => {
  const dir = projectWithPin("member")
  try {
    const noAdmin = authorizePrincipal({
      projectDir: dir,
      env: ENV,
      admin: false,
      required: "operator",
      state: { channels: {} },
    })
    assert.equal(noAdmin.ok, false)
    const adminUpgrade = authorizePrincipal({
      projectDir: dir,
      env: ENV,
      admin: true,
      required: "operator",
      state: { channels: {} },
    })
    assert.ok(adminUpgrade.ok)
    assert.equal((adminUpgrade as { principal?: string }).principal, "operator")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("M4.6 condition C: human-present token flows through the OrchestratorApi gate; token never lands in output", async () => {
  const dir = projectWithPin("member")
  try {
    const store = new OrchestratorStore(dir)
    const deps = {
      projectDir: dir,
      servePassword: () => "x",
      serveModel: () => "opencode/big-pickle",
      servePort: () => 0,
      withLock: (fn: () => unknown) => store.withLock(fn),
      loadOrchestrator: () => store.load(),
      saveOrchestrator: (s: unknown) => store.save(s as never),
      feed: createOrchestratorFeed(async (fn) => {
        const s = store.load()
        const seq = fn(s)
        store.save(s)
        return seq
      }),
      projectId: () => null,
    } as ConstructorParameters<typeof OrchestratorApi>[0]
    const api = new OrchestratorApi(deps)
    const token = store.load().trust.owner_confirm_token
    const tools = orchestratorTools(api, false)
    const approve = tools.find((t) => t.name === "opencomms_node_approve")
    assert.ok(approve, "node_approve missing from the tool registry")
    const noToken = await approve.execute({ node_id: "node_x" })
    assert.ok(noToken.isError)
    assert.match(noToken.text, /Owner approval required/)
    const wrong = await approve.execute({ node_id: "node_x", confirm_token: "wrong" })
    assert.ok(wrong.isError)
    assert.match(wrong.text, /Owner approval required/)
    const withToken = await approve.execute({ node_id: "node_x", confirm_token: token })
    assert.ok(!withToken.text.includes(token), "raw confirm token leaked into the tool output")
    const events = store.load().events
    assert.ok(events.some((e) => e.type === "trust_denied"))
    assert.ok(!events.some((e) => JSON.stringify(e).includes(token)))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("M4.6 registry: tool list is identity-scoped (member pin sees no operator tools)", () => {
  const dir = projectWithPin("member")
  try {
    const store = new OrchestratorStore(dir)
    const deps = {
      projectDir: dir,
      servePassword: () => "x",
      serveModel: () => undefined,
      servePort: () => 0,
      withLock: (fn: () => unknown) => store.withLock(fn),
      loadOrchestrator: () => store.load(),
      saveOrchestrator: (s: unknown) => store.save(s as never),
      feed: createOrchestratorFeed(async (fn) => {
        const s = store.load()
        const seq = fn(s)
        store.save(s)
        return seq
      }),
      projectId: () => null,
    } as ConstructorParameters<typeof OrchestratorApi>[0]
    const api = new OrchestratorApi(deps)
    const memberTools = orchestratorTools(api, false).map((t) => t.name)
    assert.ok(
      memberTools.includes("opencomms_node_approve"),
      "human-present tools are always listed (token-gated at call)",
    )
    assert.ok(!memberTools.includes("opencomms_agent_create"), "member-class instance must not see operator tools")
    const operatorRegistry = orchestratorTools(api, true)
    const operatorTools = operatorRegistry.filter((t) => !t.unavailable).map((t) => t.name)
    assert.equal(operatorRegistry.find((t) => t.name === "opencomms_agent_create")?.unavailable, true)
    assert.ok(!operatorTools.includes("opencomms_agent_create"))
    assert.ok(operatorTools.includes("opencomms_task_assign"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("M4.6 wiring: the production MCP server registry includes the orchestrator tools (P2 wiring gap)", async () => {
  // Probe the production registry over stdio rather than calling the tool factory directly.
  const dir = projectWithPin("member")
  try {
    const { spawnSync } = await import("node:child_process")
    const serverTarget = fileURLToPath(new URL("../../../src/mcp/main.js", import.meta.url))
    const messages = [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "probe", version: "0" } },
      },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    ]
    const child = spawnSync(process.execPath, [serverTarget, dir, "--host", "mcp", "--admin"], {
      cwd: dir,
      env: { SystemRoot: process.env.SystemRoot, OPENCOMMS_MEMBER_ID: "member_test01" },
      input: messages.map((message) => JSON.stringify(message) + "\n").join(""),
      encoding: "utf8",
      windowsHide: true,
      timeout: 10_000,
    })
    assert.equal(child.status, 0, child.error?.message ?? child.stderr)
    const lines = child.stdout
      .split("\n")
      .filter((l) => l.includes(String.fromCharCode(34) + "result" + String.fromCharCode(34)))
    const toolsLine = lines.at(-1)
    assert.ok(toolsLine, "no tools/list response from the MCP server")
    const parsed = JSON.parse(toolsLine)
    const names = (parsed.result?.tools ?? []).map((t: { name: string }) => t.name)
    assert.ok(names.includes("opencomms_agent_list"))
    assert.ok(names.includes("opencomms_agent_status"))
    for (const action of ["create", "stop", "restart"])
      assert.ok(!names.includes("opencomms_agent_" + action), "Standalone MCP cannot manage provider processes.")
    assert.ok(names.includes("opencomms_task_assign"))
    assert.ok(names.includes("opencomms_node_approve"))
    assert.ok(names.includes("opencomms_send"))
    assert.ok(names.length >= 21, `expected >= 21 tools after retiring three lifecycle methods, got ${names.length}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
