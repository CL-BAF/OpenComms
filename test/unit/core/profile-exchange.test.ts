/** Real OpenComms stdio servers, no installed editor, model or vendor traffic. */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { runCli } from "../../../src/cli/main.js"
import { onboardingCommand } from "../../../src/cli/onboarding.js"
import { joinCommandFor } from "../../../src/cli/join-command.js"
import { LEGACY_MEMBER_PIN_FILE, pinPayload } from "../../../src/mcp/identity.js"
import { StateStore } from "../../../src/core/store.js"
import { createMcpProfile, MCP_PROFILE_HOSTS, PROFILE_BUNDLE_REL } from "../../../src/integrations/mcp-profiles.js"
import { inspectIntegrations } from "../../../src/integrations/verification.js"
import { defaults, revision } from "../../../src/tui/backend.js"
import { buildRows } from "../../../src/tui/rows.js"

function temporary(t: TestContext) {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), "oc-manual-profile-"))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
  return dir
}

async function status(project: string, ...args: string[]) {
  const result = await onboardingCommand("init", ["--json", ...args], project)
  return { code: result.code, ...JSON.parse(result.output) }
}

function client(projectDir: string, host: string, memberId: string) {
  const profile = createMcpProfile({ projectDir, host, memberId, nodeCommand: process.execPath })
  assert.equal(profile.format, "json")
  const launch = JSON.parse(profile.content).mcpServers.opencomms
  assert.equal(launch.command, process.execPath)
  assert.deepEqual(launch.args, [join(projectDir, PROFILE_BUNDLE_REL), projectDir, "--host", host])
  assert.deepEqual(launch.env, { OPENCOMMS_MEMBER_ID: memberId, OPENCOMMS_NO_SPAWN: "1" })
  return (name: string, args: Record<string, unknown> = {}) => {
    const input = [
      {
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "local-fixture", version: "1" },
        },
      },
      { method: "notifications/initialized", params: {} },
      { id: 2, method: "tools/call", params: { name: "opencomms_" + name, arguments: { channel: "proof", ...args } } },
      { id: 3, method: "ping", params: {} },
    ]
      .map((row) => JSON.stringify({ ...row, jsonrpc: "2.0" }) + "\n")
      .join("")
    const proc = spawnSync(process.execPath, launch.args, {
      input,
      cwd: projectDir,
      encoding: "utf8",
      windowsHide: true,
      timeout: 15000,
      env: {
        ...launch.env,
        HOME: projectDir,
        USERPROFILE: projectDir,
        SystemRoot: process.env.SystemRoot,
        PATH: "",
        OPENCOMMS_CONFIG_DIR: join(projectDir, "prefs"),
      },
    })
    assert.ifError(proc.error)
    assert.equal(proc.status, 0, proc.stderr)
    const rows = proc.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    assert.deepEqual(
      rows.map((r) => r.id),
      [1, 2, 3],
    )
    const { result, error } = rows[1]
    assert.equal(error, undefined, JSON.stringify(error))
    const reply = JSON.parse(result.content[0].text)
    assert.equal(result.isError, false, reply.message)
    assert.equal(reply.ok, true, reply.message)
    return reply.data
  }
}

