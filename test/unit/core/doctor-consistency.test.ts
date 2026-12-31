import assert from "node:assert/strict"
import childProcess from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import net from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { doctorCommand, runCli } from "../../../src/cli/main.js"
import { onboardingCommand } from "../../../src/cli/onboarding.js"
import { doctorReportWithManager, type DoctorCheck } from "../../../src/cli/doctor.js"
import { linuxServiceCheck } from "../../../src/cli/doctor-read.js"
import type { ConnectorVerification } from "../../../src/integrations/verification.js"
import { IntegrationManager } from "../../../src/integrations/manager.js"
import { StateStore } from "../../../src/core/store.js"
import { pinPayload } from "../../../src/mcp/identity.js"
import { OrchestratorStore } from "../../../src/orchestrator/state.js"

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), "opencomms passive doctor "))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
  const previous = process.env
  process.env = {
    HOME: dir,
    USERPROFILE: dir,
    XDG_CONFIG_HOME: dir,
    PATH: "",
    OPENCOMMS_NO_SPAWN: "1",
    OPENCOMMS_CONFIG_DIR: dir,
  }
  t.after(() => {
    process.env = previous
  })
  const calls: string[] = []
  const deny = (name: string) => () => {
    calls.push(name)
    throw new Error("unexpected external operation")
  }
  for (const op of ["execFileSync", "execFile", "spawnSync", "spawn", "execSync", "exec", "fork"] as const)
    t.mock.method(childProcess, op, deny(op))
  t.mock.method(net, "createServer", deny("listen"))
  t.mock.method(net, "createConnection", deny("connect"))
  t.mock.method(net, "connect", deny("connect"))
  t.mock.method(globalThis, "fetch", deny("fetch"))
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
    assert.deepEqual(calls, [], "passive diagnostics must never launch a program or start a service")
  })
  return dir
}

async function compare(dir: string, code: number) {
  const sync = runCli(["--project", dir, "doctor", "--json"])
  const full = await onboardingCommand("doctor", ["--project", dir, "--json"], dir)
  assert.equal(sync.code, code)
  assert.equal(full.code, code)
  const local = JSON.parse(sync.output)
  const complete = JSON.parse(full.output)
  assert.equal(local.scope, "local")
  assert.equal(local.ok, code === 0)
  assert.equal(local.connectors, undefined)
  assert.deepEqual(local.deferred, ["integrations"])
  assert.deepEqual(
    local.checks,
    complete.checks.filter((row: DoctorCheck) => !row.id.startsWith("host:")),
  )
  assert.deepEqual(local.fixed, [])
  assert.deepEqual(local.unfixable, [])
  return local.checks as DoctorCheck[]
}

test("sync doctor shares passive project, identity and runtime checks and labels deferred evidence", async (t) => {
  const dir = fixture(t)
  const checks = await compare(dir, 0)
  for (const id of ["state", "orchestrator", "pins", "perms", "runtime:node", "machine:gemini-cli"])
    assert.ok(
      checks.some((row) => row.id === id),
      id,
    )
  const text = runCli(["doctor", "--project", dir])
  assert.equal(text.code, 0)
  assert.match(text.output, /local checks only/i)
  assert.match(text.output, /doctorCommand/)
  assert.doesNotMatch(text.output, /Type=notify|WSL|remote-node|delivery: PUSH|Node identity/i)
  const full = await doctorCommand(dir, false, true)
  assert.equal(full.code, 0)
  const connectors: ConnectorVerification[] = JSON.parse(full.output).connectors
  const desktop = connectors.find((row) => row.id === "claude-desktop")!
  assert.ok(desktop.supported_capabilities.includes("pull"))
  assert.ok(!desktop.supported_capabilities.includes("push"))
  assert.deepEqual(desktop.verified_capabilities, [])
  assert.equal(desktop.stages.model_communication_verified, null)
  assert.deepEqual(readdirSync(dir), [])
})

test("sync doctor returns failures for malformed state and pins without printing or altering the files", async (t) => {
  const dir = fixture(t)
  const root = join(dir, ".opencomms")
  const pins = join(root, "pins")
  mkdirSync(pins, { recursive: true })
  const files = [new StateStore(dir).file, new OrchestratorStore(dir).file, join(pins, "private-member.json")]
  const invalid = '{"password":"never-include-this-value"'
  for (const file of files) writeFileSync(file, invalid)
  const entries = readdirSync(root, { recursive: true })
  const checks = await compare(dir, 1)
  for (const id of ["state", "orchestrator", "pins"]) assert.equal(checks.find((row) => row.id === id)?.status, "fail")
  const output = runCli(["doctor", "--project", dir]).output
  assert.doesNotMatch(output + JSON.stringify(checks), /private-member|never-include-this-value/)
  assert.deepEqual(readdirSync(root, { recursive: true }), entries)
  for (const file of files) assert.equal(readFileSync(file, "utf8"), invalid)
})

test("doctor distinguishes copied member pins from damaged ones without disclosing or changing them", async (t) => {
  const dir = fixture(t)
  const original = join(dir, "private-original")
  const root = join(dir, ".opencomms")
  const pins = join(root, "pins")
  mkdirSync(original)
  mkdirSync(pins, { recursive: true })
  const member = "private-member"
  const payload = pinPayload(original, member, "codex", "private-session")
  const binding = JSON.parse(payload).project_binding
  const path = join(pins, member + ".json")
  for (const [contents, copied] of [
    [payload, true],
    [payload.replace(binding, "malformed"), false],
    [payload.replace('"codex"', '"bad.host"'), false],
  ] as const) {
    writeFileSync(path, contents)
    const rows = await compare(dir, 1)
    const row = rows.find((entry) => entry.id === "pins")!
    assert.equal(row.status, "fail")
    assert.equal(row.fixable, false)
    const output = runCli(["doctor", "--project", dir]).output
    for (const detail of [row.detail, output]) {
      if (copied) {
        assert.match(detail, /copied or moved/i)
        assert.match(detail, /original folder/i)
        assert.match(detail, /clean copy/i)
      } else {
        assert.match(detail, /invalid pin/i)
        assert.doesNotMatch(detail, /copied or moved/i)
      }
    }
    for (const value of [member, "private-session", "private-original", binding])
      assert.ok(!(output + JSON.stringify(rows)).includes(value))
    assert.deepEqual(readdirSync(pins), [member + ".json"])
    assert.equal(readFileSync(path, "utf8"), contents)
  }
})

