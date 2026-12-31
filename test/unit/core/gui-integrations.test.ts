import { test } from "node:test"
import assert from "node:assert/strict"
import { syncBuiltinESMExports } from "node:module"
import fs, { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, sep } from "node:path"
import {
  integrationsOverview,
  integrationAction,
  projectBootstrap,
  LIFECYCLE_ACTIONS,
  type IntegrationsOverview,
} from "../../../src/gui/integrations.js"
import { getInstalledVersion, updateIntegrationMarker } from "../../../src/integrations/versioning.js"
import { VERSION } from "../../../src/version.js"
import { doctorReport } from "../../../src/cli/doctor.js"
import { registerProjectMember } from "../../../src/integrations/member-registration.js"
import { checkProjectMcp, MEMBER_PLACEHOLDER, projectMcpServer } from "../../../src/integrations/shared-artifacts.js"
import { createDefaultManager } from "../../../src/integrations/registry.js"

const HOST_IDS = ["opencode", "claude-code", "codex", "claude-desktop", "chatgpt", "gemini-cli"]

function mkTmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

function cleanup(dir: string): void {
  rmSync(dir, { recursive: true, force: true })
}

function distReady(): boolean {
  return existsSync(join(process.cwd(), "dist", "plugin.bundled.js"))
}

function statusOf(overview: IntegrationsOverview, id: string): IntegrationHostViewLike {
  const found = overview.hosts.find((h) => h.id === id)
  assert.ok(found, `expected host ${id} in overview`)
  return found
}

interface IntegrationHostViewLike {
  id: string
  status: string
  installedVersion: string | null
  actions: Record<string, boolean>
}

test("overview: fresh project — all hosts absent, install offered, uninstall withheld", async () => {
  const dir = mkTmp("oc-gi-fresh-")
  try {
    const overview = await integrationsOverview(dir)
    assert.equal(overview.currentVersion, VERSION)
    assert.deepEqual(
      overview.hosts.map((h) => h.id).sort(),
      [...HOST_IDS].sort(),
      "overview covers exactly the five registered hosts",
    )
    for (const id of HOST_IDS) {
      const host = statusOf(overview, id)
      assert.equal(host.status, "absent", id)
      assert.equal(host.actions.install, true, `${id}: absent => install offered`)
      assert.equal(host.actions.uninstall, false, `${id}: absent => uninstall withheld`)
      assert.equal(host.actions.update, false)
      assert.equal(host.actions.repair, false)
    }
  } finally {
    cleanup(dir)
  }
})

test("bootstrap defers package reads until there is a project file to compare", async (t) => {
  if (!distReady()) return t.skip("dist missing — run npm run build")
  const dir = mkTmp("oc-gi-reads-")
  const dist = join(process.cwd(), "dist") + sep
  const reads = t.mock.method(fs, "readFileSync")
  const packaged = () => reads.mock.calls.map((c) => String(c.arguments[0])).filter((path) => path.startsWith(dist))
  syncBuiltinESMExports()
  try {
    assert.equal((await projectBootstrap(dir)).integration, "absent")
    assert.deepEqual(packaged(), [])
    assert.deepEqual(readdirSync(dir), [])

    const plugin = join(dist, "plugin.bundled.js")
    assert.ok((await integrationAction(dir, "opencode", "install")).ok)
    assert.ok(packaged().includes(plugin))
    reads.mock.resetCalls()
    assert.equal((await projectBootstrap(dir)).integration, "current")
    assert.deepEqual(packaged(), [plugin, join(dist, "adapter-checksums.json")])

    const path = join(dir, ".opencode", "plugins", "plugin.js")
    writeFileSync(path, "// local edits")
    assert.equal((await projectBootstrap(dir)).integration, "broken")
    assert.equal((await integrationAction(dir, "opencode", "repair")).ok, false)
    assert.equal(fs.readFileSync(path, "utf8"), "// local edits")
  } finally {
    reads.mock.restore()
    syncBuiltinESMExports()
    cleanup(dir)
  }
})

