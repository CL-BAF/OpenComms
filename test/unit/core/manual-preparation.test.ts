/** Project-local files only. Never import a client, probe a runtime or apply its configuration. */
import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import {
  linkSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { inspectDoctor } from "../../../src/cli/doctor-read.js"
import { doctorReport } from "../../../src/cli/doctor.js"
import { onboardingCommand } from "../../../src/cli/onboarding.js"
import { integrationAction, integrationsOverview } from "../../../src/gui/integrations.js"
import { startGuiServer } from "../../../src/gui/server.js"
import { createMcpProfile, MCP_PROFILE_HOSTS, PROFILE_BUNDLE_REL } from "../../../src/integrations/mcp-profiles.js"
import { registerProjectMember } from "../../../src/integrations/member-registration.js"
import { prepareOwnedFiles } from "../../../src/integrations/owned-files.js"
import { MCP_BUNDLE_REL, prepareMcpBundle } from "../../../src/integrations/shared-artifacts.js"
import { LEGACY_MEMBER_PIN_FILE, pinPayload } from "../../../src/mcp/identity.js"
import { BRIDGE_MAX_LINE_BYTES, runBridge } from "../../../src/orchestrator/bridge.js"

const memberId = "private-profile-fixture"
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), "oc-preparation-"))
  const previous = process.env
  process.env = {
    HOME: dir,
    USERPROFILE: dir,
    OPENCOMMS_CONFIG_DIR: join(dir, "settings"),
    PATH: "",
    OPENCOMMS_NO_SPAWN: "1",
  }
  const remote = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("A profile check cannot contact a service.")
  })
  t.after(() => {
    process.env = previous
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
    assert.equal(remote.mock.callCount(), 0)
  })
  const path = join(dir, PROFILE_BUNDLE_REL)
  const register = (withMcp = true) => registerProjectMember(dir, { memberId, host: "cursor", withMcp })
  const profile = () => createMcpProfile({ host: "cursor", projectDir: dir, memberId })
  const tree = () =>
    readdirSync(dir, { recursive: true, encoding: "utf8" })
      .sort()
      .map((p) => {
        const item = join(dir, p)
        const stat = statSync(item)
        return [p, stat.mtimeMs, stat.isFile() ? readFileSync(item) : null]
      })
  async function inspect() {
    const before = tree()
    const data = await integrationsOverview(dir)
    const doctor = await doctorReport(dir, { fix: false })
    const cli = await onboardingCommand("init", ["--status", "--json"], dir)
    assert.equal(cli.code, 0, cli.output)
    const profiles = data.connectors.filter((c) => c.mode === "profile")
    assert.equal(profiles.length, MCP_PROFILE_HOSTS.length)
    const cursor = profiles.find((c) => c.id === "cursor")!
    assert.deepEqual(
      JSON.parse(cli.output).connectors.find((c: { id: string }) => c.id === "cursor"),
      cursor,
    )
    assert.deepEqual(
      doctor.connectors?.find((c) => c.id === "cursor"),
      cursor,
    )
    for (const row of profiles) {
      assert.equal(row.application, "unknown")
      assert.deepEqual(Object.values(row.stages), Array(6).fill(null))
      assert.deepEqual(row.verified_capabilities, [])
      assert.ok(!JSON.stringify(row).includes(memberId))
    }
    const checks = doctor.checks.filter((c) => c.id === "profiles")
    assert.ok(checks.length <= 1)
    assert.deepEqual(
      inspectDoctor(dir).checks.filter((c) => c.id === "profiles"),
      checks,
    )
    assert.deepEqual(tree(), before)
    return { cursor, profiles, doctor, check: checks[0] }
  }
  return { dir, path, register, profile, inspect }
}

