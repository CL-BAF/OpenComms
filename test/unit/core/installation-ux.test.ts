import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { test, type TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import { commandPathCheck, runtimeNodeCheck } from "../../../src/cli/doctor.js"
import { runCli } from "../../../src/cli/main.js"
import { updateCommand } from "../../../src/cli/update.js"

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "opencomms-setup-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test("help and version aliases agree, and setup help takes precedence over setup actions", () => {
  for (const [name, short] of [
    ["help", "-h"],
    ["version", "-v"],
  ] as const) {
    const canonical = runCli([name])
    assert.equal(canonical.code, 0)
    assert.deepEqual(runCli(["--" + name]), canonical)
    assert.deepEqual(runCli([short]), canonical)
  }
  for (const name of [
    "install",
    "uninstall",
    "install-member",
    "install-wizard",
    "uninstall-self",
    "update",
    "repair",
  ]) {
    const text = runCli([name, "--help"])
    assert.equal(text.code, 0)
    assert.match(text.output, /opencomms /)
    assert.deepEqual(runCli([name, "-h"]), text)
    assert.deepEqual(JSON.parse(runCli([name, "--help", "--json"]).output), { usage: text.output })
  }
  assert.equal(runCli(["install-wizard", "--unspecified"]).code, 1)
  assert.match(runCli(["uninstall-self", "--confirm", "--help"]).output, /Inno Setup/)
})

test("interface help keeps the desktop installer separate from the terminal and legacy wizard", () => {
  const help = runCli(["help"]).output
  assert.match(help, /opencomms gui --help/)
  assert.match(help, /opencomms tui --help/)
  assert.match(help, /install-wizard.*legacy Windows/i)
  assert.doesNotMatch(help, /double-clicking the exe/i)
  for (const command of ["gui", "tui"]) {
    const long = runCli([command, "--help"])
    assert.equal(long.code, 0)
    assert.deepEqual(runCli([command, "-h"]), long)
    assert.ok(long.output.includes("opencomms " + command + " --network"))
    assert.ok(long.output.includes("opencomms " + command + " --providers"))
  }
  const wizard = runCli(["install-wizard", "--help"])
  assert.match(wizard.output, /legacy/i)
  assert.match(wizard.output, /GUI installer/)
  assert.match(wizard.output, /opencomms tui/)
})

test("update guidance follows the installation type and rejects repeated options before any I/O", async () => {
  let calls = 0
  function forbidden(): never {
    calls++
    throw new Error("Update I/O was not expected")
  }
  const deps = {
    io: { fetchText: forbidden, fetchToFile: forbidden, execFile: forbidden },
    currentVersion: "1.6.0",
    execPath: "unused",
  }
  for (const platform of ["win32", "linux"] as const) {
    const result = await updateCommand(["--json"], { ...deps, platform, packaged: false })
    assert.equal(result.code, 1)
    const { ok, error } = JSON.parse(result.output)
    assert.equal(ok, false)
    assert.match(error, /npm update opencomms .*npm update -g opencomms/)
    assert.match(error, /tarball.*source checkout/)
    assert.doesNotMatch(error, /OpenComms-Setup/)
  }
  const win = await updateCommand([], { ...deps, platform: "win32", packaged: true })
  assert.equal(win.code, 1)
  assert.match(win.output, /Windows.*desktop GUI only.*opencomms-<version>\.tgz.*opencomms tui/)
  assert.doesNotMatch(win.output, /OpenComms-Setup|install-wizard/)
  for (const flag of ["--check", "--json"]) {
    const result = await updateCommand([flag, flag], { ...deps, platform: "linux", arch: "x64", packaged: true })
    assert.equal(result.code, 1)
    assert.match(result.output, /Usage/)
  }
  assert.equal(calls, 0)
})

test("doctor enforces the published Node floor for both npm and embedded builds", () => {
  const pkg = JSON.parse(readFileSync(new URL("../../../../package.json", import.meta.url), "utf8"))
  const minimum = pkg.engines.node.replace(/^>=/, "")
  for (const embedded of [false, true]) {
    const current = runtimeNodeCheck(minimum, embedded)
    assert.equal(current.status, "ok")
    assert.ok(current.detail.includes("requires Node " + minimum))
    assert.match(current.detail, embedded ? /^Embedded Node/ : /^Running Node/)
    for (const unsupported of ["20.12.0", "22.13.99", minimum + "-rc.1", "malformed-marker"]) {
      const failed = runtimeNodeCheck(unsupported, embedded)
      assert.equal(failed.status, "fail")
      assert.equal(failed.fixable, false)
      assert.doesNotMatch(failed.detail, /malformed-marker/)
    }
    assert.equal(runtimeNodeCheck("99.0.0", embedded).status, "ok")
  }
})