test("a copied registration explains the project mismatch and is never rewritten", async (t) => {
  const root = mkTmp("oc-copied-host-")
  t.after(() => cleanup(root))
  for (const id of ["codex", "claude-code", "gemini-cli"]) {
    const project = mkdtempSync(join(root, "source-"))
    const copy = join(root, "copy-" + id)
    assert.equal((await integrationAction(project, id, "install")).ok, true)
    fs.cpSync(project, copy, { recursive: true })
    const host = (await integrationsOverview(copy)).hosts.find((item) => item.id === id)!
    assert.equal(host.status, "broken")
    assert.match(host.issues.join(" "), /project path/i)
    assert.match(host.verification.trust, /disabled/i)
    const guide = host.verification.guidance.join(" ")
    assert.match(guide, /opencomms doctor/)
    assert.match(guide, /restore the original path/i)
    assert.equal(guide.match(/original folder/gi)?.length, 1)
    assert.match(guide, /clean copy/i)
    assert.doesNotMatch(guide, /linked watch|verify a wake|opencomms_pull/i)
    assert.equal(host.verification.stages.configuration_validated, false)
    assert.equal(host.actions.repair, false)
    assert.equal(host.actions.uninstall, false)
    assert.equal((await projectBootstrap(copy)).action, "continue")
    // The path is already part of the registration, even before the first member is pinned.
    for (const fix of [false, true]) {
      const report = await doctorReport(copy, { fix })
      const row = report.checks.find((check) => check.id === "host:" + id)!
      assert.equal(row.status, "fail")
      assert.equal(row.fixable, false)
      assert.match(row.detail, /copied or moved/)
      assert.match(row.detail, /original folder/)
      assert.ok(!row.detail.includes(root))
      assert.ok(host.issues.includes(row.detail))
      assert.equal(host.verification.guidance[0], row.detail)
      assert.deepEqual(report.fixed, [])
    }
    for (const action of ["repair", "uninstall"]) {
      const result = await integrationAction(copy, id, action)
      assert.equal(result.ok, false)
      assert.match(result.warnings.join(" "), /project path/i)
      assert.equal(result.warnings.join(" ").includes(root), false)
      assert.deepEqual(result.changedFiles, [])
    }
    const stale = await integrationAction(copy, id, "repair", { status: "installed", installed_version: VERSION })
    assert.equal(stale.ok, false)
    assert.match(stale.warnings.join(" "), /refresh integrations/i)
    assert.deepEqual(readdirSync(copy, { recursive: true }).sort(), readdirSync(project, { recursive: true }).sort())
    for (const file of readdirSync(project, { recursive: true, encoding: "utf8" })) {
      if (fs.statSync(join(project, file)).isFile())
        assert.ok(fs.readFileSync(join(copy, file)).equals(fs.readFileSync(join(project, file))))
    }
  }
})

const projectMcpFiles = [
  ["codex", ".codex/config.toml"],
  ["claude-code", ".mcp.json"],
  ["gemini-cli", ".gemini/settings.json"],
] as const

test(
  "the same Windows folder under another letter case is not a copy",
  { skip: process.platform !== "win32" },
  async (t) => {
    const root = mkTmp("oc-same-host-")
    t.after(() => cleanup(root))
    for (const [id, file] of projectMcpFiles) {
      const project = join(root, "Project-" + id)
      mkdirSync(project)
      assert.equal((await integrationAction(project, id, "install")).ok, true)
      const saved = fs.readFileSync(join(project, file), "utf8")
      // A shell can keep the letter case that was typed, including the drive.
      const drive = project.replace(/^[a-z]/i, (c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase()))
      const folder = join(root, "project-" + id)
      const aliases = [drive]
      if (
        existsSync(folder) &&
        fs.lstatSync(folder, { bigint: true }).ino === fs.lstatSync(project, { bigint: true }).ino
      )
        aliases.push(folder)
      for (const typed of aliases) {
        const host = (await integrationsOverview(typed)).hosts.find((item) => item.id === id)!
        assert.equal(host.actions.uninstall, true)
        const row = (await doctorReport(typed, { fix: true })).checks.find((check) => check.id === "host:" + id)!
        assert.match(row.detail, /install-member/)
        assert.equal(
          (await createDefaultManager().get(id)!.install({ projectDir: typed, currentVersion: VERSION })).ok,
          true,
        )
        assert.equal(fs.readFileSync(join(project, file), "utf8"), saved)
      }
      const member = registerProjectMember(aliases.at(-1)!, { host: id, memberId: "one" })
      assert.equal(member.ok, true)
      const registered = fs.readFileSync(join(project, file), "utf8")
      assert.equal(registered, saved.replace(MEMBER_PLACEHOLDER, "one"))
      const current = (await integrationsOverview(project)).hosts.find((item) => item.id === id)!
      assert.equal(current.status, "installed")
    }
  },
)