test("manual preparation is distinct from the six client checks and counts member-only pins honestly", async (t) => {
  const { dir, register, profile, inspect } = fixture(t)
  const empty = await inspect()
  assert.deepEqual(empty.cursor.project_preparation!, { status: "absent", member: "absent", server: "absent" })
  assert.equal(empty.check, undefined)
  assert.ok(register(false).ok)
  const partial = await inspect()
  assert.deepEqual(partial.cursor.project_preparation!, {
    status: "incomplete",
    member: "registered",
    server: "absent",
  })
  assert.equal(partial.check?.status, "warn")
  assert.throws(profile, /shared MCP server/)
  prepareMcpBundle(dir).install()
  const shared = await inspect()
  assert.deepEqual(shared.cursor.project_preparation!, { status: "ready", member: "registered", server: "shared" })
  assert.doesNotThrow(profile)
  assert.ok(register().ok)
  const staged = await inspect()
  assert.deepEqual(staged.cursor.project_preparation!, { status: "ready", member: "registered", server: "staged" })
  assert.ok(staged.profiles.filter((c) => c.id !== "cursor").every((c) => c.project_preparation!.member === "absent"))
  for (const host of MCP_PROFILE_HOSTS.filter((h) => h !== "cursor"))
    assert.ok(registerProjectMember(dir, { host, memberId: memberId + "-" + host }).ok)
  const complete = await inspect()
  assert.ok(complete.profiles.every((c) => c.project_preparation!.status === "ready"))
  const pins = complete.doctor.checks.find((c) => c.id === "pins")!
  assert.equal(pins.status, "ok")
  assert.match(pins.detail, /member-only/)
  assert.equal(complete.check?.status, "ok")
  const controller = await startGuiServer({ projectDir: dir, hostname: "127.0.0.1", port: 0, listen: false })
  try {
    const lines: string[] = []
    const requests = ["integrations_overview", "integration_bootstrap"].map((cmd) =>
      JSON.stringify({ cmd, id: "check_" + cmd, args: {} }),
    )
    await runBridge(
      {
        ...controller.bridgeDeps()!,
        write(line) {
          lines.push(line)
        },
        error(message) {
          assert.fail(message)
        },
      },
      Readable.from(['{"hello_ok":true}\n', ...requests.map((line) => line + "\n")]),
    )
    assert.equal(lines.length, 3)
    for (const line of lines.slice(1)) {
      assert.ok(Buffer.byteLength(line) + 1 < BRIDGE_MAX_LINE_BYTES)
      const response = JSON.parse(line)
      assert.equal(response.ok, true)
      assert.deepEqual(
        response.data.connectors.filter((c: { mode: string }) => c.mode === "profile"),
        complete.profiles,
      )
    }
  } finally {
    await controller.close()
  }
})

test("manual preparation does not infer registration from a shared server or an environment-only export", async (t) => {
  const { dir, register, profile, inspect } = fixture(t)
  prepareMcpBundle(dir).install()
  assert.doesNotThrow(profile)
  const initial = await inspect()
  assert.equal(initial.check, undefined)
  assert.deepEqual(initial.cursor.project_preparation, { status: "incomplete", member: "absent", server: "shared" })
  writeFileSync(join(dir, MCP_BUNDLE_REL), "// changed")
  assert.equal((await inspect()).check, undefined)
  assert.ok(register(false).ok)
  assert.equal((await inspect()).check?.status, "fail")
  assert.throws(profile, /shared MCP server/)
  assert.ok(register().ok)
  assert.equal((await inspect()).check?.status, "ok")
  assert.equal(readFileSync(join(dir, MCP_BUNDLE_REL), "utf8"), "// changed")
})

test("conflicting legacy reservations cannot signal ready or conceal another native unbound pin", async (t) => {
  const { dir, register, profile, inspect } = fixture(t)
  assert.ok(register().ok)
  assert.ok(registerProjectMember(dir, { host: "codex", memberId: "unbound-worker" }).ok)
  const file = join(dir, ".opencomms", LEGACY_MEMBER_PIN_FILE)
  writeFileSync(file, pinPayload(dir, memberId, "cline"))
  const conflict = await inspect()
  assert.equal(conflict.cursor.project_preparation?.member, "conflict")
  assert.equal(conflict.profiles.find((c) => c.id === "cline")!.project_preparation?.member, "conflict")
  assert.equal(conflict.doctor.ok, false)
  assert.throws(profile, /Incompatible/)
  writeFileSync(file, pinPayload(dir, memberId, "cursor"))
  const fixed = await inspect()
  assert.equal(fixed.cursor.project_preparation?.status, "ready")
  const pins = fixed.doctor.checks.find((c) => c.id === "pins")!
  assert.equal(pins.status, "warn")
  assert.match(pins.detail, /1 member-only, 1 unbound/)
  assert.doesNotThrow(profile)
})

