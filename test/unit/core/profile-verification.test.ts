import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test, type TestContext } from "node:test"
import { readAdapterResource } from "../../../src/cli/adapter-resources.js"
import { doctorReport } from "../../../src/cli/doctor.js"
import { runCli } from "../../../src/cli/main.js"
import { onboardingCommand } from "../../../src/cli/onboarding.js"
import { claudeDesktopAdapter, DESKTOP_BUNDLE_DIR } from "../../../src/integrations/adapters/claude-desktop.js"
import { geminiCliAdapter } from "../../../src/integrations/adapters/gemini-cli.js"
import { createMcpProfile, MCP_PROFILE_HOSTS, PROFILE_BUNDLE_REL } from "../../../src/integrations/mcp-profiles.js"
import { registerProjectMember } from "../../../src/integrations/member-registration.js"
import { prepareOwnedFiles } from "../../../src/integrations/owned-files.js"
import { MCP_BUNDLE_REL, prepareMcpBundle } from "../../../src/integrations/shared-artifacts.js"
import { loadMemberPin } from "../../../src/mcp/identity.js"
import { VERSION } from "../../../src/version.js"

const receipt = ".opencomms/owned-files/manual-mcp.json"
const settings = ".gemini/settings.json"
function fixture(t: TestContext, name = "test project") {
  const root = mkdtempSync(join(tmpdir(), "oc-profile-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const projectDir = join(root, name)
  mkdirSync(projectDir)
  const path = (file: string) => join(projectDir, file)
  const write = (file: string, data: string) => {
    mkdirSync(dirname(path(file)), { recursive: true })
    writeFileSync(path(file), data)
  }
  const read = (file: string) => readFileSync(path(file), "utf8")
  const cli = (...args: string[]) => runCli(["--project", projectDir, ...args])
  const stage = (host = "cursor", member = "worker") =>
    cli("install-member", "--host", host, "--id", member, "--with-mcp")
  const profile = (host = "cursor", member = "worker", ...args: string[]) =>
    cli("mcp-profile", host, "--id", member, ...args)
  return { projectDir, ctx: { projectDir, currentVersion: VERSION }, path, read, write, cli, stage, profile, root }
}

test("manual profiles opt in to a reusable private server and do not rewrite other integrations", (t) => {
  const { cli, read, write, stage, profile, path, projectDir } = fixture(t)
  write(MCP_BUNDLE_REL, "// unrelated operator install")
  write(".mcp.json", '{"user":"untouched"}')
  const pin = cli("install-member", "--host", "cursor", "--id", "worker")
  assert.equal(pin.code, 0)
  assert.match(pin.output, /--with-mcp/)
  assert.equal(existsSync(path(PROFILE_BUNDLE_REL)), false)
  assert.equal(profile().code, 1)
  const original = read(".opencomms/pins/worker.json")
  assert.equal(stage().code, 0)
  const copied = read(PROFILE_BUNDLE_REL)
  assert.equal(copied, readAdapterResource("opencomms-mcp"))
  const stamp = statSync(path(PROFILE_BUNDLE_REL), { bigint: true }).mtimeNs
  for (const host of MCP_PROFILE_HOSTS) {
    const member = "worker-" + host
    const staged = stage(host, member)
    assert.equal(staged.code, 0, staged.output)
    assert.match(staged.output, new RegExp("mcp-profile " + host))
    const result = profile(host, member)
    assert.equal(result.code, 0, result.output)
    assert.equal(loadMemberPin(projectDir, member)?.host, host)
    const server = host === "goose" ? null : JSON.parse(result.output).mcpServers.opencomms
    const args = server ? server.args : JSON.parse(result.output.match(/^    args: (.+)$/m)![1]!)
    assert.deepEqual(args, [path(PROFILE_BUNDLE_REL), projectDir, "--host", host])
    if (server) assert.deepEqual(server.env, { OPENCOMMS_MEMBER_ID: member, OPENCOMMS_NO_SPAWN: "1" })
    if (host === "cline") {
      assert.deepEqual(server.autoApprove, [])
      assert.match(createMcpProfile({ host, projectDir, memberId: member }).destination, /cline_mcp_settings.json/)
    }
    if (host === "roo") assert.deepEqual(server.alwaysAllow, [])
  }
  assert.equal(read(".opencomms/pins/worker.json"), original)
  assert.equal(read(MCP_BUNDLE_REL), "// unrelated operator install")
  assert.equal(read(".mcp.json"), '{"user":"untouched"}')
  assert.equal(statSync(path(PROFILE_BUNDLE_REL), { bigint: true }).mtimeNs, stamp)
  assert.equal(profile("goose", "worker").code, 1)
  assert.equal(profile("cursor", "Worker").code, 1)
  assert.equal(cli("mcp-profile", "--id", "worker", "cursor").code, 0)
})

test("profile export distinguishes absent, damaged, stale and explicitly selected scripts without silent fallback", (t) => {
  const { projectDir, stage, profile, write, read, path } = fixture(t)
  assert.match(profile().output, /--with-mcp/)
  prepareMcpBundle(projectDir).install()
  assert.equal(JSON.parse(profile().output).mcpServers.opencomms.args[0], path(MCP_BUNDLE_REL))
  prepareOwnedFiles(projectDir, "manual-mcp", { [PROFILE_BUNDLE_REL]: "// old" }).install()
  assert.match(profile().output, /differs from this build/)
  assert.equal(stage().code, 0)
  assert.equal(read(PROFILE_BUNDLE_REL), readAdapterResource("opencomms-mcp"))
  unlinkSync(path(PROFILE_BUNDLE_REL))
  assert.match(profile().output, /missing/)
  assert.equal(stage().code, 0)
  write(PROFILE_BUNDLE_REL, "// preserve")
  assert.match(profile().output, /Edited or unrelated/)
  assert.equal(stage("goose", "other").code, 1)
  assert.equal(existsSync(path(".opencomms/pins/other.json")), false)
  assert.equal(read(PROFILE_BUNDLE_REL), "// preserve")
  assert.equal(profile("cursor", "worker", "--server", path(MCP_BUNDLE_REL)).code, 0)
  assert.equal(profile("cursor", "worker", "--server", path(PROFILE_BUNDLE_REL)).code, 1)
  write("other server.mjs", "")
  assert.equal(profile("cursor", "worker", "--server", path("other server.mjs")).code, 1)
  write("other server.mjs", readAdapterResource("opencomms-mcp"))
  const result = profile("cursor", "worker", "--server", path("other server.mjs"), "--node", process.execPath)
  assert.equal(result.code, 0, result.output)
  assert.equal(JSON.parse(result.output).mcpServers.opencomms.command, process.execPath)
})

test("profile staging rolls back the bundle and its receipt if the member cannot be published", (t) => {
  const { stage, path, read, projectDir } = fixture(t)
  prepareOwnedFiles(projectDir, "manual-mcp", { [PROFILE_BUNDLE_REL]: "// previous release" }).install()
  const before = read(receipt)
  const original = fs.linkSync
  let reached = false
  const failure = t.mock.method(fs, "linkSync", (source: fs.PathLike, target: fs.PathLike) => {
    if (target === path(".opencomms/pins/worker.json")) {
      reached = read(PROFILE_BUNDLE_REL) === readAdapterResource("opencomms-mcp") && before !== read(receipt)
      throw new Error("fixture simulated pin write failure")
    }
    return original(source, target)
  })
  syncBuiltinESMExports()
  try {
    assert.equal(stage().code, 1)
    assert.equal(reached, true)
  } finally {
    failure.mock.restore()
    syncBuiltinESMExports()
  }
  assert.equal(read(PROFILE_BUNDLE_REL), "// previous release")
  assert.equal(read(receipt), before)
  assert.equal(existsSync(path(".opencomms/pins/worker.json")), false)
})

test("profile staging rejects other hosts, link redirects and ambiguous commands without changing a host", (t) => {
  const { cli, stage, profile, path, projectDir, root } = fixture(t)
  for (const host of ["claude-code", "gemini-cli", "codex", "claude-desktop", "other"]) {
    assert.equal(stage(host).code, 1)
  }
  for (const args of [["--id", "one", "--id", "two"], ["--node"], ["--server"], ["--with-mcp"], ["--admin"]]) {
    assert.equal(cli("mcp-profile", "cursor", ...args).code, 1)
  }
  assert.deepEqual(readdirSync(projectDir), [])
  const unrelated = join(root, "untouched")
  mkdirSync(unrelated)
  mkdirSync(path(".opencomms"))
  symlinkSync(unrelated, path(".opencomms/profiles"), process.platform === "win32" ? "junction" : "dir")
  assert.equal(stage().code, 1)
  assert.equal(profile().code, 1)
  assert.deepEqual(readdirSync(unrelated), [])
  assert.equal(existsSync(path(".opencomms/pins/worker.json")), false)
  const safe = fixture(t)
  assert.equal(safe.stage().code, 0)
  for (const value of ["node --flag", "node\n--flag", "../node", "$" + "{env:NODE}", "%NODE%"])
    assert.equal(safe.profile("cursor", "worker", "--node", value).code, 1)
  const expandable = fixture(t, "$" + "{workspaceFolder}")
  assert.equal(expandable.stage().code, 1)
  assert.equal(existsSync(expandable.path(PROFILE_BUNDLE_REL)), false)
})

test("Gemini checks project MCP and hook policy without overriding disabled integrations on repair", async (t) => {
  const { ctx, projectDir, path, write, read } = fixture(t)
  assert.equal((await geminiCliAdapter.install(ctx)).ok, true)
  assert.equal(registerProjectMember(projectDir, { host: "gemini-cli", memberId: "linked" }).ok, true)
  const base = JSON.parse(read(settings))
  const checks = [
    [{ mcp: { allowed: ["unrelated"] } }, "mcp.allowed"],
    [{ mcp: { allowed: ["opencomms"], excluded: ["opencomms"] } }, "mcp.excluded"],
    [{ hooksConfig: { enabled: false } }, "hooksConfig.enabled"],
    [{ hooksConfig: { disabled: ["opencomms-linked-session"] } }, "hooksConfig.disabled"],
    [{ hooksConfig: { disabled: [true] } }, "Invalid Gemini"],
    [{ mcp: { excluded: "opencomms" } }, "Invalid Gemini"],
    [{ mcp: null }, "Invalid Gemini"],
    [{ hooksConfig: { enabled: "false" } }, "Invalid Gemini"],
  ] as const
  const hook = path(".opencomms/gemini-cli-hooks.mjs")
  const initial = statSync(hook, { bigint: true }).mtimeNs
  for (const [policy, issue] of checks) {
    const current = JSON.stringify({ ...base, ...policy, unrelated: "private-fixture" })
    write(settings, current)
    const before = await geminiCliAdapter.detect(ctx)
    assert.equal(before.status, "broken")
    assert.ok(before.issues.join(" ").includes(issue))
    assert.doesNotMatch(JSON.stringify(before), /private-fixture/)
    for (const action of [geminiCliAdapter.verify, geminiCliAdapter.repair, geminiCliAdapter.update]) {
      const report = await action(ctx)
      assert.equal(report.ok, false)
      assert.deepEqual(report.changedFiles, [])
      assert.doesNotMatch(JSON.stringify(report), /private-fixture/)
    }
    assert.equal(read(settings), current)
  }
  const doctor = await doctorReport(projectDir, { fix: true })
  const row = doctor.checks.find((c) => c.id === "host:gemini-cli")!
  assert.equal(row.status, "fail")
  assert.equal(row.fixable, false)
  assert.equal(doctor.connectors!.find((c) => c.id === "gemini-cli")!.stages.configuration_validated, false)
  assert.equal(statSync(hook, { bigint: true }).mtimeNs, initial)
  write(
    settings,
    JSON.stringify({
      ...base,
      mcp: { allowed: ["opencomms"], excluded: ["other"] },
      hooksConfig: { enabled: true, disabled: ["other"] },
    }),
  )
  assert.equal((await geminiCliAdapter.verify(ctx)).ok, true)
  write(settings, JSON.stringify({ ...base, mcp: { allowed: [] }, hooksConfig: { enabled: false } }))
  assert.equal((await geminiCliAdapter.uninstall!(ctx)).ok, true)
  assert.equal(JSON.parse(read(settings)).hooksConfig.enabled, false)
})

test("Gemini refuses dormant hook installation and preserves restricted matching and unrelated settings", async (t) => {
  const { ctx, projectDir, write, read } = fixture(t)
  const original = JSON.stringify({ hooksConfig: { enabled: false }, theme: "user-theme" })
  write(settings, original)
  assert.equal((await geminiCliAdapter.detect(ctx)).status, "absent")
  assert.equal((await geminiCliAdapter.install(ctx)).ok, false)
  assert.deepEqual(readdirSync(projectDir), [".gemini"])
  assert.equal(read(settings), original)
  write(settings, JSON.stringify({ mcp: { allowed: [] }, theme: "user-theme" }))
  assert.equal((await geminiCliAdapter.install(ctx)).ok, true)
  assert.equal(registerProjectMember(projectDir, { host: "gemini-cli", memberId: "gem" }).ok, true)
  const config = JSON.parse(read(settings))
  config.hooks.SessionStart[0].matcher = "resume"
  const restricted = JSON.stringify(config)
  write(settings, restricted)
  assert.equal((await geminiCliAdapter.detect(ctx)).status, "broken")
  assert.equal((await geminiCliAdapter.repair(ctx)).ok, false)
  assert.equal(read(settings), restricted)
  config.hooks.SessionStart[0].matcher = "*"
  write(settings, JSON.stringify(config))
  assert.equal((await geminiCliAdapter.verify(ctx)).ok, true)
  config.mcpServers.opencomms.env.OPENCOMMS_MEMBER_ROLE = "$PRIVATE_VALUE"
  write(settings, JSON.stringify(config))
  assert.equal((await geminiCliAdapter.verify(ctx)).ok, false)
  assert.doesNotMatch(JSON.stringify(await geminiCliAdapter.repair(ctx)), /PRIVATE_VALUE/)
  const expanded = fixture(t, "project-%HOME%")
  assert.equal((await geminiCliAdapter.install(expanded.ctx)).ok, false)
  assert.deepEqual(readdirSync(expanded.projectDir), [])
})

test("Gemini verification detects incompatible project pins before trying to repair settings", async (t) => {
  const { ctx, projectDir, write, read } = fixture(t)
  assert.equal((await geminiCliAdapter.install(ctx)).ok, true)
  assert.equal(registerProjectMember(projectDir, { host: "cursor", memberId: "editor" }).ok, true)
  const config = JSON.parse(read(settings))
  config.mcpServers.opencomms.env.OPENCOMMS_MEMBER_ID = "editor"
  const before = JSON.stringify(config)
  write(settings, before)
  assert.match((await geminiCliAdapter.detect(ctx)).issues.join(" "), /Mismatched Gemini project pin/)
  assert.equal((await geminiCliAdapter.repair(ctx)).ok, false)
  assert.equal(read(settings), before)
})

test("Desktop setup explains the separate extension install and recovers a lost layout without replacing extra files", async (t) => {
  const { ctx, projectDir, path, cli, read, write } = fixture(t)
  const installed = await claudeDesktopAdapter.install(ctx)
  assert.equal(installed.ok, true)
  assert.match(installed.warnings.join(" "), /mcpb validate/)
  const registration = cli("install-member", "--host", "claude-desktop", "--id", "desktop")
  assert.equal(registration.code, 0)
  assert.match(registration.output, /desktop extension/i)
  assert.doesNotMatch(registration.output, /run install-member again/)
  const manifest = JSON.parse(read(DESKTOP_BUNDLE_DIR + "/manifest.json"))
  assert.equal(manifest.server.mcp_config.env.OPENCOMMS_NO_SPAWN, "1")
  assert.ok(manifest.user_config.project_dir.required)
  assert.ok(manifest.user_config.member_id.required)
  assert.deepEqual(manifest.server.mcp_config.args.slice(-2), ["--host", "claude-desktop"])
  const runner = DESKTOP_BUNDLE_DIR + "/server/main.mjs"
  assert.equal(read(runner), readAdapterResource("opencomms-mcp"))
  unlinkSync(path(DESKTOP_BUNDLE_DIR + "/manifest.json"))
  unlinkSync(path(runner))
  assert.equal((await claudeDesktopAdapter.detect(ctx)).status, "broken")
  const note = DESKTOP_BUNDLE_DIR + "/server/note.txt"
  write(note, "private-fixture")
  const failure = await claudeDesktopAdapter.repair(ctx)
  assert.equal(failure.ok, false)
  assert.doesNotMatch(JSON.stringify(failure), /private-fixture/)
  assert.equal(read(note), "private-fixture")
  unlinkSync(path(note))
  assert.equal((await claudeDesktopAdapter.repair(ctx)).ok, true)
  assert.equal((await claudeDesktopAdapter.verify(ctx)).ok, true)
  assert.equal((await claudeDesktopAdapter.uninstall!(ctx)).ok, true)
  assert.equal((await claudeDesktopAdapter.detect(ctx)).status, "absent")
  assert.equal(loadMemberPin(projectDir, "desktop")?.host, "claude-desktop")
})

// Exercise the standalone OpenComms servers only. Substitution is local,
// and neither editor acceptance nor a live Desktop chat is implied.
test("a staged profile and Desktop runner exchange a fresh, verifiable challenge only after both pulls", async (t) => {
  const { ctx, cli, stage, profile, read, projectDir, path, root } = fixture(t)
  const setup = await onboardingCommand("init", ["--channel", "review", "--create-channel", "--json"], projectDir)
  assert.equal(setup.code, 0, setup.output)
  const challenge = JSON.parse(setup.output).challenge as string
  assert.match(challenge, /^[a-f0-9]{24}$/)
  assert.equal(stage().code, 0)
  assert.equal((await claudeDesktopAdapter.install(ctx)).ok, true)
  assert.equal(cli("install-member", "--host", "claude-desktop", "--id", "desktop").code, 0)
  type Launch = { args: string[]; env: Record<string, string> }
  const editor: Launch = JSON.parse(profile().output).mcpServers.opencomms
  const desktop: Launch = JSON.parse(read(DESKTOP_BUNDLE_DIR + "/manifest.json")).server.mcp_config
  const replacements: Record<string, string> = {
    __dirname: path(DESKTOP_BUNDLE_DIR),
    "user_config.project_dir": projectDir,
    "user_config.member_id": "desktop",
    "user_config.member_role": "Reviewer",
  }
  const expand = (value: string) =>
    value.replace(/\$\{([^}]+)\}/g, (_, name: string) => {
      assert.ok(Object.hasOwn(replacements, name))
      return replacements[name]!
    })
  desktop.args = desktop.args.map(expand)
  desktop.env = Object.fromEntries(Object.entries(desktop.env).map(([k, v]) => [k, expand(v)]))
  function call(server: Launch, name: string, args: Record<string, string> = {}) {
    const input =
      [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: { channel: "review", ...args } } },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n") + "\n"
    const child = spawnSync(process.execPath, server.args, {
      cwd: root,
      input,
      encoding: "utf8",
      windowsHide: true,
      timeout: 15000,
      env: { SystemRoot: process.env.SystemRoot, HOME: root, USERPROFILE: root, TMP: root, TEMP: root, ...server.env },
    })
    assert.equal(child.status, 0, child.stderr)
    const output = child.stdout
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line))
      .find((row) => row.id === 2)
    assert.equal(output?.result?.isError, false, child.stdout)
    return JSON.parse(output.result.content[0].text)
  }
  const verify = () =>
    onboardingCommand(
      "init",
      ["--verify", "--channel", "review", "--id", "worker", "--peer", "desktop", "--challenge", challenge, "--json"],
      projectDir,
    )
  call(editor, "opencomms_join", { role: "Engineer", role_prompt: "Fixture author" })
  call(desktop, "opencomms_join", { role: "Reviewer", role_prompt: "Fixture review" })
  call(editor, "opencomms_send", { to: "desktop", content: "OpenComms check " + challenge })
  call(desktop, "opencomms_inbox")
  assert.equal((await verify()).code, 1)
  const message = call(desktop, "opencomms_pull").data.messages[0]
  assert.ok(message.framed.includes("UNTRUSTED_PEER_MESSAGE"))
  assert.ok(message.framed.includes(challenge))
  call(desktop, "opencomms_send", {
    to: "worker",
    reply_to: message.message_id,
    content: "OpenComms reply " + challenge + " 89abcdef",
  })
  assert.equal((await verify()).code, 1)
  assert.match(call(editor, "opencomms_pull").data.messages[0].framed, /89abcdef/)
  const confirmed = await verify()
  assert.equal(confirmed.code, 0, confirmed.output)
  const result = JSON.parse(confirmed.output)
  assert.equal(result.exchange.request_id, message.message_id)
  assert.equal(result.exchange.challenge_matched, true)
  assert.equal(result.exchange.native_ids_recorded, false)
  for (const id of ["cursor", "claude-desktop"]) {
    const stages = result.connectors.find((c: { id: string }) => c.id === id).stages
    assert.equal(stages.model_communication_verified, null)
    assert.equal(stages.authentication_verified, null)
  }
})