test("only a consistent, verified project prefix can vary in a generated launch command", async (t) => {
  const root = mkTmp("oc-exact-path-")
  t.after(() => cleanup(root))
  for (const [id, file] of projectMcpFiles) {
    const project = join(root, "Example-" + id)
    mkdirSync(project)
    assert.equal((await integrationAction(project, id, "install")).ok, true)
    const saved = fs.readFileSync(join(project, file), "utf8")
    for (const [before, after] of [
      ["--host", "--HOST"],
      ["opencomms-mcp.mjs", "OpenComms-mcp.mjs"],
      // Change only the runner's prefix, leaving the project argument untouched.
      ["Example-" + id, "example-" + id],
    ] as const) {
      const changed = saved.replace(before, after)
      assert.notEqual(changed, saved)
      writeFileSync(join(project, file), changed)
      const row = (await integrationsOverview(project)).hosts.find((item) => item.id === id)!
      assert.match(row.issues.join(" "), /project path/i)
      assert.equal(row.actions.uninstall, false)
      assert.equal(fs.readFileSync(join(project, file), "utf8"), changed)
    }
  }
})

test(
  "same letters in distinct Windows directories do not prove a project match",
  { skip: process.platform !== "win32" },
  (t) => {
    const root = mkTmp("oc-case-sensitive-")
    t.after(() => cleanup(root))
    const project = join(root, "Project")
    const saved = join(root, "project")
    const other = join(root, "other")
    mkdirSync(project)
    mkdirSync(other)
    // Simulate a case-sensitive volume without changing filesystem settings.
    const stat = fs.lstatSync
    const fake = t.mock.method(fs, "lstatSync", (path: fs.PathLike, options?: fs.StatOptions) =>
      stat(path === saved ? other : path, options),
    )
    syncBuiltinESMExports()
    try {
      assert.notEqual(fs.lstatSync(project, { bigint: true }).ino, fs.lstatSync(saved, { bigint: true }).ino)
      for (const id of ["codex", "gemini-cli"] as const) {
        const server = projectMcpServer(saved, id)
        assert.throws(() => checkProjectMcp(project, id, server), /mismatched/)
      }
    } finally {
      fake.mock.restore()
      syncBuiltinESMExports()
    }
  },
)

test("an invalid ownership record still blocks detection when the project file is absent", async () => {
  const dir = mkTmp("oc-gi-receipt-")
  try {
    const receipts = join(dir, ".opencomms", "owned-files")
    mkdirSync(receipts, { recursive: true })
    for (const id of ["opencode", "claude-code", "gemini-cli", "claude-desktop"]) {
      const receipt = join(receipts, id + ".json")
      writeFileSync(receipt, "{")
      assert.equal(statusOf(await integrationsOverview(dir), id).status, "broken", id)
      assert.equal((await integrationAction(dir, id, "install")).ok, false, id)
      assert.equal(fs.readFileSync(receipt, "utf8"), "{")
      fs.unlinkSync(receipt)
    }
    assert.deepEqual(readdirSync(dir), [".opencomms"])
  } finally {
    cleanup(dir)
  }
})

