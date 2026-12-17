import assert from "node:assert/strict"
import { spawn, type ChildProcess } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import * as backend from "../../../src/orchestrator/bridge.js"

function checkout() {
  let dir = dirname(fileURLToPath(import.meta.url))
  while (dirname(dir) !== dir) {
    if (
      existsSync(join(dir, "desktop", "src-tauri", "tauri.conf.json")) &&
      existsSync(join(dir, "scripts", "build-desktop-sidecar.mjs"))
    )
      return dir
    dir = dirname(dir)
  }
  throw new Error("Cannot locate native desktop sources.")
}

const root = checkout()
const tauri = join(root, "desktop", "src-tauri")
type Contract = { version: string; commands: string[]; identity: string; protocol: number }
const tools: {
  desktopContract: (bridge: typeof backend) => Contract
  checkGreeting: (line: string, contract: Contract) => void
  createSidecarProbe: (profile: string) => { cwd: string; env: NodeJS.ProcessEnv; args: string[] }
  probeDesktopBridge: (child: ChildProcess, contract: Contract) => Promise<void>
} = await import(pathToFileURL(join(root, "scripts", "build-desktop-sidecar.mjs")).href)
const expected: Contract = {
  version: JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version,
  commands: [...backend.BRIDGE_COMMANDS].sort(),
  identity: backend.BRIDGE_IDENTITY,
  protocol: backend.BRIDGE_PROTOCOL,
}
const hello = {
  hello: expected.identity,
  protocol: expected.protocol,
  version: expected.version,
  api: expected.commands,
}

test("desktop packages and Rust operations must match the public TypeScript release", () => {
  assert.deepEqual(tools.desktopContract(backend), expected)
  for (const name of [
    "messages_list",
    "scheduler_status",
    "workflows_list",
    "workspace_changes",
    "diagnostic_export",
    "message_send",
    "delivery_resolve",
    "scheduler_configure",
    "task_plan",
    "task_recover",
    "agent_recover",
    "task_schedule",
    "workflow_create",
    "member_role",
    "session_limits",
  ]) {
    assert.ok(expected.commands.includes(name), "missing native operation " + name)
  }
})

test("native shell keeps the offline CSP, only two IPC permissions and a disabled updater", () => {
  const config = JSON.parse(readFileSync(join(tauri, "tauri.conf.json"), "utf8"))
  assert.equal(config.build.frontendDist, "../dist-shell")
  assert.ok(!config.build.devUrl)
  assert.equal(config.bundle.createUpdaterArtifacts, false)
  assert.ok(!config.plugins?.updater)
  assert.deepEqual(config.bundle.externalBin, ["binaries/opencomms-coordinator"])
  assert.deepEqual(config.app.security.capabilities, ["default-capabilities"])
  const csp = config.app.security.csp
  for (const field of ["default-src", "object-src", "base-uri", "form-action", "frame-src", "frame-ancestors"])
    assert.equal(csp[field], "'none'")
  assert.equal(csp["script-src"], "'self'")
  assert.equal(csp["connect-src"], "'self' ipc: http://ipc.localhost")
  const grants = JSON.parse(readFileSync(join(tauri, "capabilities", "default.json"), "utf8"))
  assert.deepEqual(grants.windows, ["main"])
  assert.equal(grants.remote, undefined)
  assert.deepEqual(grants.permissions, [
    { identifier: "allow-orchestrator-invoke" },
    { identifier: "allow-pick-project" },
  ])
  const host = readFileSync(join(tauri, "src", "main.rs"), "utf8")
  assert.match(host, /generate_handler!\[orchestrator_invoke, pick_project\]/)
  assert.doesNotMatch(host, /tauri_plugin_shell|\.plugin\(/)
  for (const file of ["Cargo.toml", "Cargo.lock"]) {
    assert.doesNotMatch(readFileSync(join(tauri, file), "utf8"), /tauri-plugin-shell/)
  }
})

test("sidecar preflight refuses unexpected versions, duplicate, missing and extra capabilities, and oversized greetings", () => {
  tools.checkGreeting(JSON.stringify({ ...hello, api: [...expected.commands].reverse() }), expected)
  for (const changed of [
    { hello: "other" },
    { protocol: 2 },
    { version: "0.0.0" },
    { api: expected.commands.slice(1) },
    { api: [...expected.commands, "shell_exec"] },
    { api: [...expected.commands.slice(1), expected.commands[1]] },
  ])
    assert.throws(() => tools.checkGreeting(JSON.stringify({ ...hello, ...changed }), expected))
  assert.throws(() => tools.checkGreeting(" ".repeat(16385), expected), /size limit/)
  assert.throws(
    () => tools.checkGreeting("sensitive fixture", expected),
    (error) => !String(error).includes("sensitive fixture"),
  )
})

test("sidecar staging creates its private runtime before launching the actual OpenComms bridge", async (t) => {
  const profile = mkdtempSync(join(realpathSync(tmpdir()), "oc-stage with spaces-"))
  t.after(() => rmSync(profile, { recursive: true, force: true }))
  const { args, cwd, env } = tools.createSidecarProbe(profile)
  assert.deepEqual(args, ["bridge", "--project", join(profile, "bootstrap"), "--bootstrap"])
  assert.equal(cwd, args[2])
  assert.ok(statSync(cwd).isDirectory())
  assert.equal(env.OPENCOMMS_CONFIG_DIR, join(profile, "settings"))
  assert.equal(env.OPENCOMMS_NO_SPAWN, "1")
  assert.equal(env.OPENCOMMS_NO_WIZARD, "1")
  for (const key of ["OPENCOMMS_VERSION", "OPENCOMMS_MEMBER_ID", "NODE_OPTIONS", "NODE_PATH", "CODEX_THREAD_ID"])
    assert.equal(env[key], undefined)
  assert.throws(() => tools.createSidecarProbe(profile), /EEXIST/)
  const cli = fileURLToPath(new URL("../../../src/cli/main.js", import.meta.url))
  await tools.probeDesktopBridge(
    spawn(process.execPath, [cli, ...args], {
      cwd,
      env,
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
    }),
    expected,
  )
  assert.equal(existsSync(join(cwd, ".opencomms", "state.json")), false)
})

test("packaging probe acknowledges only a verified greeting and requires clean EOF", async () => {
  // Local fixture only. The child accepts one acknowledgement and no operations.
  function run(frame: unknown, exit: number) {
    const source = [
      "console.log(process.argv[1])",
      "let input=''",
      "process.stdin.on('data',chunk=>{input+=chunk})",
      "process.stdin.on('end',()=>{",
      " if(input!=='{\"hello_ok\":true}\\n')process.exit(19)",
      " process.exit(Number(process.argv[2]))",
      "})",
    ].join("\n")
    const child = spawn(
      process.execPath,
      ["--input-type=commonjs", "-e", source, JSON.stringify(frame), String(exit)],
      {
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      },
    )
    return tools.probeDesktopBridge(child, expected)
  }
  await run(hello, 0)
  await assert.rejects(run({ ...hello, api: ["shell_exec"] }, 0), /operation set/)
  await assert.rejects(run(hello, 2), /shutdown/)
})
