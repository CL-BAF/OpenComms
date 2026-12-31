/** Exercise the real CLI in isolated Node processes. No installed provider or account is needed. */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test, type TestContext } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

const main = fileURLToPath(new URL("../../../src/cli/main.js", import.meta.url))

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "opencomms startup "))
  const project = join(root, "fixture project")
  mkdirSync(project)
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const env = {
    SystemRoot: process.env.SystemRoot,
    windir: process.env.windir,
    PATH: root,
    HOME: root,
    USERPROFILE: root,
    TEMP: root,
    TMP: root,
    LOCALAPPDATA: root,
    APPDATA: root,
    XDG_CONFIG_HOME: root,
    OPENCOMMS_CONFIG_DIR: join(root, "config"),
    OPENCOMMS_NO_SPAWN: "1",
    OPENCOMMS_NO_WIZARD: "1",
  }
  const run = (args: string[], code = 0, input = "") => {
    const result = spawnSync(process.execPath, args, {
      cwd: project,
      env,
      encoding: "utf8",
      input,
      timeout: 20_000,
      windowsHide: true,
    })
    assert.equal(result.status, code, result.error?.message ?? (result.stderr || result.stdout).slice(0, 1000))
    return result
  }
  const register = join(root, "register.mjs")
  writeFileSync(register, 'import { register } from "node:module"\nregister("./guard.mjs", import.meta.url)\n')
  writeFileSync(
    join(root, "guard.mjs"),
    `
    const deferred = [
      "/cli/onboarding.js", "/cli/diagnostic-command.js", "/cli/doctor.js", "/cli/tasks.js",
      "/cli/agent.js", "/cli/update.js", "/gui/server.js", "/tui/index.js", "/integrations/verification.js",
      "/orchestrator/api.js", "/orchestrator/bridge.js", "/orchestrator/runtimes/"
    ]
    export function load(url, context, nextLoad) {
      if (deferred.some(name => url.includes(name))) throw new Error("private-fixture-loader-error")
      return nextLoad(url, context)
    }
  `,
  )
  return { root, project, run, guard: ["--import", pathToFileURL(register).href] }
}

test("GUI help explains browser and desktop setup without starting a console or selecting a project", (t) => {
  const { root, project, run, guard } = fixture(t)
  const initial = readdirSync(root).sort()
  for (const flag of ["--help", "-h"]) {
    const { stdout, stderr } = run([...guard, main, "gui", flag])
    assert.equal(stderr, "")
    assert.match(stdout, /opencomms gui --network/)
    assert.match(stdout, /opencomms gui --providers/)
    assert.match(stdout, /opencomms gui --server/)
    assert.match(stdout, /without a project/)
    assert.match(stdout, /Ctrl\+C/)
    assert.match(stdout, /Windows GUI installer/)
    assert.match(stdout, /opencomms tui/)
    assert.doesNotMatch(stdout, /Starting OpenComms|Private access key file|https?:\/\//)
  }
  for (const flags of [
    ["--help", "--typo"],
    ["--server", "-h"],
    ["--providers", "--help"],
  ]) {
    run([...guard, main, "gui", ...flags], 2)
  }
  assert.deepEqual(readdirSync(root).sort(), initial)
  assert.deepEqual(readdirSync(project), [])
})

test("status, help and the synchronous JS interface work without loading the optional command handlers", (t) => {
  const { run, guard, project } = fixture(t)
  assert.match(run([...guard, main, "--project", project, "status"]).stdout, /Channels: 0, messages: 0/)
  assert.match(run([...guard, main, "help"]).stdout, /opencomms tui/)
  for (const flag of ["--help", "-h"]) {
    const help = run([...guard, main, "tui", flag])
    assert.match(help.stdout, /interactive terminal/)
    assert.match(help.stdout, /opencomms tui --network/)
    assert.match(help.stdout, /opencomms tui --providers/)
    assert.match(help.stdout, /Ctrl\+C/)
  }
  run([...guard, main, "tui", "--help", "--typo"], 2)
  const imported = run([
    ...guard,
    "--input-type=module",
    "-e",
    `
    const mod = await import(${JSON.stringify(pathToFileURL(main).href)})
    const status = mod.runCli(["status"])
    const version = mod.runCli(["version"])
    if (status instanceof Promise || version instanceof Promise) throw new Error("Unexpected asynchronous result")
    console.log(JSON.stringify({status, version, doctor: typeof mod.doctorCommand}))
  `,
  ])
  const result = JSON.parse(imported.stdout)
  assert.equal(result.status.code, 0)
  assert.match(result.version.output, /^opencomms /)
  assert.equal(result.doctor, "function")
})

test("an unavailable command handler preserves structured failure without echoing the loader error", (t) => {
  const { run, guard } = fixture(t)
  const invalid = run([...guard, main, "tui", "--refresh-ms", "0"], 2)
  assert.match(invalid.stdout, /500\.\.60000/)
  const failed = run([...guard, main, "init", "--status", "--json"], 1)
  assert.equal(JSON.parse(failed.stdout).ok, false)
  assert.doesNotMatch(failed.stdout + failed.stderr, /private-fixture-loader-error/)
})

test("ESM dispatch loads the requested command and keeps the public doctor helper callable", (t) => {
  const { run } = fixture(t)
  const doctor = run([
    "--input-type=module",
    "-e",
    `
    const { doctorCommand } = await import(${JSON.stringify(pathToFileURL(main).href)})
    const result = await doctorCommand(process.cwd(), false, true)
    console.log(result.output)
  `,
  ])
  assert.ok(Array.isArray(JSON.parse(doctor.stdout).connectors))
  assert.equal(JSON.parse(run([main, "agent", "create", "--json"], 2).stdout).ok, false)
  assert.equal(JSON.parse(run([main, "task", "assign", "--json"], 2).stdout).ok, false)
  assert.match(run([main, "session", "create", "local-check"]).stdout, /local-check/)
  assert.match(run([main, "session", "list"]).stdout, /local-check/)
  assert.match(run([main, "tui", "--no-color"], 2).stderr, /interactive terminal/)
})

test("SEA CommonJS bundle can run deferred handlers away from the package tree", (t) => {
  const { root, run } = fixture(t)
  const bundle = join(root, "cli", "main.js")
  mkdirSync(join(root, "cli"))
  writeFileSync(join(root, "package.json"), '{"type":"commonjs"}')
  run([resolve("scripts/bundle.mjs"), "--entry", main, "--format", "cjs", "--outfile", bundle])
  assert.doesNotMatch(readFileSync(bundle, "utf8"), /\b(?:import|require)\(\s*["']\./)
  assert.match(run([bundle, "version"]).stdout, /^opencomms /)
  assert.ok(Array.isArray(JSON.parse(run([bundle, "init", "--status", "--json"]).stdout).connectors))
  assert.match(run([bundle, "tui", "--no-color"], 2).stderr, /interactive terminal/)
  const handshake = '{"hello_ok":true}\n{"id":"read","cmd":"sessions_list","args":{}}\n'
  const reply = run([bundle, "bridge"], 0, handshake).stdout.trim().split("\n")
  assert.match(reply[0]!, /opencomms-coordinator/)
  assert.equal(JSON.parse(reply[1]!).id, "read")
  assert.equal(JSON.parse(reply[1]!).ok, true)
})