for (const id of HOST_IDS) {
  test("setup recovery for " + id + " distinguishes a surviving record from a fresh install", async (t) => {
    if (!distReady()) return t.skip("dist missing — run npm run build")
    const root = mkTmp("oc-gi-lost-")
    try {
      const installed = join(root, "installed")
      mkdirSync(installed)
      assert.ok((await integrationAction(installed, id, "install")).ok)
      const original = await integrationsOverview(installed)
      const expected = statusOf(original, id)
      for (const other of HOST_IDS.filter((host) => host !== id)) {
        assert.equal(statusOf(original, other).status, "absent", "shared files alone cannot identify " + other)
      }

      const marker = "integration.json"
      const receipt = join("owned-files", id + ".json")
      const cases = id === "codex" ? [[marker]] : [[marker], [receipt], [marker, receipt]]
      for (const records of cases) {
        const dir = mkdtempSync(join(root, "lost-"))
        mkdirSync(join(dir, ".opencomms", "owned-files"), { recursive: true })
        for (const name of records) {
          fs.copyFileSync(join(installed, ".opencomms", name), join(dir, ".opencomms", name))
        }
        const lost = statusOf(await integrationsOverview(dir), id)
        assert.equal(lost.status, "broken", records.join(", "))
        assert.equal(lost.actions.install, false)
        assert.equal(lost.actions.repair, true)
        const advice = await projectBootstrap(dir)
        assert.equal(advice.provider, id)
        assert.equal(advice.action, "repair")
        const snapshot = readdirSync(dir, { recursive: true }).sort()
        const automatic = await doctorReport(dir, { fix: true })
        const check = automatic.checks.find((item) => item.id === "host:" + id)
        assert.equal(check?.fixable, false, id)
        assert.match(check!.detail, /explicit|manually/i)
        assert.ok(check!.detail.includes("opencomms install " + id))
        assert.ok(check!.detail.includes("opencomms uninstall " + id))
        assert.deepEqual(automatic.fixed, [])
        assert.deepEqual(readdirSync(dir, { recursive: true }).sort(), snapshot)
        const guarded = await createDefaultManager().repairIfPresent(
          { projectDir: dir, currentVersion: VERSION },
          id,
          "broken",
        )
        assert.equal(guarded.ok, false, "the locked recheck must refuse a record-only target")
        assert.deepEqual(readdirSync(dir, { recursive: true }).sort(), snapshot)
        const remove = mkdtempSync(join(root, "remove-"))
        fs.cpSync(join(dir, ".opencomms"), join(remove, ".opencomms"), { recursive: true })
        const removed = await integrationAction(remove, id, "uninstall")
        assert.ok(removed.ok, removed.warnings.join(" "))
        assert.match(removed.actions.join(" "), /removed the saved integration record/i)
        assert.equal(statusOf(await integrationsOverview(remove), id).status, "absent")

        const legacy = mkdtempSync(join(root, "legacy-"))
        fs.cpSync(join(dir, ".opencomms"), join(legacy, ".opencomms"), { recursive: true })
        const allowed =
          id === "opencode" ||
          id === "chatgpt" ||
          ((id === "claude-code" || id === "gemini-cli") && !records.includes(marker)) ||
          (id === "claude-desktop" && !records.includes(receipt))
        assert.equal((await integrationAction(legacy, id, "install")).ok, allowed)

        const stale = { status: "absent", installed_version: lost.installedVersion }
        assert.equal((await integrationAction(dir, id, "install", stale)).ok, false)
        assert.equal((await integrationAction(dir, id, "install", null)).ok, false)
        assert.ok((await integrationAction(dir, id, "repair")).ok)
        const repaired = statusOf(await integrationsOverview(dir), id)
        assert.equal(repaired.status, expected.status)
        assert.equal(repaired.installedVersion, VERSION)
        assert.deepEqual(repaired.actions, expected.actions)
        assert.ok((await integrationAction(dir, id, "uninstall")).ok)
        assert.equal(statusOf(await integrationsOverview(dir), id).status, "absent")
      }
    } finally {
      cleanup(root)
    }
  })
}

test("setup advice prioritizes a host in use over a leftover record", async (t) => {
  const dir = mkTmp("oc-gi-priority-")
  t.after(() => cleanup(dir))
  updateIntegrationMarker(dir, "opencode", { version: VERSION })
  assert.ok((await integrationAction(dir, "codex", "install")).ok)
  assert.equal((await projectBootstrap(dir)).provider, "codex")
  assert.ok((await integrationAction(dir, "codex", "uninstall")).ok)
  assert.ok((await integrationAction(dir, "chatgpt", "install")).ok)
  updateIntegrationMarker(dir, "chatgpt", { version: "0.0.1" })
  const advice = await projectBootstrap(dir)
  assert.equal(advice.provider, "chatgpt")
  assert.equal(advice.action, "update")
})

