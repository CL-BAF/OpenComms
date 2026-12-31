import assert from "node:assert/strict"
import fs, { mkdtempSync, readdirSync, rmSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { doctorReport } from "../../../src/cli/doctor.js"
import { syncDoctor } from "../../../src/cli/doctor-read.js"
import { integrationAction, integrationsOverview, projectBootstrap } from "../../../src/gui/integrations.js"
import { readAdapterResource } from "../../../src/cli/adapter-resources.js"
import { requiredPluginBundle } from "../../../src/cli/install-opencode.js"
import { packDesktopBundle } from "../../../src/adapters/claude-desktop/package.js"

const assets = [
  ["opencomms-mcp", "mcp/main.js", "codex"],
  ["opencode-plugin", "plugin.bundled.js", "opencode"],
  ["claude-hook", "adapters/claude-code/hook-cli.js", "claude-code"],
  ["gemini-hook", "adapters/gemini-cli/hook-cli.js", "gemini-cli"],
  ["desktop-manifest", "adapters/claude-desktop/manifest.json", "claude-desktop"],
] as const

test("doctor verifies the package in a fresh project without changing overview or installing files", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "oc-doctor-package-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const read = fs.readFileSync
  const missing = "PRIVATE-test-install-path"
  let damaged = ""
  let reads = 0
  let replacement: string | undefined
  const mock = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
    if (String(args[0]) !== damaged) return read(...args)
    reads++
    if (replacement === undefined) throw new Error(missing)
    return replacement
  })
  syncBuiltinESMExports()
  try {
    for (const [id, file, host] of assets) {
      damaged = join(process.cwd(), "dist", file)
      const original = read(damaged, "utf8")
      for (replacement of [
        undefined,
        "  \n",
        original.slice(0, original.length / 2),
        "\0".repeat(original.length),
        original.slice(0, -1) + (original.endsWith(" ") ? "\n" : " "),
        ...(id === "desktop-manifest" ? ['{"name":"invalid"}'] : []),
      ]) {
        reads = 0
        assert.equal((await projectBootstrap(dir)).integration, "absent")
        assert.equal(reads, 0, "overview must not read " + id)
        const report = await doctorReport(dir, { fix: true })
        assert.equal(report.ok, false, id)
        const row = report.checks.find((c) => c.id === "package:adapters")
        assert.equal(row?.status, "fail")
        assert.equal(row?.fixable, false)
        assert.match(row!.detail, /reinstall OpenComms/i)
        assert.deepEqual(report.fixed, [])
        assert.equal(syncDoctor(["--project", dir, "--json"], dir).code, 1)
        const action = await integrationAction(dir, host, "install")
        assert.equal(action.ok, false, id)
        assert.match(action.warnings.join(" "), /reinstall OpenComms/i)
        assert.equal(JSON.stringify({ report, action }).includes(missing), false)
        assert.deepEqual(action.changedFiles, [])
        assert.deepEqual(readdirSync(dir), [])
      }
    }
  } finally {
    mock.mock.restore()
    syncBuiltinESMExports()
  }
  assert.equal((await doctorReport(dir, { fix: false })).ok, true)
})

test("the adapter checksum list is required and a project cannot supply it", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "oc-asset-list-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(process.cwd(), "dist", "adapter-checksums.json")
  const read = fs.readFileSync
  const original = read(path, "utf8")
  const before = process.cwd()
  fs.mkdirSync(join(dir, "dist"))
  fs.writeFileSync(join(dir, "dist", "adapter-checksums.json"), original)
  let replacement: string | undefined
  const mock = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
    if (String(args[0]) !== path) return read(...args)
    if (replacement === undefined) throw new Error("PRIVATE-path")
    return replacement
  })
  syncBuiltinESMExports()
  try {
    process.chdir(dir)
    for (replacement of [undefined, "{}", '{"claude-hook": "PRIVATE-hash"}', "{PRIVATE-data"]) {
      const result = await integrationAction(dir, "claude-code", "install")
      assert.equal(result.ok, false)
      assert.match(result.warnings.join(" "), /checksums/i)
      assert.doesNotMatch(JSON.stringify(result), /PRIVATE/)
      assert.deepEqual(result.changedFiles, [])
      assert.deepEqual(readdirSync(dir), ["dist"])
    }
  } finally {
    process.chdir(before)
    mock.mock.restore()
    syncBuiltinESMExports()
  }
})

