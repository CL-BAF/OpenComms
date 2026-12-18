/** Project-local fixtures only. Never start or contact a vendor application. */
import assert from "node:assert/strict"
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { test, type TestContext } from "node:test"
import toml from "toml"
import { installCodex, prepareCodexPin } from "../../../src/adapters/codex/install.js"
import { codexAdapter, uninstallCodex } from "../../../src/integrations/adapters/codex.js"
import { geminiCliAdapter, prepareGeminiPin } from "../../../src/integrations/adapters/gemini-cli.js"
import { applyProjectChanges, readProjectFile, writeProjectFile } from "../../../src/integrations/owned-files.js"
import {
  executableOnPath,
  MCP_BUNDLE_REL,
  MEMBER_PLACEHOLDER,
  sharedMcpRemoval,
} from "../../../src/integrations/shared-artifacts.js"
import {
  getIntegrationMarker,
  getInstalledVersion,
  prepareIntegrationMarker,
  readIntegrationMarkers,
  removeIntegrationMarker,
  setInstalledVersion,
} from "../../../src/integrations/versioning.js"

const codex = ".codex/config.toml"
const gemini = ".gemini/settings.json"
const marker = ".opencomms/integration.json"
const hook = ".opencomms/gemini-cli-hooks.mjs"
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "oc-mcp-config-"))
  const projectDir = join(root, "test project #1")
  mkdirSync(projectDir)
  t.after(() => {
    assert.equal(dirname(root), resolve(tmpdir()))
    assert.ok(lstatSync(root).isDirectory())
    rmSync(root, { recursive: true, force: true })
  })
  return {
    root,
    projectDir,
    ctx: { projectDir, currentVersion: "1.6.0" },
    write: (path: string, value: string) => writeProjectFile(projectDir, path, value),
    read: (path: string) => readProjectFile(projectDir, path)!,
  }
}

test("marker repair preserves rejected bytes once, existing metadata and unrelated host versions", (t) => {
  const { write, read, projectDir } = fixture(t)
  for (let i = 0; i < 2; i++) {
    write(marker, "{broken")
    assert.equal(readIntegrationMarkers(projectDir), null)
    setInstalledVersion(projectDir, "codex", "1.5.0", { via: "project" })
  }
  const preserved = readdirSync(join(projectDir, ".opencomms")).filter((s) => s.startsWith("integration.rejected."))
  assert.equal(preserved.length, 1)
  assert.equal(read(`.opencomms/${preserved[0]}`), "{broken")
  setInstalledVersion(projectDir, "gemini-cli", "1.5.0")
  const pending = prepareIntegrationMarker(projectDir, "codex", { version: "1.6.0" })
  setInstalledVersion(projectDir, "gemini-cli", "1.6.0")
  assert.throws(() => applyProjectChanges(projectDir, pending.changes), /changed/)
  assert.equal(getInstalledVersion(projectDir, "gemini-cli"), "1.6.0")
  setInstalledVersion(projectDir, "codex", "1.6.0")
  assert.deepEqual(getIntegrationMarker(projectDir, "codex")?.host_meta, { via: "project" })
  assert.equal(getIntegrationMarker(projectDir, "constructor"), null)
  assert.throws(() => setInstalledVersion(projectDir, "__proto__", "1.0.0"))
})

test("unknown marker schemas block installs before writing any artifacts or settings", async (t) => {
  const { ctx, write, read, projectDir } = fixture(t)
  const raw = '{"schema_version":2,"integrations":{}}'
  write(marker, raw)
  for (const adapter of [codexAdapter, geminiCliAdapter]) {
    assert.equal((await adapter.install(ctx)).ok, false)
    assert.throws(() => removeIntegrationMarker(projectDir, adapter.id), /schema/)
  }
  assert.equal(read(marker), raw)
  assert.deepEqual(readdirSync(projectDir), [".opencomms"])
  assert.deepEqual(readdirSync(join(projectDir, ".opencomms")), ["integration.json"])
})