test("a legacy install cannot downgrade a recorded build or repair a partial registration", async () => {
  const dir = mkTmp("oc-gi-legacy-")
  try {
    const host = "opencode"
    const plugin = join(dir, ".opencode", "plugins", "plugin.js")
    const config = join(dir, "opencode.json")
    updateIntegrationMarker(dir, host, { version: "999.0.0" })
    assert.equal((await integrationAction(dir, host, "install")).ok, false)
    assert.equal(getInstalledVersion(dir, host), "999.0.0")
    assert.equal(existsSync(config), false)
    updateIntegrationMarker(dir, host, { version: VERSION })
    const registration = JSON.stringify({ plugin: [".opencode/plugins/plugin.js"] })
    writeFileSync(config, registration)
    assert.equal((await integrationAction(dir, host, "install")).ok, false)
    assert.equal(fs.readFileSync(config, "utf8"), registration)
    assert.equal(existsSync(plugin), false)
  } finally {
    cleanup(dir)
  }
})

test("overview: installed opencode — verify offered, uninstall offered, update/repair withheld", async (t) => {
  if (!distReady()) {
    t.skip("dist missing — run npm run build")
    return
  }
  const dir = mkTmp("oc-gi-installed-")
  try {
    const report = await integrationAction(dir, "opencode", "install")
    assert.equal(report.ok, true, report.warnings.join("; "))
    const overview = await integrationsOverview(dir)
    const opencode = statusOf(overview, "opencode")
    assert.equal(opencode.status, "installed")
    assert.equal(opencode.installedVersion, VERSION)
    assert.equal(opencode.actions.verify, true)
    assert.equal(opencode.actions.uninstall, true)
    assert.equal(opencode.actions.install, false)
    assert.equal(opencode.actions.update, false)
  } finally {
    cleanup(dir)
  }
})

test("integrationAction: unknown verb and unknown id rejected BEFORE the manager", async () => {
  const dir = mkTmp("oc-gi-action-")
  try {
    const badVerb = await integrationAction(dir, "opencode", "explode")
    assert.equal(badVerb.ok, false)
    assert.match(badVerb.warnings.join(" "), /Unknown action "explode"/)
    assert.deepEqual(badVerb.changedFiles, [])
    assert.deepEqual([...LIFECYCLE_ACTIONS].sort(), ["install", "repair", "uninstall", "update", "verify"])

    const badId = await integrationAction(dir, "not-a-host", "install")
    assert.equal(badId.ok, false)
    assert.match(badId.warnings.join(" "), /Unknown integration "not-a-host"/)
    assert.ok(!existsSync(join(dir, ".opencode")), "rejected action wrote nothing")
  } finally {
    cleanup(dir)
  }
})

test("bootstrap: fresh project offers install and writes NOTHING (offer-only guarantee)", async () => {
  const dir = mkTmp("oc-gi-boot-fresh-")
  try {
    const before = readdirSync(dir)
    const decision = await projectBootstrap(dir)
    assert.equal(decision.integration, "absent")
    assert.equal(decision.action, "install")
    assert.match(decision.message, /not installed/i)
    assert.deepEqual(readdirSync(dir), before, "projectBootstrap must not mutate the project")
  } finally {
    cleanup(dir)
  }
})

test("bootstrap: current integration continues; outdated offers update", async (t) => {
  if (!distReady()) {
    t.skip("dist missing — run npm run build")
    return
  }
  const dir = mkTmp("oc-gi-boot-cur-")
  try {
    assert.equal((await integrationAction(dir, "opencode", "install")).ok, true)
    const current = await projectBootstrap(dir)
    assert.equal(current.integration, "current")
    assert.equal(current.action, "continue")

    updateIntegrationMarker(dir, "opencode", { version: "0.0.1" })
    const outdated = await projectBootstrap(dir)
    assert.equal(outdated.integration, "outdated")
    assert.equal(outdated.action, "update")
  } finally {
    cleanup(dir)
  }
})