test("sync doctor diagnoses a missing project and never falls back to the working directory", async (t) => {
  const dir = fixture(t)
  const rows = await compare(join(dir, "not here"), 1)
  assert.deepEqual(
    rows.map((row) => row.id),
    ["project"],
  )
  assert.deepEqual(readdirSync(dir), [])
})

test("doctor argument errors and help are consistent, synchronous repair and port probes require async dispatch", async (t) => {
  const dir = fixture(t)
  for (const args of [
    ["--unknown"],
    ["--json"],
    ["--project", dir],
    ["--port"],
    ["--port", "65536"],
    ["--fix", "--fix"],
    ["--port", "0"],
    ["positional"],
    ["--help"],
  ]) {
    const argv = ["--project", dir, "--json", ...args]
    const sync = runCli(["doctor", ...argv])
    const full = await onboardingCommand("doctor", argv, dir)
    assert.equal(sync.code, args[0] === "--help" ? 0 : 2)
    assert.deepEqual(sync, full)
    assert.doesNotThrow(() => JSON.parse(sync.output))
  }
  for (const args of [["--fix"], ["--port", "34000"], ["--fix", "--port", "34000"]]) {
    const sync = runCli(["doctor", "--project", dir, "--json", ...args])
    assert.equal(sync.code, 2)
    assert.equal(JSON.parse(sync.output).ok, false)
    assert.match(JSON.parse(sync.output).message, /doctorCommand/)
  }
  assert.deepEqual(readdirSync(dir), [])
})

test("malformed direct repair requests stop before the manager can detect or mutate", async (t) => {
  const dir = fixture(t)
  const manager = new IntegrationManager()
  const list = t.mock.method(manager, "list")
  for (const [project, fix, port, expected] of [
    [dir, true, 65536, "port"],
    [dir, "false" as unknown as boolean, undefined, "arguments"],
    ["", true, undefined, "project"],
  ] as const) {
    const report = await doctorReportWithManager(project, { fix, port }, manager)
    assert.equal(report.ok, false)
    assert.equal(report.checks[0]?.id, expected)
    assert.deepEqual(report.fixed, [])
  }
  assert.equal(list.mock.callCount(), 0)
  assert.equal((await doctorCommand(dir)).code, 0)
  assert.deepEqual(readdirSync(dir), [])
})

test("only async inspection evaluates adapter configuration and explicitly rejects malformed helper options", async (t) => {
  const dir = fixture(t)
  writeFileSync(join(dir, ".mcp.json"), '{"password":"never-include-this-value"')
  const sync = runCli(["doctor", "--json", "--project", dir])
  const report = JSON.parse(sync.output)
  assert.equal(report.scope, "local")
  assert.equal(report.connectors, undefined)
  const full = await doctorCommand(dir, false, true)
  assert.equal(full.code, 1)
  assert.equal(JSON.parse(full.output).checks.find((row: DoctorCheck) => row.id === "host:claude-code")?.status, "fail")
  assert.doesNotMatch(sync.output + full.output, /never-include-this-value/)
  assert.equal((await doctorCommand(dir, false, true, 65536)).code, 2)
  assert.equal((await doctorCommand(dir, "false" as unknown as boolean, true)).code, 2)
  assert.equal((await doctorCommand("", false, true)).code, 2)
  assert.equal(readFileSync(join(dir, ".mcp.json"), "utf8"), '{"password":"never-include-this-value"')
})

test("Linux unit diagnostics follow the installer location and only report file metadata", (t) => {
  const dir = fixture(t)
  const home = join(dir, "home")
  const xdg = join(dir, "xdg")
  const unit = (base: string) => join(base, "systemd", "user", "opencomms.service")
  const app = join(xdg, "OpenComms")
  const env = { HOME: home, XDG_CONFIG_HOME: xdg, OPENCOMMS_CONFIG_DIR: app }
  for (const path of [app, join(home, ".config")]) {
    mkdirSync(join(path, "systemd", "user"), { recursive: true })
    writeFileSync(unit(path), "untrusted-unit-data")
  }
  assert.match(linuxServiceCheck(env).detail, /No optional/)
  assert.match(linuxServiceCheck({ HOME: home }).detail, /file exists/)
  mkdirSync(join(xdg, "systemd", "user"), { recursive: true })
  writeFileSync(unit(xdg), "untrusted-unit-data")
  const found = linuxServiceCheck(env)
  assert.match(found.detail, /file exists.*enablement and running status unverified/)
  assert.doesNotMatch(found.detail, /untrusted-unit-data|installed|Type=notify/)
  assert.equal(linuxServiceCheck({ XDG_CONFIG_HOME: "relative" }).status, "warn")
  assert.equal(linuxServiceCheck({}).status, "warn")
  const other = join(dir, "other")
  mkdirSync(unit(other), { recursive: true })
  assert.equal(linuxServiceCheck({ XDG_CONFIG_HOME: other }).status, "warn")
})