test("Codex and Gemini reject symlinked settings directories and linked marker files", async (t) => {
  for (const [adapter, path] of [
    [codexAdapter, ".codex"],
    [geminiCliAdapter, ".gemini"],
  ] as const) {
    const { root, ctx, projectDir } = fixture(t)
    const target = join(root, "sibling")
    mkdirSync(target)
    symlinkSync(target, join(projectDir, path), process.platform === "win32" ? "junction" : "dir")
    assert.equal((await adapter.detect(ctx)).status, "broken")
    for (const action of [adapter.install, adapter.update, adapter.repair, adapter.uninstall!])
      assert.equal((await action(ctx)).ok, false)
    assert.deepEqual(readdirSync(target), [])
    const other = fixture(t)
    const hardlink = join(other.root, "keep")
    writeFileSync(hardlink, "{}")
    mkdirSync(join(other.projectDir, ".opencomms"))
    linkSync(hardlink, join(other.projectDir, marker))
    assert.equal(readIntegrationMarkers(other.projectDir), null)
    assert.equal((await adapter.install(other.ctx)).ok, false)
    assert.equal(readFileSync(hardlink, "utf8"), "{}")
    assert.deepEqual(readdirSync(other.projectDir), [".opencomms"])
  }
})

test("executable discovery accepts only named files on absolute PATH entries", (t) => {
  const { projectDir } = fixture(t)
  const file = join(projectDir, process.platform === "win32" ? "fixture.cmd" : "fixture")
  writeFileSync(file, "non-executable test contents", { mode: 0o700 })
  assert.equal(executableOnPath("fixture", projectDir), true)
  assert.equal(executableOnPath("fixture", "."), false)
  assert.equal(executableOnPath("../fixture", projectDir), false)
  assert.equal(executableOnPath("missing", projectDir), false)
})

test("Codex preserves unrelated multiline literals, comments and following tables during pinning and uninstall", async (t) => {
  const { ctx, projectDir, write, read } = fixture(t)
  const prefix = [
    "# Keep this untouched",
    'description = """',
    "[mcp_servers.opencomms]",
    "OPENCOMMS_MEMBER_ID = <set by: opencomms install-member>",
    '"""',
    "[mcp_servers.docs.env]",
    `OPENCOMMS_MEMBER_ID = "${MEMBER_PLACEHOLDER}"`,
    'PRIVATE_KEY = "fixture-value"',
    "",
  ].join("\r\n")
  const suffix = [
    "# unrelated project trust",
    '  [projects."C:/demo sample"]  # keep',
    'trust_level = "trusted"',
    "[[profiles.examples]]",
    'name = "sample"',
    "",
  ].join("\r\n")
  write(codex, prefix)
  assert.equal((await codexAdapter.detect(ctx)).status, "absent")
  assert.equal(installCodex(projectDir).ok, true)
  write(codex, read(codex) + suffix)
  const plan = prepareCodexPin(projectDir, "codex-owner", 'Test "engineer" #1')
  assert.equal(plan.status, "ready")
  applyProjectChanges(projectDir, [plan.change])
  const document = toml.parse(read(codex))
  assert.equal(document.mcp_servers.opencomms.env.OPENCOMMS_MEMBER_ID, "codex-owner")
  assert.equal(document.mcp_servers.opencomms.env.OPENCOMMS_MEMBER_ROLE, 'Test "engineer" #1')
  assert.equal(document.mcp_servers.docs.env.OPENCOMMS_MEMBER_ID, MEMBER_PLACEHOLDER)
  assert.equal(prepareCodexPin(projectDir, "codex-owner").status, "already-bound")
  assert.equal(prepareCodexPin(projectDir, "codex-two").status, "other-member")
  assert.deepEqual(installCodex(projectDir).changedFiles, [])
  assert.equal((await codexAdapter.verify(ctx)).ok, true)
  assert.equal(uninstallCodex(projectDir).ok, true)
  assert.equal(read(codex), prefix + suffix)
  assert.deepEqual(uninstallCodex(projectDir).changedFiles, [])
})