test("a damaged owned server never falls back to a good shared server or changes during detection", async (t) => {
  const { dir, path, register, profile, inspect } = fixture(t)
  prepareMcpBundle(dir).install()
  prepareOwnedFiles(dir, "manual-mcp", { [PROFILE_BUNDLE_REL]: "// older release" }).install()
  assert.ok(register(false).ok)
  const old = await inspect()
  assert.deepEqual(old.cursor.project_preparation!, {
    status: "repair_required",
    member: "registered",
    server: "outdated",
  })
  assert.match(old.check!.detail, /--with-mcp/)
  assert.throws(profile, /differs/)
  assert.ok(register().ok)
  const saved = readFileSync(path)
  unlinkSync(path)
  const missing = await inspect()
  assert.deepEqual(missing.cursor.project_preparation!, {
    status: "repair_required",
    member: "registered",
    server: "missing",
  })
  assert.equal(missing.check?.status, "fail")
  assert.throws(profile, /missing/)
  assert.ok(register().ok)
  assert.deepEqual(readFileSync(path), saved)
  writeFileSync(path, "// private-profile-fixture")
  const edited = await inspect()
  assert.deepEqual(edited.cursor.project_preparation!, {
    status: "review_required",
    member: "registered",
    server: "modified",
  })
  assert.equal(edited.check?.status, "fail")
  assert.equal(edited.check?.fixable, false)
  assert.ok(!JSON.stringify(edited.doctor).includes(memberId))
  assert.equal((await doctorReport(dir, { fix: true })).ok, false)
  assert.equal(register().ok, false)
  assert.equal(readFileSync(path, "utf8"), "// private-profile-fixture")
  assert.throws(profile, /Edited/)
  writeFileSync(path, saved)
  assert.equal((await inspect()).check?.status, "ok")
})

test("invalid or redirected local evidence stays unverified and preserved", async (t) => {
  const { dir, path, register, profile, inspect } = fixture(t)
  assert.ok(register().ok)
  const pin = join(dir, ".opencomms", "pins", memberId + ".json")
  const original = readFileSync(pin)
  writeFileSync(pin, pinPayload(dir, memberId, "cursor", "unsupported-native"))
  const conflict = await inspect()
  assert.deepEqual(conflict.cursor.project_preparation!, {
    status: "review_required",
    member: "conflict",
    server: "staged",
  })
  assert.equal(conflict.doctor.ok, false)
  assert.throws(profile, /Incompatible/)
  writeFileSync(pin, "{")
  assert.equal((await inspect()).cursor.project_preparation!.member, "unknown")
  writeFileSync(pin, original)
  const alias = join(dir, "alias")
  linkSync(path, alias)
  const invalid = await inspect()
  assert.equal(invalid.cursor.project_preparation!.server, "unknown")
  assert.equal(invalid.check?.status, "fail")
  assert.throws(profile)
  unlinkSync(alias)
  const receipt = join(dir, ".opencomms", "owned-files", "manual-mcp.json")
  writeFileSync(receipt, "{")
  const damaged = await inspect()
  assert.equal(damaged.check?.status, "fail")
  assert.equal(damaged.cursor.project_preparation!.status, "review_required")
  assert.throws(profile)
})

test("member-only Gemini MCP setup distinguishes startup hook correlation from delivery", async (t) => {
  const { dir } = fixture(t)
  assert.ok(registerProjectMember(dir, { host: "gemini-cli", memberId }).ok)
  const report = await doctorReport(dir, { fix: false })
  const pins = report.checks.find((c) => c.id === "pins")!
  assert.equal(pins.status, "ok")
  assert.match(pins.detail, /member-only/)
  const gemini = report.connectors!.find((c) => c.id === "gemini-cli")!
  assert.match(gemini.guidance.join(" "), /SessionStart.*already joined/)
  assert.match(gemini.guidance.join(" "), /BeforeAgent.*previously bound/)
  assert.match(gemini.guidance.join(" "), /opencomms_pull/)
})

test("doctor checks preserve the original failure and refresh shared profile observations after explicit repair", async (t) => {
  const { dir, register, profile } = fixture(t)
  assert.ok((await integrationAction(dir, "codex", "install")).ok)
  assert.ok(registerProjectMember(dir, { host: "codex", memberId: "codex-worker" }).ok)
  assert.ok(register(false).ok)
  unlinkSync(join(dir, MCP_BUNDLE_REL))
  const before = await doctorReport(dir, { fix: false })
  assert.equal(before.connectors?.find((c) => c.id === "cursor")?.project_preparation?.server, "missing")
  const repaired = await doctorReport(dir, { fix: true })
  assert.ok(repaired.fixed.some((entry) => entry.startsWith("repaired codex")))
  assert.equal(repaired.checks.find((c) => c.id === "profiles")?.status, "fail")
  assert.deepEqual(repaired.connectors, (await integrationsOverview(dir)).connectors)
  assert.equal(repaired.connectors?.find((c) => c.id === "cursor")?.project_preparation?.server, "shared")
  assert.doesNotThrow(profile)
  const clean = await doctorReport(dir, { fix: false })
  assert.equal(clean.checks.find((c) => c.id === "profiles")?.status, "ok")
  assert.ok(clean.ok)
})
