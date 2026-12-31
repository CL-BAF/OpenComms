/** Exercise the copied SEA binary and its installed adapters away from the repository. */
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  chmodSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { createServer } from "node:net"
import { join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { verifyArchive } from "./check-desktop-archive.mjs"
import { smokeNetwork } from "./smoke-network.mjs"
import { smokeLinked } from "./smoke-linked.mjs"
import { smokeConsoleHeaders } from "./console-access.mjs"
import { createHash } from "node:crypto"

const packageRoot = resolve(fileURLToPath(new URL("..", import.meta.url)))
const packageVersion = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")).version
const binaryName = process.platform === "win32" ? "opencomms.exe" : "opencomms"
const source = resolve(process.argv[2] ?? join(packageRoot, "dist-release", binaryName))
const npmMode = process.argv.includes("--npm")
const windowsRecovery = process.argv.includes("--windows-linked-recovery")
if (windowsRecovery) assert.ok(npmMode && process.platform === "win32", "Expected a Windows npm package.")
assert.ok(existsSync(source), "Build the standalone executable first.")
const root = mkdtempSync(join(tmpdir(), "opencomms-standalone-"))
const install = join(root, "Install")
mkdirSync(install)
const binary = join(install, binaryName),
  project = join(root, "Project")
mkdirSync(project)
if (!npmMode) {
  copyFileSync(source, binary)
  if (process.platform !== "win32") chmodSync(binary, 0o755)
  assert.equal(
    createHash("sha256").update(readFileSync(binary)).digest("hex"),
    createHash("sha256").update(readFileSync(source)).digest("hex"),
    "Copied smoke executable differs from the release artifact.",
  )
}
const env = { ...process.env, OPENCOMMS_CONFIG_DIR: join(root, "Config"), OPENCOMMS_PROJECT_DIR: project }
delete env.OPENCOMMS_VERSION
const actions = []
let gui
let prefix = []
const executable = npmMode ? process.execPath : binary
function execute(args) {
  const result = spawnSync(executable, [...prefix, ...args], { cwd: project, env, encoding: "utf8", timeout: 30000 })
  assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}\n${result.stdout}`)
  actions.push({ action: args.slice(0, 2).join(" "), exit_code: result.status })
  return result.stdout
}
function nodeAdapter(file, input) {
  const result = spawnSync(process.execPath, [file], { cwd: project, env, input, encoding: "utf8", timeout: 20000 })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}
try {
  if (npmMode) {
    const npmCli = process.env.OPENCOMMS_NPM_CLI
    assert.ok(
      npmCli && existsSync(npmCli),
      "Set OPENCOMMS_NPM_CLI to npm/bin/npm-cli.js for the offline package smoke.",
    )
    const installPackage = (destination, omit = false) =>
      spawnSync(
        process.execPath,
        [
          npmCli,
          "install",
          source,
          "--prefix",
          destination,
          ...(omit ? ["--omit=optional"] : []),
          "--ignore-scripts",
          ...(process.argv.includes("--online")
            ? ["--prefer-offline", "--fetch-retries=0", "--fetch-timeout=15000"]
            : ["--offline"]),
          "--no-audit",
          "--fund=false",
          "--cache",
          resolve(".npm-cache"),
        ],
        { encoding: "utf8", timeout: 60000 },
      )
    const defaults = join(root, "Default install")
    mkdirSync(defaults)
    const installed = installPackage(defaults)
    assert.equal(installed.status, 0, installed.stdout + installed.stderr)
    const minimal = installPackage(install, true)
    assert.equal(minimal.status, 0, minimal.stdout + minimal.stderr)
    const { verifyPublicInstall } = await import("./test-npm-package.mjs")
    for (const dir of [defaults, install]) {
      verifyPublicInstall(dir, packageVersion)
      const sdk = join(dir, "node_modules", "@anthropic-ai", "sdk")
      assert.equal(existsSync(sdk), dir === defaults, "Unexpected provider installation")
      const check = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "--eval",
          `
        import assert from "node:assert/strict"
        import {buildAdapter} from "./node_modules/opencomms/dist/runtime/provider-check.js"
        const settings={base_url:"https://example.invalid",credential:{source:"none"}}
        const create=kind=>buildAdapter({...settings,kind},null)
        assert.equal((await create("openai-compatible")).kind,"openai-compatible")
        if(${dir === defaults})assert.equal((await create("anthropic")).kind,"anthropic")
        else await assert.rejects(create("anthropic"),{code:"not_configured",message:/optional Anthropic adapter/})
      `,
        ],
        {
          cwd: dir,
          encoding: "utf8",
          timeout: 15000,
          windowsHide: true,
          env: { SystemRoot: process.env.SystemRoot, HOME: dir, USERPROFILE: dir },
        },
      )
      assert.equal(check.status, 0, check.error?.message ?? check.stderr)
    }
    actions.push({
      action:
        "Verified default and provider-free installations. Running the remaining checks with optional packages omitted",
      verified: true,
    })
    actions.push({ action: "Run installed npm command and import opencomms by name", verified: true })
    // Copy the test into the consumer. Its public imports and MCP command
    // must resolve to the installed package, even when the checkout differs.
    const cluster = join(install, "test-network-cluster.mjs")
    copyFileSync(join(packageRoot, "scripts", "test-network-cluster.mjs"), cluster)
    const checked = spawnSync(process.execPath, [cluster], {
      cwd: install,
      windowsHide: true,
      timeout: 120000,
      encoding: "utf8",
      env: { ...env, TMPDIR: root, TEMP: root, TMP: root, HOME: root, USERPROFILE: root },
    })
    assert.equal(checked.status, 0, checked.error?.message ?? checked.stdout + checked.stderr)
    actions.push({ action: "Three-node SDK and MCP isolation, approval, restart and revocation", verified: true })
    // Keep direct control of the Node process for the long-running GUI
    // smoke. Terminating a Windows command wrapper can leave its child alive.
    prefix = [join(install, "node_modules", "opencomms", "dist", "cli", "main.js")]
    if (windowsRecovery) {
      const recovery = spawnSync(
        process.execPath,
        [
          join(packageRoot, "scripts", "test-windows-linked-recovery.mjs"),
          "--npm",
          join(install, "node_modules", "opencomms"),
        ],
        {
          cwd: install,
          encoding: "utf8",
          windowsHide: true,
          env: { ...env, TMPDIR: root, TEMP: root, TMP: root },
          timeout: 360000,
        },
      )
      assert.equal(recovery.status, 0, recovery.error?.message ?? recovery.stdout + recovery.stderr)
      actions.push({ action: "Installed Windows npm push recovery for Codex and Claude Code fixtures", verified: true })
    }
  }
  assert.equal(execute(["version"]).match(/^opencomms ([^\s]+)/)?.[1], packageVersion)
  await smokeNetwork(executable, prefix, root)
  actions.push({
    action: "Verified CLI and MCP delivery, channel discovery and two-node recovery after an outage",
    verified: true,
  })
  const license = readFileSync(join(packageRoot, "LICENSE"), "utf8").replaceAll("\r\n", "\n").trimEnd()
  writeFileSync(join(project, "LICENSE"), "Unrelated project notice", { flag: "wx" })
  assert.equal(execute(["license"]).replaceAll("\r\n", "\n").trimEnd(), license)
  assert.equal(readFileSync(join(project, "LICENSE"), "utf8"), "Unrelated project notice")
  smokeLinked(executable, prefix, root)
  actions.push({ action: "Linked CLI round trip in two synthetic host environments", verified: true })
  for (const host of ["opencode", "claude-code", "codex", "gemini-cli", "claude-desktop"])
    execute(["install", host, "--project", project])
  // Import exactly the installed file with no host process and no repository
  // module resolution. A successful copy alone could still have missing imports.
  const plugin = join(project, ".opencode", "plugins", "plugin.js")
  const copied = await import(pathToFileURL(plugin).href)
  assert.equal(typeof copied.default, "function")
  assert.equal(copied.default, copied.OpenCommsPlugin)
  if (npmMode) {
    const npmPlugin = await import(pathToFileURL(join(install, "node_modules", "opencomms", "dist", "plugin.js")).href)
    assert.equal(typeof npmPlugin.OpenCommsPlugin, "function")
    assert.equal(npmPlugin.default, npmPlugin.OpenCommsPlugin)
  }
  actions.push({ action: "import installed OpenCode plugin", exported: true })
  const mcp = join(project, ".opencomms", "opencomms-mcp.mjs")
  assert.ok(existsSync(mcp), "Installed standalone MCP artifact must exist.")
  const initializeRequest =
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "standalone-smoke", version: "1" },
      },
    }) + "\n"
  const initialized = nodeAdapter(mcp, initializeRequest)
  assert.match(initialized, /"id":1/)
  assert.match(initialized, /serverInfo/)
  for (const [file, event] of [
    ["claude-code-hooks.mjs", "SessionStart"],
    ["gemini-cli-hooks.mjs", "SessionStart"],
  ]) {
    const hook = join(project, ".opencomms", file)
    assert.ok(existsSync(hook), `Missing ${file}`)
    const output = nodeAdapter(
      hook,
      JSON.stringify({ hook_event_name: event, session_id: "smoke-existing", cwd: project }),
    )
    assert.doesNotThrow(() => JSON.parse(output))
  }
  assert.ok(existsSync(join(project, "opencomms-claude-desktop", "manifest.json")))
  const desktopMcp = join(project, "opencomms-claude-desktop", "server", "main.mjs")
  for (const file of [
    plugin,
    mcp,
    desktopMcp,
    join(project, ".opencomms", "claude-code-hooks.mjs"),
    join(project, ".opencomms", "gemini-cli-hooks.mjs"),
  ]) {
    assert.ok(
      readFileSync(file, "utf8").replaceAll("\r\n", "\n").includes(license),
      "Missing project notice in " + file,
    )
  }
  actions.push({ action: "MIT notice in CLI and all copied JavaScript entry points", verified: true })
  const archive = JSON.parse(execute(["pack", "claude-desktop", "--project", project, "--json"]))
  assert.equal(archive.ok, true)
  assert.equal(archive.file, "opencomms-desktop-" + packageVersion + ".mcpb")
  const bytes = readFileSync(join(project, archive.file))
  assert.equal(archive.signed, false)
  assert.equal(archive.sha256, createHash("sha256").update(bytes).digest("hex"))
  assert.equal(archive.bytes, bytes.length)
  verifyArchive(bytes, join(project, "opencomms-claude-desktop"))
  actions.push({ action: "Unsigned Desktop archive contains only the two reviewed project resources", verified: true })
  assert.ok(existsSync(desktopMcp), "Desktop bundle must contain the MCP entry point.")
  assert.match(nodeAdapter(desktopMcp, initializeRequest), /serverInfo/)
  const probe = createServer()
  await new Promise((done) => probe.listen(0, "127.0.0.1", done))
  const port = probe.address().port
  await new Promise((done) => probe.close(done))
  gui = spawn(executable, [...prefix, "gui", "--server", "--port", String(port), "--project", project], {
    cwd: project,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  })
  let output = "",
    errors = ""
  gui.stdout.on("data", (chunk) => {
    output += chunk
  })
  gui.stderr.on("data", (chunk) => {
    errors += chunk
  })
  const deadline = Date.now() + 15000
  let address
  while (Date.now() < deadline && !address) {
    address = (output + errors).match(/http:\/\/127\.0\.0\.1:(\d+)/)?.[0]
    if (!address) await new Promise((done) => setTimeout(done, 100))
  }
  assert.ok(address, "Copied executable GUI must report its bound address: " + output + errors)
  assert.equal(address, "http://127.0.0.1:" + port)
  const headers = await smokeConsoleHeaders(env.OPENCOMMS_CONFIG_DIR, port)
  const capabilities = await (await fetch(address + "/api/capabilities", { headers, redirect: "error" })).json()
  assert.equal(capabilities.ok, true)
  assert.equal(capabilities.data?.version, packageVersion)
  const created = await (
    await fetch(address + "/api/sessions", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json", Origin: address },
      body: JSON.stringify({ name: "standalone-smoke" }),
    })
  ).json()
  assert.equal(created.ok, true, created.message)
  const state = JSON.parse(readFileSync(join(project, ".opencomms", "state.json"), "utf8"))
  assert.ok(state.channels["standalone-smoke"])
  const report = {
    version: packageVersion,
    mode: `${npmMode ? "installed npm tarball" : "copied SEA binary"}; real local backend and adapter child processes; no live vendor or installer claim`,
    actions,
    gui: "passed",
  }
  mkdirSync(".verification", { recursive: true })
  writeFileSync(
    `.verification/${npmMode ? "npm" : "standalone"}-artifacts.json`,
    JSON.stringify(report, null, 2) + "\n",
  )
  console.log(JSON.stringify(report))
} finally {
  if (gui && gui.exitCode === null) {
    gui.kill()
    await Promise.race([new Promise((done) => gui.once("exit", done)), new Promise((done) => setTimeout(done, 3000))])
  }
  rmSync(root, { recursive: true, force: true })
}