test("setup names all damaged integrations and keeps the working host available", async (t) => {
  const project = mkdtempSync(join(tmpdir(), "oc-mixed-integrations-"))
  t.after(() => rmSync(project, { recursive: true, force: true }))
  for (const host of ["opencode", "claude-code", "codex", "gemini-cli", "claude-desktop"]) {
    const result = await integrationAction(project, host, "install")
    assert.ok(result.ok, result.warnings.join(" "))
  }
  const healthy = await projectBootstrap(project)
  assert.equal(healthy.integration, "current")
  assert.doesNotMatch(healthy.message, /reinstall/i)
  const names = (await integrationsOverview(project)).hosts
  const read = fs.readFileSync
  const affected = new Set<string>()
  const mock = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
    if (affected.has(String(args[0]))) throw new Error("PRIVATE-mixed-installation")
    return read(...args)
  })
  syncBuiltinESMExports()
  try {
    for (const [files, unavailable] of [
      [["adapters/claude-code/hook-cli.js"], ["claude-code"]],
      [["mcp/main.js"], ["claude-code", "codex", "gemini-cli", "claude-desktop"]],
      [["adapter-checksums.json"], ["opencode", "claude-code", "codex", "gemini-cli", "claude-desktop"]],
    ] as const) {
      affected.clear()
      for (const file of files) affected.add(join(process.cwd(), "dist", file))
      const advice = await projectBootstrap(project)
      assert.match(advice.message, /reinstall OpenComms/i)
      assert.doesNotMatch(advice.message, /PRIVATE/)
      assert.equal((advice.message.match(/reinstall OpenComms/gi) ?? []).length, 1)
      for (const host of unavailable)
        assert.ok(advice.message.includes(names.find((row) => row.id === host)!.name), advice.message)
      if (files[0] !== "adapter-checksums.json") {
        assert.equal(advice.provider, "opencode")
        assert.equal(advice.integration, "current")
        assert.equal(advice.action, "continue")
      } else {
        assert.equal(advice.integration, "broken")
        assert.equal(advice.action, "continue")
      }
    }
  } finally {
    mock.mock.restore()
    syncBuiltinESMExports()
  }
  assert.equal((await projectBootstrap(project)).message, healthy.message)
})

test("unreadable installation files are diagnosed before repair, removal or packing without blaming the project", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "oc-card-package-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const read = fs.readFileSync
  let damaged = ""
  const mock = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
    if (String(args[0]) === damaged) throw new Error("EISDIR: PRIVATE-install-location")
    return read(...args)
  })
  syncBuiltinESMExports()
  try {
    for (const [, file, host] of [...assets, ["list", "adapter-checksums.json", "claude-desktop"]] as const) {
      const project = mkdtempSync(join(root, host + "-"))
      damaged = ""
      assert.ok((await integrationAction(project, host, "install")).ok)
      const before = readdirSync(project, { recursive: true }).sort()
      damaged = join(process.cwd(), "dist", file)
      const overview = await integrationsOverview(project)
      for (const other of overview.hosts) {
        if (other.id !== host) assert.equal(other.status, "absent", host + " must not affect " + other.id)
      }
      const row = overview.hosts.find((item) => item.id === host)!
      assert.equal(row.status, "broken")
      assert.match(row.issues[0]!, /reinstall OpenComms/i, host)
      assert.equal(row.actions.repair, false)
      assert.equal(row.actions.uninstall, true)
      const advice = await projectBootstrap(project)
      assert.match(advice.message, /reinstall OpenComms/i, host)
      assert.notEqual(advice.action, "repair")
      assert.doesNotMatch(
        JSON.stringify({ overview, advice }),
        /PRIVATE-install-location|EISDIR|Check local configuration syntax/,
      )
      if (host === "claude-desktop" || host === "codex") {
        const result = packDesktopBundle(project)
        assert.equal(result.ok, false)
        assert.match(result.message, /reinstall OpenComms/i)
        assert.doesNotMatch(result.message, /PRIVATE|EISDIR|project/i)
      }
      if (host === "opencode") assert.throws(() => requiredPluginBundle(), /reinstall OpenComms/i)
      if (host === "codex") assert.throws(() => readAdapterResource("opencomms-mcp"), /reinstall OpenComms/i)
      assert.deepEqual(readdirSync(project, { recursive: true }).sort(), before)
      damaged = ""
      assert.ok((await integrationAction(project, host, "uninstall")).ok)
    }
  } finally {
    mock.mock.restore()
    syncBuiltinESMExports()
  }
})

test("a failed removal identifies a damaged package without blocking hosts that can still be removed", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "oc-missing-uninstall-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const read = fs.readFileSync
  let missing = ""
  const mock = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
    if (String(args[0]) === missing) throw new Error("PRIVATE-package-location")
    return read(...args)
  })
  syncBuiltinESMExports()
  try {
    for (const [host, file, label] of [
      ["opencode", "plugin.bundled.js", "OpenCode plugin"],
      ["claude-code", "adapters/claude-code/hook-cli.js", "Claude Code hook"],
      ["claude-desktop", "adapters/claude-desktop/manifest.json", "Claude Desktop manifest"],
      ["claude-desktop", "mcp/main.js", "MCP server"],
      ["claude-code", "mcp/main.js", "MCP server"],
      ["codex", "mcp/main.js", ""],
      ["gemini-cli", "mcp/main.js", ""],
    ] as const) {
      const dir = mkdtempSync(join(root, host + "-"))
      missing = ""
      assert.equal((await integrationAction(dir, host, "install")).ok, true)
      const snapshot = () => readdirSync(dir, { recursive: true }).sort()
      const before = snapshot()
      missing = join(process.cwd(), "dist", file)
      const result = await integrationAction(dir, host, "uninstall")
      assert.equal(result.ok, !label, host + " " + file)
      assert.doesNotMatch(JSON.stringify(result), /PRIVATE-package-location/)
      if (label) {
        assert.ok(result.warnings.join(" ").includes(label), result.warnings.join(" "))
        assert.match(result.warnings.join(" "), /reinstall OpenComms/)
        assert.deepEqual(result.changedFiles, [])
        assert.deepEqual(snapshot(), before)
        missing = ""
        assert.ok((await integrationAction(dir, host, "uninstall")).ok)
      }
    }
  } finally {
    mock.mock.restore()
    syncBuiltinESMExports()
  }
})