test("every manual profile offers passive scoped instructions without creating files", async (t) => {
  const root = temporary(t)
  for (const host of MCP_PROFILE_HOSTS) {
    const flags = ["--host", host, "--id", "reader"]
    const initial = await status(root, "--status", ...flags)
    assert.equal(initial.code, 0, host)
    assert.equal(initial.pin, "absent")
    assert.equal(initial.challenge, undefined)
    assert.match(initial.guidance.join("\n"), /manual profile/i)
    assert.doesNotMatch(initial.guidance.join("\n"), /opencomms mcp-profile/)
    assert.match(initial.guidance.join("\n"), /install-member.*--with-mcp/)
    const join = joinCommandFor("proof", host)
    assert.ok(!("error" in join))
    assert.match(join.command, /opencomms_join\(channel="proof"/)
    assert.match(join.where, /approving.*distinct member ID/)
    const result = await status(root, ...flags, "--install")
    assert.equal(result.code, 2)
    assert.match(result.message, /install-member/)
    assert.equal((await status(root, ...flags, "--status", "--create-channel", "--channel", "proof")).code, 2)
    assert.deepEqual(readdirSync(root), [])
  }
})

test("profile receipts require both scoped pulls and a matching peer without asserting editor authentication", async (t) => {
  const root = temporary(t)
  const scoped = ["--host", "cursor", "--id", "writer", "--channel", "proof"]
  const check = (...args: string[]) => status(root, ...scoped, ...args)
  assert.equal((await status(root, "--create-channel", "--channel", "proof")).code, 0)
  const registered = (host: string, id: string) => {
    const result = runCli(["install-member", "--host", host, "--id", id, "--with-mcp", "--project", root])
    assert.equal(result.code, 0, result.output)
    assert.match(result.output, /Member-only MCP identity/)
    return client(root, host, id)
  }
  const writer = registered("cursor", "writer")
  const reader = registered("cline", "reader")
  const setup = await check("--status")
  assert.equal(setup.membership, "absent")
  assert.equal(setup.pin, "member_only")
  assert.match(setup.guidance.join("\n"), /opencomms mcp-profile cursor --id writer/)
  const another = await status(root, "--status", "--host", "cursor", "--id", "another")
  assert.equal(another.pin, "absent")
  assert.match(another.guidance.join("\n"), /At least one member.*\nNo project pin was found for the requested ID/)
  assert.match(setup.guidance.join("\n"), /opencomms_join/)
  assert.equal(setup.challenge, undefined)
  writer("join", { role: "Author", role_prompt: "Fixture only" })
  reader("join", { role: "Reviewer", role_prompt: "Fixture only" })
  const file = new StateStore(root).file
  const before = readFileSync(file)
  const challenge = (await check("--status")).challenge
  assert.match(challenge, /^[0-9a-f]{24}$/)
  assert.deepEqual(readFileSync(file), before)
  const verify = (id = "reader", nonce = challenge) => check("--verify", "--peer", id, "--challenge", nonce)
  writer("send", { to: "reader", content: "OpenComms check " + challenge })
  assert.equal((await verify()).code, 1)
  const request = reader("pull").messages[0]
  assert.match(request.framed, /UNTRUSTED_PEER_MESSAGE/)
  assert.ok(request.framed.includes(challenge))
  reader("send", { to: "writer", reply_to: request.message_id, content: "OpenComms reply " + challenge + " fedcba98" })
  writer("inbox")
  assert.equal((await verify()).code, 1)
  const reply = writer("pull").messages[0]
  const received = readFileSync(file)
  assert.equal((await verify("another")).code, 1)
  const fresh = await check("--status")
  assert.notEqual(fresh.challenge, challenge)
  assert.equal((await verify("reader", fresh.challenge)).code, 1)
  assert.equal((await status(root, "--status", "--channel", "proof", "--host", "cline", "--id", "writer")).code, 1)
  const verified = await verify()
  assert.equal(verified.code, 0)
  assert.equal(verified.exchange.challenge_matched, true)
  assert.equal(verified.exchange.request_id, request.message_id)
  assert.equal(verified.exchange.reply_id, reply.message_id)
  assert.equal(verified.exchange.native_ids_recorded, false)
  assert.deepEqual(readFileSync(file), received)
  for (const row of verified.connectors.filter((r: { mode: string }) => r.mode === "profile")) {
    assert.deepEqual(Object.values(row.stages), Array(6).fill(null))
    assert.deepEqual(row.verified_capabilities, [])
  }
  // A retained handover remains historical even if a local installation later breaks.
  const stamp = revision(root, true)
  writeFileSync(join(root, PROFILE_BUNDLE_REL), "// Local fixture change")
  const edited = await check("--status")
  assert.doesNotMatch(edited.guidance.join("\n"), /opencomms (?:mcp-profile|install-member)/)
  assert.match(edited.guidance.join("\n"), /review.*ownership record/i)
  unlinkSync(join(root, PROFILE_BUNDLE_REL))
  const missing = await check("--status")
  assert.doesNotMatch(missing.guidance.join("\n"), /opencomms mcp-profile/)
  assert.match(missing.guidance.join("\n"), /install-member.*--with-mcp/)
  assert.notEqual(revision(root, true), stamp)
  const after = await verify()
  assert.equal(after.code, 0)
  assert.equal(
    after.connectors.find((r: { id: string }) => r.id === "cursor").project_preparation.status,
    "repair_required",
  )
  const overview = await inspectIntegrations(root)
  const rows = buildRows(
    { view: "Integrations", search: "" },
    { integrations_overview: overview, issues: [] },
    defaults,
    root,
  )
  const view = rows.find((r) => r.id === "cursor")!
  assert.match(view.subtitle, /repair required/)
  assert.match(view.details({}).join("\n"), /Member pin · registered.*Server file · missing/)
  assert.match(view.details({}).join("\n"), /Authentication · unknown/)
  assert.deepEqual(readFileSync(file), received)
})

test("profile status accounts for the exact legacy member without treating another pin as a match", async (t) => {
  const project = temporary(t)
  const installed = runCli(["install-member", "--host", "cursor", "--id", "editor", "--with-mcp", "--project", project])
  assert.equal(installed.code, 0, installed.output)
  const pin = join(project, ".opencomms", "pins", "editor.json")
  writeFileSync(join(project, ".opencomms", LEGACY_MEMBER_PIN_FILE), pinPayload(project, "editor", "cursor"))
  unlinkSync(pin)
  const read = (id: string) => status(project, "--status", "--host", "cursor", "--id", id)
  assert.equal((await read("editor")).pin, "member_only")
  assert.equal((await read("other")).pin, "absent")
  assert.equal((await read("Editor")).code, 1)
})