test("doctor detects competing commands with spaces without exposing paths or counting npm wrappers twice", (t) => {
  const root = fixture(t)
  const first = join(root, "private folder A")
  const second = join(root, "private folder B")
  const windows = process.platform === "win32"
  for (const dir of [first, second]) mkdirSync(dir)
  const path = [first, first, second].join(delimiter)
  const missing = commandPathCheck(path)
  assert.equal(missing.status, "warn")
  assert.match(missing.detail, /No command/)
  const file = join(first, windows ? "opencomms.cmd" : "opencomms")
  writeFileSync(file, "", { mode: 0o600 })
  if (windows) writeFileSync(join(first, "opencomms.ps1"), "")
  else {
    assert.equal(commandPathCheck(path).status, "warn")
    chmodSync(file, 0o755)
  }
  const single = commandPathCheck(path)
  assert.equal(single.status, "ok")
  assert.match(single.detail, /unverified/)
  const other = join(second, windows ? "opencomms.exe" : "opencomms")
  writeFileSync(other, "", { mode: 0o755 })
  const multiple = commandPathCheck(path)
  assert.equal(multiple.status, "warn")
  assert.match(multiple.detail, /Multiple/)
  assert.doesNotMatch(JSON.stringify([missing, single, multiple]), /private folder/)
})

test("real CLI keeps setup advice, init status and fresh diagnostics read-only and offline", (t) => {
  const root = fixture(t)
  const project = join(root, "Working project")
  const home = join(root, "Home")
  mkdirSync(project)
  mkdirSync(home)
  const entry = fileURLToPath(new URL("../../../src/cli/main.js", import.meta.url))
  // Prevent vendor probes, updater network access and wizard startup even on regressions.
  const guard = [
    'import cp from "node:child_process"',
    'import {syncBuiltinESMExports} from "node:module"',
    'for(const key of ["spawn","spawnSync","exec","execSync","execFile","execFileSync","fork"])cp[key]=()=>process.exit(91)',
    "syncBuiltinESMExports()",
    "globalThis.fetch=()=>process.exit(92)",
  ].join("\n")
  function run(expected: number, ...args: string[]) {
    const result = spawnSync(
      process.execPath,
      ["--import", "data:text/javascript;base64," + Buffer.from(guard).toString("base64"), entry, ...args],
      {
        encoding: "utf8",
        cwd: project,
        windowsHide: true,
        timeout: 10_000,
        env: {
          SystemRoot: process.env.SystemRoot,
          PATH: join(root, "empty"),
          HOME: home,
          USERPROFILE: home,
          APPDATA: home,
          LOCALAPPDATA: home,
          TEMP: root,
          TMP: root,
          TMPDIR: root,
          XDG_CONFIG_HOME: home,
          OPENCOMMS_CONFIG_DIR: home,
          OPENCOMMS_NO_SPAWN: "1",
          OPENCOMMS_NO_WIZARD: "1",
        },
      },
    )
    assert.ifError(result.error)
    assert.equal(result.status, expected, args.join(" ") + "\n" + result.stderr + result.stdout)
    return result.stdout
  }
  assert.match(run(0, "--help"), /init --help/)
  assert.match(run(0, "--version"), /^opencomms \d+\.\d+\.\d+/)
  assert.match(run(0, "install", "codex", "--help"), /opencomms install/)
  assert.match(run(0, "install-wizard", "--help"), /standalone/)
  assert.match(run(0, "update", "--help"), /--check/)
  const repair = JSON.parse(run(2, "repair", "--json"))
  assert.equal(repair.ok, false)
  assert.match(repair.message, /doctor --fix.*doctor again/)
  const initial = JSON.parse(run(0, "init", "--status", "--json"))
  assert.equal(initial.registration, null)
  assert.equal(initial.channel, null)
  const doctor = JSON.parse(run(0, "doctor", "--json"))
  assert.equal(doctor.ok, true)
  assert.deepEqual(doctor.fixed, [])
  assert.ok(
    doctor.checks.some(
      (item: { id: string; status: string }) => item.id === "machine:opencomms" && item.status === "warn",
    ),
  )
  assert.deepEqual(readdirSync(project), [])
  assert.deepEqual(readdirSync(home), [])
})
