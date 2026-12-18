/** Only disposable projects, local metadata and synthetic health reports. No host launches. */
import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import {
  integrationsOverview,
  integrationsListSync,
  integrationAction,
  projectBootstrap,
} from "../../../src/gui/integrations.js"
import { registerProjectMember } from "../../../src/integrations/member-registration.js"
import { MCP_PROFILE_HOSTS } from "../../../src/integrations/mcp-profiles.js"
import {
  inspectConnectorHosts,
  projectVerification,
  type ConnectorVerification,
} from "../../../src/integrations/verification.js"
import { removeIntegrationMarker, updateIntegrationMarker } from "../../../src/integrations/versioning.js"
import { OrchestratorStore, newAgentId, type AgentRecord } from "../../../src/orchestrator/state.js"
import { withProjectLock } from "../../../src/core/project-lock.js"
import { createDefaultManager } from "../../../src/integrations/registry.js"
import { VERSION } from "../../../src/version.js"
import { startGuiServer } from "../../../src/gui/server.js"
import { dispatchBridgeCommand } from "../../../src/orchestrator/bridge.js"

const secret = "private-fixture-material"
const installers = ["opencode", "claude-code", "codex", "claude-desktop", "chatgpt", "gemini-cli"]

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "oc-integration-stages-"))
  const project = join(root, "work")
  const elsewhere = join(root, "other")
  const bin = join(root, "bin")
  for (const folder of [project, elsewhere, bin]) mkdirSync(folder)
  const original = new Map<string, string | undefined>()
  for (const key of [
    "PATH",
    "APPDATA",
    "OPENCOMMS_ACP_COMMAND",
    "OPENCOMMS_OPENCODE_BIN",
    "OPENCOMMS_ORCH_SERVE_MODEL",
    "OPENCOMMS_CODEX_APP_SERVER_BIN",
    "OPENCOMMS_CONFIG_DIR",
  ]) {
    original.set(key, process.env[key])
    delete process.env[key]
  }
  process.env.PATH = bin
  process.env.APPDATA = bin
  process.env.OPENCOMMS_CONFIG_DIR = join(root, "settings")
  const network = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("A passive inspection must not use the network.")
  })
  t.after(() => {
    for (const [key, value] of original)
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    rmSync(root, { recursive: true, force: true })
    assert.equal(network.mock.callCount(), 0)
  })
  return { root, project, elsewhere, bin }
}

function get(rows: ConnectorVerification[], id: string) {
  const row = rows.find((item) => item.id === id)
  assert.ok(row, "missing connector " + id)
  return row
}

function unverified(row: ConnectorVerification) {
  for (const field of [
    "runtime_reachable",
    "authentication_verified",
    "model_communication_verified",
    "capabilities_verified",
  ] as const)
    assert.equal(row.stages[field], null, row.id + " " + field)
  assert.deepEqual(row.verified_capabilities, [])
}

function agent(project: string, host = "codex", time: number | null = Date.now()) {
  const store = new OrchestratorStore(project)
  const state = store.load()
  const id = newAgentId()
  const record: AgentRecord = {
    id,
    name: "Test",
    host,
    runtime: host,
    role: "Worker",
    role_prompt: secret,
    designated: null,
    node_id: state.local_node_id,
    worktree: project,
    status: "idle",
    member_id: "managed_" + id,
    host_session_id: "session_" + id,
    channel_ids: [],
    created_at: Date.now(),
    last_heartbeat: time,
    spawn_cmd_redacted: secret,
    restart_count: 0,
    model: null,
  }
  state.agents.push(record)
  store.save(state)
  const health = {
    configuration_detected: true,
    configuration_validated: true,
    runtime_reachable: true,
    account_reported: true,
    authentication_verified: true,
    model_communication_verified: true,
    model: secret,
    detail: secret,
    active_turn_id: secret,
    usage: null,
  }
  return { ...record, mode: "managed", health }
}