test("bootstrap: broken integration offers repair (partial install)", async (t) => {
  if (!distReady()) {
    t.skip("dist missing — run npm run build")
    return
  }
  const dir = mkTmp("oc-gi-boot-broken-")
  try {
    assert.equal((await integrationAction(dir, "opencode", "install")).ok, true)
    rmSync(join(dir, ".opencode", "plugins", "plugin.js"))
    const decision = await projectBootstrap(dir)
    assert.equal(decision.integration, "broken")
    assert.equal(decision.action, "repair")
  } finally {
    cleanup(dir)
  }
})

test("bootstrap: legacy v1 state without v2 => migration_required (continue, never auto-migrate)", async () => {
  const dir = mkTmp("oc-gi-boot-legacy-")
  try {
    mkdirSync(join(dir, ".opencode-comms"), { recursive: true })
    writeFileSync(
      join(dir, ".opencode-comms", "state.json"),
      JSON.stringify({ schema_version: 1, channels: {} }),
      "utf8",
    )
    const decision = await projectBootstrap(dir)
    assert.equal(decision.integration, "migration_required")
    assert.equal(decision.action, "continue", "migration is automatic at plugin load — the GUI never runs it")
    assert.ok(!existsSync(join(dir, ".opencomms")), "bootstrap must not create v2 state itself")
  } finally {
    cleanup(dir)
  }
})

test("bootstrap: v2 state present + legacy dir present => NEVER migration_required (store.ts parity)", async (t) => {
  if (!distReady()) {
    t.skip("dist missing — run npm run build")
    return
  }
  const dir = mkTmp("oc-gi-boot-v2-legacy-")
  try {
    assert.equal((await integrationAction(dir, "opencode", "install")).ok, true)
    mkdirSync(join(dir, ".opencomms"), { recursive: true })
    writeFileSync(
      join(dir, ".opencomms", "state.json"),
      JSON.stringify({ schema_version: 2, channels: {}, messages: {}, queues: {}, delivered_to: {}, errors: [] }),
      "utf8",
    )
    mkdirSync(join(dir, ".opencode-comms"), { recursive: true })
    writeFileSync(join(dir, ".opencode-comms", "state.json"), JSON.stringify({ schema_version: 1 }), "utf8")
    const decision = await projectBootstrap(dir)
    assert.equal(decision.integration, "current")
    assert.equal(decision.action, "continue")
  } finally {
    cleanup(dir)
  }
})

test("bootstrap: malformed / foreign-schema marker => incompatible mapped to the SAME repair path", async () => {
  const dir = mkTmp("oc-gi-boot-marker-")
  try {
    mkdirSync(join(dir, ".opencomms"), { recursive: true })
    writeFileSync(join(dir, ".opencomms", "integration.json"), "{ corrupt", "utf8")
    const malformed = await projectBootstrap(dir)
    assert.equal(malformed.integration, "incompatible")
    assert.equal(malformed.action, "repair")

    writeFileSync(
      join(dir, ".opencomms", "integration.json"),
      JSON.stringify({ schema_version: 99, integrations: {} }),
      "utf8",
    )
    const foreign = await projectBootstrap(dir)
    assert.equal(foreign.integration, "incompatible")
    assert.equal(foreign.action, "repair", "no third path — repair() rebuilds the marker")
  } finally {
    cleanup(dir)
  }
})

test("bootstrap: uninstall via integrationAction closes the lifecycle (absent again)", async (t) => {
  if (!distReady()) {
    t.skip("dist missing — run npm run build")
    return
  }
  const dir = mkTmp("oc-gi-boot-cycle-")
  try {
    assert.equal((await integrationAction(dir, "opencode", "install")).ok, true)
    assert.equal(getInstalledVersion(dir, "opencode"), VERSION)
    const removed = await integrationAction(dir, "opencode", "uninstall")
    assert.equal(removed.ok, true, removed.warnings.join("; "))
    assert.equal(getInstalledVersion(dir, "opencode"), null, "marker removed by uninstall")
    const decision = await projectBootstrap(dir)
    assert.equal(decision.integration, "absent")
    assert.equal(decision.action, "install")
  } finally {
    cleanup(dir)
  }
})