test("Codex configuration refuses arbitrary env tables, malformed TOML and foreign commands without echoing values", async (t) => {
  for (const raw of [
    'apiKey = "fixture-sensitive',
    '[mcp_servers.opencomms.env]\nX = "fixture-sensitive"\n',
    '[mcp_servers.opencomms]\ncommand = "custom"\nargs = ["fixture-sensitive"]\n',
    '[mcp_servers.opencomms.env]\nOPENCOMMS_MEMBER_ID = "operator"\n',
    "[mcp_servers.opencomms]\n[mcp_servers.opencomms]\n",
  ]) {
    const { ctx, projectDir, read, write } = fixture(t)
    write(codex, raw)
    assert.equal((await codexAdapter.detect(ctx)).status, "broken")
    for (const action of [codexAdapter.install, codexAdapter.repair, codexAdapter.uninstall!]) {
      const report = await action(ctx)
      assert.equal(report.ok, false)
      assert.doesNotMatch(JSON.stringify(report), /fixture-sensitive/)
    }
    assert.throws(() => prepareCodexPin(projectDir, "member"))
    assert.equal(read(codex), raw)
    assert.equal(existsSync(join(projectDir, ".opencomms")), false)
  }
})

test("Codex repairs an orphaned member once and preserves its valid pin during legacy upgrades", async (t) => {
  const { ctx, write, read } = fixture(t)
  write(codex, '[mcp_servers.opencomms.env]\nOPENCOMMS_MEMBER_ID = "existing"\n')
  assert.equal((await codexAdapter.repair(ctx)).ok, true)
  assert.equal(toml.parse(read(codex)).mcp_servers.opencomms.env.OPENCOMMS_MEMBER_ID, "existing")
  const legacy = read(codex)
    .replace(/^cwd = .+$/m, 'cwd = "."')
    .replace(/^OPENCOMMS_NO_SPAWN = .+\n/m, "")
  write(codex, legacy)
  assert.equal((await codexAdapter.detect(ctx)).status, "broken")
  assert.equal((await codexAdapter.update(ctx)).ok, true)
  const next = toml.parse(read(codex)).mcp_servers.opencomms
  assert.equal(next.env.OPENCOMMS_MEMBER_ID, "existing")
  assert.equal(next.env.OPENCOMMS_NO_SPAWN, "1")
  assert.notEqual(next.cwd, ".")
})

test("project redirects are refused for both hosts without changing shared artifacts", async (t) => {
  for (const [adapter, path, pin] of [
    [codexAdapter, codex, prepareCodexPin],
    [geminiCliAdapter, gemini, prepareGeminiPin],
  ] as const) {
    const { ctx, read, write, projectDir } = fixture(t)
    assert.equal((await adapter.install(ctx)).ok, true)
    const bundle = read(MCP_BUNDLE_REL)
    const original = read(path)
    const changed = original.replace("test project #1", "other project")
    assert.notEqual(changed, original)
    write(path, changed)
    assert.equal((await adapter.detect(ctx)).status, "broken")
    assert.throws(() => pin(projectDir, "another-member"))
    for (const action of [adapter.install, adapter.repair, adapter.uninstall!])
      assert.equal((await action(ctx)).ok, false)
    assert.equal(read(path), changed)
    assert.equal(read(MCP_BUNDLE_REL), bundle)
  }
})

test("shared bundle survives another host, unreadable settings, custom aliases and operator edits", async (t) => {
  const { ctx, read, write, projectDir } = fixture(t)
  assert.equal((await geminiCliAdapter.install(ctx)).ok, true)
  assert.equal((await codexAdapter.install(ctx)).ok, true)
  const bundle = read(MCP_BUNDLE_REL)
  assert.equal(uninstallCodex(projectDir).ok, true)
  assert.equal(read(MCP_BUNDLE_REL), bundle)
  assert.equal((await geminiCliAdapter.uninstall!(ctx)).ok, true)
  write(".mcp.json", "{invalid")
  assert.deepEqual(sharedMcpRemoval(projectDir, "codex"), [])
  write(".mcp.json", '{"mcpServers":{"custom":{"args":[".opencomms/opencomms-mcp.mjs"]}}}')
  assert.deepEqual(sharedMcpRemoval(projectDir, "codex"), [])
  write(".mcp.json", "{}")
  write(codex, '[mcp_servers.alias]\nargs = [".opencomms/opencomms-mcp.mjs"]\n')
  assert.deepEqual(sharedMcpRemoval(projectDir, "codex"), [])
  write(codex, "")
  assert.equal((await codexAdapter.install(ctx)).ok, true)
  write(MCP_BUNDLE_REL, "// operator changes")
  assert.equal((await codexAdapter.repair(ctx)).ok, false)
  assert.equal((await geminiCliAdapter.repair(ctx)).ok, false)
  assert.equal(uninstallCodex(projectDir).ok, true)
  assert.equal(read(MCP_BUNDLE_REL), "// operator changes")
})