test("Integration stages are read-only and distinguish registered adapters, managed transports and manual profiles", async (t) => {
  const { project } = fixture(t)
  const overview = await integrationsOverview(project)
  const bootstrap = await projectBootstrap(project)
  assert.deepEqual(
    overview.hosts.map((h) => h.id),
    installers,
  )
  assert.deepEqual(bootstrap.connectors, overview.connectors)
  assert.deepEqual(await projectVerification(project), overview.connectors)
  assert.equal(bootstrap.provider, null)
  assert.equal(bootstrap.action, "install")
  assert.equal(overview.connectors.length, installers.length + 3 + MCP_PROFILE_HOSTS.length)
  assert.equal(new Set(overview.connectors.map((row) => row.id)).size, overview.connectors.length)
  for (const row of overview.connectors) {
    unverified(row)
    assert.equal(row.binding_guidance, undefined, row.id)
    assert.equal(row.observed_at, null)
    assert.ok(row.requirements.length && row.guidance.length && row.trust && row.transport)
    assert.match(row.documentation, /^https:\/\//)
    assert.equal(row.stages.configuration_detected, row.mode === "profile" ? null : false, row.id)
    assert.equal(row.stages.configuration_validated, null, row.id)
  }
  for (const host of overview.hosts) {
    assert.equal(host.verification.id, host.id)
    assert.equal(host.onboarding.connection, "unknown")
    assert.equal(host.onboarding.round_trip, "unverified")
    assert.equal(host.onboarding.authentication, "unknown")
  }
  assert.deepEqual(readdirSync(project), [], "inspection may not create an owner document")
})

test("Integration stages preserve profiles as explicit exports without native identity or installation actions", async (t) => {
  const { project } = fixture(t)
  const rows = await projectVerification(project)
  for (const host of MCP_PROFILE_HOSTS) {
    const row = get(rows, host)
    assert.equal(row.mode, "profile")
    assert.deepEqual(row.supported_capabilities, ["export_mcp_profile"])
    assert.ok(row.guidance[0]!.includes("mcp-profile " + host))
    assert.equal((await integrationAction(project, host, "install")).ok, false)
  }
  assert.match(get(rows, "roo").name, /archived/i)
  assert.match(get(rows, "windsurf-cascade").name, /legacy/i)
  assert.equal(get(rows, "acp").mode, "managed")
  assert.equal(get(rows, "acp").supported_capabilities.includes("resume"), false)
  assert.deepEqual(readdirSync(project), [])
})

test("Integration stages only detect actual executables in absolute PATH directories", async (t) => {
  const { project, bin } = fixture(t)
  const file = join(bin, process.platform === "win32" ? "claude.cmd" : "claude")
  writeFileSync(file, "inert fixture")
  chmodSync(file, 0o700)
  mkdirSync(join(bin, process.platform === "win32" ? "codex.exe" : "codex"))
  process.env.PATH = ["", ".", "relative", bin].join(delimiter)
  const rows = await projectVerification(project)
  assert.equal(get(rows, "claude-code").application, "detected")
  assert.equal(get(rows, "codex").application, "not_detected")
  assert.equal(get(rows, "claude-desktop").application, "unknown")
  assert.equal(get(rows, "claude-code").stages.configuration_detected, false)
  unverified(get(rows, "claude-code"))
  assert.deepEqual(readdirSync(project), [])
})

test("linked OpenCode exposes a non-consuming preview and owner delivery separately from MCP pull", async (t) => {
  const { project } = fixture(t)
  const rows = await projectVerification(project)
  const plugin = get(rows, "opencode")
  assert.deepEqual(plugin.supported_capabilities, ["send", "inbox_preview", "push", "identity"])
  assert.match(plugin.guidance.join(" "), /previews pending messages/i)
  for (const id of ["opencode", "opencode-managed"]) {
    const host = get(rows, id)
    assert.match(host.requirements.join(" "), />=1\.18\.0 and <2/)
    unverified(host)
  }
  assert.ok(get(rows, "codex").supported_capabilities.includes("pull"))
  assert.deepEqual(readdirSync(project), [])
})

test("Integration stages validate static managed launch settings without running executables", async (t) => {
  const { project } = fixture(t)
  process.env.OPENCOMMS_CODEX_APP_SERVER_BIN = process.execPath
  process.env.OPENCOMMS_ACP_COMMAND = JSON.stringify(process.execPath.replaceAll("\\", "/")) + " --fixture " + secret
  process.env.OPENCOMMS_OPENCODE_BIN = process.execPath
  process.env.OPENCOMMS_ORCH_SERVE_MODEL = "fixture/worker"
  const rows = await projectVerification(project)
  for (const id of ["codex-managed", "opencode-managed", "acp"]) {
    const row = get(rows, id)
    assert.equal(row.mode, "managed")
    assert.equal(row.application, "detected", row.detail)
    assert.equal(row.stages.configuration_detected, true)
    assert.equal(row.stages.configuration_validated, true, row.detail)
    unverified(row)
  }
  assert.equal(get(rows, "codex").stages.configuration_detected, false)
  assert.equal(get(rows, "opencode").stages.configuration_detected, false)
  assert.equal(JSON.stringify(rows).includes(secret), false)
  assert.equal(JSON.stringify(rows).includes(process.execPath), false)
  assert.deepEqual(readdirSync(project), [])
})

test("Integration stages reject invalid managed settings without echoing command arguments", async (t) => {
  const { project } = fixture(t)
  process.env.OPENCOMMS_CODEX_APP_SERVER_BIN = "relative-" + secret
  process.env.OPENCOMMS_ACP_COMMAND = '"unterminated ' + secret
  process.env.OPENCOMMS_OPENCODE_BIN = process.execPath
  process.env.OPENCOMMS_ORCH_SERVE_MODEL = secret
  const rows = await projectVerification(project)
  for (const id of ["codex-managed", "opencode-managed", "acp"]) {
    const row = get(rows, id)
    assert.equal(row.stages.configuration_detected, true)
    assert.equal(row.stages.configuration_validated, false)
    unverified(row)
  }
  assert.equal(JSON.stringify(rows).includes(secret), false)
})

for (const id of ["claude-code", "codex", "gemini-cli"]) {
  test(
    "Integration stages require a member to finish " + id + " configuration and keep runtime evidence separate",
    async (t) => {
      const { project } = fixture(t)
      const installed = await integrationAction(project, id, "install")
      assert.ok(installed.ok, installed.warnings.join(" "))
      const before = await integrationsOverview(project)
      const unbound = get(before.connectors, id)
      assert.equal(unbound.stages.configuration_detected, true)
      assert.equal(unbound.stages.configuration_validated, false)
      assert.match(unbound.detail, /install-member/)
      const host = before.hosts.find((h) => h.id === id)!
      assert.equal(host.actions.repair, false)
      assert.equal(host.requires_member, true)
      assert.equal(
        (await integrationAction(project, id, "repair")).ok,
        false,
        "A placeholder requires a local operator decision",
      )
      const pinned = registerProjectMember(project, { host: id, memberId: "review-sample" })
      assert.ok(pinned.ok, pinned.ok ? "" : pinned.reason)
      const after = await projectBootstrap(project)
      assert.equal(after.provider, id)
      assert.equal(after.integration, "current")
      const linked = get(after.connectors, id)
      assert.equal(linked.stages.configuration_validated, true)
      for (const row of [unbound, linked]) {
        if (id === "gemini-cli") {
          assert.equal(row.binding_guidance, undefined)
          continue
        }
        const guidance = row.binding_guidance ?? ""
        assert.match(guidance, /--bind-current/)
        assert.match(guidance, /File checks cannot confirm session identity/)
        assert.match(guidance, /approved shell at the project root/)
        assert.match(guidance, /stop and check the original session\. Never guess an ID/)
        assert.match(guidance, /opencomms doctor and verify a targeted reply/)
        assert.equal(guidance.includes("CLAUDE_CODE_SESSION_ID"), id === "claude-code")
        assert.equal(guidance.includes("CODEX_THREAD_ID"), id === "codex")
        if (row === linked) assert.match(guidance, /same member ID and add --bind-current/)
        else assert.match(guidance, /add --bind-current to the install-member command/)
      }
      for (const row of after.connectors.filter((row) => row.id !== id))
        assert.equal(row.binding_guidance, undefined, row.id)
      unverified(linked)
      assert.equal((await integrationAction(project, id, "verify")).ok, true)
      unverified(get(await projectVerification(project), id))
    },
  )
}

test("Existing-session guidance waits for an intact current installation before suggesting registration", async (t) => {
  const { project } = fixture(t)
  const id = "codex"
  assert.ok((await integrationAction(project, id, "install")).ok)
  const check = async (reason: RegExp) => {
    const result = await integrationsOverview(project)
    const row = get(result.connectors, id)
    const host = result.hosts.find((entry) => entry.id === id)!
    assert.equal(row.binding_guidance, undefined)
    assert.equal(host.requires_member, false)
    assert.match(row.detail, reason)
    assert.doesNotMatch([...host.issues, ...row.guidance].join(" "), /install-member|--bind-current/)
    unverified(row)
  }
  removeIntegrationMarker(project, id)
  await check(/doctor/)
  for (const [version, reason] of [
    ["1.0.0", /doctor/],
    ["999.0.0", /Do not downgrade/],
    ["invalid", /invalid version/],
  ] as const) {
    updateIntegrationMarker(project, id, { version })
    await check(reason)
  }
  updateIntegrationMarker(project, id, { version: VERSION })
  assert.ok(get(await projectVerification(project), id).binding_guidance)
  writeFileSync(join(project, ".opencomms", "opencomms-mcp.mjs"), "fixture with local changes")
  await check(/doctor/)
  writeFileSync(join(project, ".opencomms", "integration.json"), "{")
  await check(/malformed/)
})

test("Existing-session guidance excludes machine scope, outdated files and inconsistent installed reports", async (t) => {
  const { project } = fixture(t)
  const manager = createDefaultManager()
  const original = manager.get("claude-code")!
  for (const [scope, status, issues] of [
    ["machine", "installed", []],
    ["project", "outdated", []],
    ["project", "installed", ["Host files need attention"]],
  ] as const) {
    manager.register({
      ...original,
      scope,
      detect: async () => ({ status, issues: [...issues], installedVersion: VERSION, details: [] }),
    })
    const { hosts } = await inspectConnectorHosts(project, undefined, manager)
    const row = hosts.find((entry) => entry.id === original.id)!.verification
    assert.equal(row.binding_guidance, undefined)
    if (issues.length) {
      assert.equal(row.stages.configuration_validated, false)
      assert.match(row.detail, /doctor/)
    }
  }
})

test("Integration stages scope a packaged extension and a scaffold to offline artifacts", async (t) => {
  const { project } = fixture(t)
  for (const id of ["claude-desktop", "chatgpt"]) {
    const report = await integrationAction(project, id, "install")
    assert.ok(report.ok, report.warnings.join(" "))
    const row = get(await projectVerification(project), id)
    assert.equal(row.stages.configuration_validated, true)
    assert.equal(row.mode, id === "chatgpt" ? "scaffold" : "extension")
    assert.match(row.detail, /only/)
    unverified(row)
    if (id === "chatgpt") {
      assert.deepEqual(row.supported_capabilities, ["deployment_preflight"])
      assert.match(row.trust, /principal/)
      assert.match(row.requirements.join(" "), /HTTPS/)
    }
  }
})

test("Integration stages accept current scoped managed Codex health without promoting linked sessions", async (t) => {
  const { project } = fixture(t)
  process.env.OPENCOMMS_CODEX_APP_SERVER_BIN = process.execPath
  const live = agent(project)
  const before = Date.now()
  const overview = await integrationsOverview(project, [live])
  const row = get(overview.connectors, "codex-managed")
  assert.equal(row.stages.runtime_reachable, true)
  assert.equal(row.stages.authentication_verified, true)
  assert.equal(row.stages.model_communication_verified, true)
  assert.equal(row.stages.capabilities_verified, true)
  assert.deepEqual(row.verified_capabilities, ["push"])
  assert.ok(row.observed_at && row.observed_at >= before && row.observed_at <= Date.now())
  const host = overview.hosts.find((h) => h.id === "codex")!
  unverified(host.verification)
  assert.equal(host.onboarding.connection, "unknown")
  const bootstrap = await projectBootstrap(project, [live])
  assert.equal(get(bootstrap.connectors, "codex-managed").stages.runtime_reachable, true)
  unverified(get(bootstrap.connectors, "codex"))
  for (const value of [secret, live.id, live.host_session_id!])
    assert.equal(JSON.stringify([overview, bootstrap]).includes(value), false)
  unverified(get(await projectVerification(project), "codex-managed"))
})

test("Integration stages discard stale routes, unrelated projects and mismatched snapshots", async (t) => {
  const { project, elsewhere } = fixture(t)
  const live = agent(project)
  for (const input of [
    null,
    live,
    [null],
    [live, live],
    [{ ...live, mode: "linked" }],
    [{ ...live, host: "opencode" }],
    [{ ...live, runtime: "opencode" }],
    [{ ...live, node_id: "remote" }],
    [{ ...live, member_id: "different" }],
    [{ ...live, host_session_id: "different" }],
    [{ ...live, restart_count: 1 }],
    [{ ...live, worktree: elsewhere }],
    [{ ...live, status: "stale" }],
    [{ ...live, lifecycle_operation: { kind: "restart" } }],
    [{ ...live, health: { ...live.health, runtime_reachable: false } }],
    [{ ...live, health: { ...live.health, runtime_reachable: "true" } }],
  ]) {
    unverified(get(await projectVerification(project, input), "codex-managed"))
  }
  unverified(get(await projectVerification(elsewhere, [live]), "codex-managed"))
  const store = new OrchestratorStore(project)
  await store.update((state) => {
    state.coordination = { stopped: true, emergency_paused_channels: [] }
  })
  unverified(get(await projectVerification(project, [live]), "codex-managed"))
})

test("Integration stages never combine account and response evidence from different processes", async (t) => {
  const { project } = fixture(t)
  const logged = agent(project)
  logged.health.model_communication_verified = false
  logged.health.authentication_verified = false
  const reachable = get(await projectVerification(project, [logged]), "codex-managed")
  assert.equal(reachable.stages.runtime_reachable, true)
  assert.equal(reachable.stages.model_communication_verified, null)
  assert.equal(reachable.stages.authentication_verified, null)
  assert.equal(reachable.stages.capabilities_verified, null)
  const local = agent(project)
  local.health.account_reported = false
  local.health.authentication_verified = false
  for (const input of [
    [logged, local],
    [local, logged],
  ]) {
    const row = get(await projectVerification(project, input), "codex-managed")
    assert.equal(row.stages.model_communication_verified, true)
    assert.equal(row.stages.authentication_verified, null)
    assert.deepEqual(row.verified_capabilities, ["push"])
  }
})

test("Integration stages keep historical heartbeats separate from current runtime verification", async (t) => {
  const { project } = fixture(t)
  const active = agent(project, "opencode")
  const future = agent(project, "acp", Date.now() + 60_000)
  const stale = agent(project, "acp", Date.now() - 60_000)
  const rows = await projectVerification(project, [future, active, stale])
  const server = get(rows, "opencode-managed")
  assert.equal(server.observed_at, active.last_heartbeat)
  assert.equal(get(rows, "opencode").observed_at, null)
  assert.equal(get(rows, "acp").observed_at, null)
  for (const item of rows) unverified(item)
})

test("Integration stages distinguish marker-only records, incompatible versions and verified configuration", async (t) => {
  const { project } = fixture(t)
  updateIntegrationMarker(project, "opencode", { version: VERSION })
  const summary = integrationsListSync(project).find((h) => h.id === "opencode")!
  assert.equal(summary.installedVersion, VERSION)
  assert.equal(summary.status, "unknown")
  const absent = get(await projectVerification(project), "opencode")
  assert.notEqual(absent.stages.configuration_validated, true)
  assert.ok((await integrationAction(project, "opencode", "install")).ok)
  for (const version of ["999.0.0", secret]) {
    updateIntegrationMarker(project, "opencode", { version })
    const overview = await integrationsOverview(project)
    const row = overview.hosts.find((h) => h.id === "opencode")!
    assert.equal(row.verification.stages.configuration_validated, null)
    assert.ok(Object.values(row.actions).every((enabled) => !enabled))
    for (const action of ["install", "update", "repair", "verify", "uninstall"]) {
      const outcome = await integrationAction(project, "opencode", action)
      assert.equal(outcome.ok, false)
      assert.equal(JSON.stringify(outcome).includes(secret), false)
    }
    assert.deepEqual(await projectVerification(project), overview.connectors)
    const advice = await projectBootstrap(project)
    assert.equal(advice.integration, "incompatible")
    assert.equal(JSON.stringify([advice, overview, integrationsListSync(project)]).includes(secret), false)
  }
})

test("Integration actions recheck the operator selection after acquiring the project writer lease", async (t) => {
  const { project } = fixture(t)
  const id = "chatgpt"
  const first = () => integrationAction(project, id, "install", { status: "absent", installed_version: null })
  const race = await Promise.all([first(), first()])
  assert.equal(race.filter((x) => x.ok).length, 1)
  assert.match(race.find((x) => !x.ok)!.warnings.join(" "), /changed/)
  assert.equal(
    (await integrationAction(project, id, "uninstall", { status: "installed", installed_version: "0.0.1" })).ok,
    false,
  )
  assert.equal((await integrationAction(project, id, "uninstall", null)).ok, false)
  updateIntegrationMarker(project, id, { version: "0.0.1" })
  const observed = (await integrationsOverview(project)).hosts.find((h) => h.id === id)!
  assert.equal(observed.actions.update, true)
  let requested!: ReturnType<typeof integrationAction>
  await withProjectLock(join(project, ".opencomms"), async () => {
    requested = integrationAction(project, id, "update", {
      status: observed.status,
      installed_version: observed.installedVersion,
    })
    // Give the pending action a chance to request the lock before the current writer removes the files.
    await new Promise((resolve) => setImmediate(resolve))
    const other = createDefaultManager().get(id)!
    const removal = await other.uninstall!({ projectDir: project, currentVersion: VERSION })
    assert.ok(removal.ok, removal.warnings.join(" "))
  })
  const result = await requested
  assert.equal(result.ok, false)
  assert.match(result.warnings.join(" "), /changed/)
  assert.equal((await integrationsOverview(project)).hosts.find((h) => h.id === id)!.status, "absent")
  assert.equal((await integrationAction(project, id, "update")).ok, false, "Legacy update cannot reinstall")
})

test("Integration stages reject malformed state and parser excerpts without mutation or disclosure", async (t) => {
  const { project } = fixture(t)
  const dir = join(project, ".opencomms")
  mkdirSync(dir)
  mkdirSync(join(project, ".codex"))
  writeFileSync(join(project, ".codex/config.toml"), "[mcp_servers.opencomms]\ninvalid = " + secret)
  writeFileSync(join(dir, "state.json"), '{"schema_version":2,"password":"' + secret + '"}')
  const before = readdirSync(dir)
  const result = await projectBootstrap(project)
  assert.equal(result.integration, "incompatible")
  assert.equal(result.action, "continue")
  assert.match(result.message, /doctor/)
  assert.equal(get(result.connectors, "codex").stages.configuration_validated, false)
  assert.equal(JSON.stringify([result, await integrationsOverview(project)]).includes(secret), false)
  assert.deepEqual(readdirSync(dir), before)
  const attempted = await integrationAction(project, "codex", "repair")
  assert.equal(attempted.ok, false)
  assert.equal(JSON.stringify(attempted).includes(secret), false)
  assert.equal(
    readFileSync(join(project, ".codex/config.toml"), "utf8"),
    "[mcp_servers.opencomms]\ninvalid = " + secret,
  )
})

test("Integration stages leave linked metadata and legacy paths untouched", async (t) => {
  const { project, elsewhere } = fixture(t)
  const state = join(elsewhere, "state.json")
  const content = JSON.stringify({ schema_version: 1, channels: {}, value: secret })
  writeFileSync(state, content)
  symlinkSync(elsewhere, join(project, ".opencode-comms"), process.platform === "win32" ? "junction" : "dir")
  const legacy = await projectBootstrap(project)
  assert.equal(legacy.integration, "incompatible")
  assert.equal(existsSync(join(project, ".opencomms")), false)
  symlinkSync(elsewhere, join(project, ".opencomms"), process.platform === "win32" ? "junction" : "dir")
  const linked = await integrationsOverview(project)
  assert.ok(linked.hosts.every((h) => Object.values(h.actions).every((enabled) => !enabled)))
  assert.equal(JSON.stringify([legacy, linked]).includes(secret), false)
  assert.equal(readFileSync(state, "utf8"), content)
  assert.deepEqual(readdirSync(elsewhere), ["state.json"])
})

test("Integration stages preserve named bridge parity and ignore caller-provided health", async (t) => {
  const { project } = fixture(t)
  const handle = await startGuiServer({ projectDir: project, hostname: "127.0.0.1", port: 0, listen: false })
  try {
    const deps = handle.bridgeDeps()!
    const before = readdirSync(project, { recursive: true, encoding: "utf8" })
    const expected = await projectVerification(project)
    for (const cmd of ["integrations_overview", "integration_bootstrap"] as const) {
      const read = await dispatchBridgeCommand(
        deps,
        {
          id: "test_" + cmd,
          cmd,
          args: {
            projectDir: join(project, "missing"),
            managedAgents: [{ runtime: "codex", health: { runtime_reachable: true, detail: secret } }],
          },
        },
        "tui",
      )
      assert.ok(read.ok, read.message)
      assert.equal(JSON.stringify(read).includes(secret), false)
      assert.deepEqual((read.data as { connectors: ConnectorVerification[] }).connectors, expected)
    }
    assert.deepEqual(readdirSync(project, { recursive: true, encoding: "utf8" }), before)
  } finally {
    await handle.close()
  }
})

test("Integration stages do not recover or replace a malformed orchestration file during passive bridge reads", async (t) => {
  const { project } = fixture(t)
  const folder = join(project, ".opencomms")
  mkdirSync(folder)
  const file = join(folder, "orchestrator.json")
  const broken = '{"authentication":"' + secret + '",'
  writeFileSync(file, broken)
  const before = readdirSync(folder)
  const handle = await startGuiServer({ projectDir: project, hostname: "127.0.0.1", port: 0, listen: false })
  try {
    const deps = handle.bridgeDeps()!
    for (const cmd of ["integrations_list", "integrations_overview", "integration_bootstrap"] as const) {
      const result = await dispatchBridgeCommand(deps, { id: "bad_state_" + cmd, cmd, args: {} }, "tui")
      assert.ok(result.ok, result.message)
      if (cmd === "integration_bootstrap")
        assert.equal((result.data as { integration: string }).integration, "incompatible")
      assert.equal(JSON.stringify(result).includes(secret), false)
      assert.equal(readFileSync(file, "utf8"), broken)
      assert.deepEqual(readdirSync(folder), before)
    }
  } finally {
    await handle.close()
  }
})

test("Integration stages never reuse mutable guidance or per-project evidence across snapshots", async (t) => {
  const { project, elsewhere } = fixture(t)
  const rows = await projectVerification(project)
  for (const row of rows) {
    row.requirements.push(secret)
    row.guidance.push(secret)
    row.supported_capabilities.push(secret)
    row.stages.runtime_reachable = true
  }
  const next = await projectVerification(elsewhere)
  assert.equal(JSON.stringify(next).includes(secret), false)
  for (const row of next) unverified(row)
})