test("Gemini retains unrelated credentials and hooks sharing an OpenComms group without copying secrets", async (t) => {
  const { ctx, read, write, projectDir } = fixture(t)
  const original = {
    mcpServers: { docs: { command: "fixture", env: { EXAMPLE_TOKEN: "private-fixture" } } },
    ui: { theme: "custom" },
  }
  write(gemini, JSON.stringify(original))
  const report = await geminiCliAdapter.install(ctx)
  assert.equal(report.ok, true, report.warnings.join(" "))
  assert.doesNotMatch(JSON.stringify(report), /private-fixture/)
  assert.equal(existsSync(join(projectDir, ".opencomms/config-backups")), false)
  const data = JSON.parse(read(gemini))
  const group = data.hooks.BeforeAgent[0]
  const other = { name: "user-hook", type: "command", command: "unrelated" }
  group.hooks.push(other)
  group.sequential = true
  group.hooks[0].command = "node $GEMINI_PROJECT_DIR/.opencomms/gemini-cli-hooks.mjs"
  write(gemini, JSON.stringify(data))
  assert.equal((await geminiCliAdapter.repair(ctx)).ok, true)
  assert.equal(JSON.parse(read(gemini)).hooks.BeforeAgent[0].hooks[0].command, "node .opencomms/gemini-cli-hooks.mjs")
  assert.throws(() => prepareGeminiPin(projectDir, "worker", "$PRIVATE_VALUE"))
  const pin = prepareGeminiPin(projectDir, "worker", "Engineer")
  assert.equal(pin.status, "ready")
  applyProjectChanges(projectDir, [pin.change])
  assert.equal(prepareGeminiPin(projectDir, "worker").status, "already-bound")
  assert.equal(prepareGeminiPin(projectDir, "worker-two").status, "other-member")
  assert.equal((await geminiCliAdapter.verify(ctx)).ok, true)
  assert.deepEqual((await geminiCliAdapter.install(ctx)).changedFiles, [])
  assert.equal((await geminiCliAdapter.uninstall!(ctx)).ok, true)
  const remaining = JSON.parse(read(gemini))
  assert.deepEqual(remaining.mcpServers, original.mcpServers)
  assert.deepEqual(remaining.hooks.BeforeAgent, [{ hooks: [other], sequential: true }])
  assert.deepEqual(remaining.ui, original.ui)
  assert.deepEqual((await geminiCliAdapter.uninstall!(ctx)).changedFiles, [])
})

test("Gemini refuses ambiguous and malformed settings before copying any scripts", async (t) => {
  for (const raw of [
    '{"broken":"private-fixture}',
    '{"hooks":null}',
    '{"hooks":{"SessionStart":[{}]}}',
    '{"hooks":{},"hoo\\u006bs":{}}',
    '{"externalId":9007199254740993}',
    '{"hooks":{"SessionStart":[{"hooks":[{"name":"opencomms-linked-session","command":"custom"}]}]}}',
    '{"mcpServers":{"opencomms":{"trust":true,"args":["gemini-cli"],"env":{"TOKEN":"private-fixture"}}}}',
  ]) {
    const { ctx, read, write, projectDir } = fixture(t)
    write(gemini, raw)
    for (const action of [geminiCliAdapter.install, geminiCliAdapter.repair, geminiCliAdapter.uninstall!]) {
      const report = await action(ctx)
      assert.equal(report.ok, false)
      assert.doesNotMatch(JSON.stringify(report), /private-fixture/)
    }
    assert.equal(read(gemini), raw)
    assert.deepEqual(readdirSync(projectDir), [".gemini"])
  }
})

test("Gemini preserves a locally modified hook and configuration together", async (t) => {
  const { ctx, read, write } = fixture(t)
  assert.equal((await geminiCliAdapter.install(ctx)).ok, true)
  const original = read(gemini)
  write(hook, "// locally edited")
  assert.equal((await geminiCliAdapter.detect(ctx)).status, "broken")
  assert.equal((await geminiCliAdapter.repair(ctx)).ok, false)
  assert.equal((await geminiCliAdapter.uninstall!(ctx)).ok, false)
  assert.equal(read(gemini), original)
  assert.equal(read(hook), "// locally edited")
})
