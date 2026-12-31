#!/usr/bin/env node
/** Manual PTY exercise. The only child is the repository's compiled OpenComms CLI. */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"

const { stdin, stdout } = process
assert.ok(stdin.isTTY && stdout.isTTY && stdin.setRawMode, "Run in an interactive terminal.")
assert.ok(stdout.columns >= 36 && stdout.rows >= 10, "Enlarge the terminal to at least 36 by 10.")
const root = realpathSync(join(dirname(fileURLToPath(import.meta.url)), ".."))
const cli = join(root, "dist", "cli", "main.js")
const digest = (file) => createHash("sha256").update(readFileSync(file)).digest("hex")
const terminal = join(root, "dist", "tui")
function hashes() {
  const files = readdirSync(terminal)
    .filter((name) => name.endsWith(".js"))
    .sort()
  assert.ok(files.includes("index.js"), "Build the TUI before running the smoke test.")
  const tree = createHash("sha256")
  for (const file of files) tree.update(file + "\0" + digest(join(terminal, file)) + "\n")
  return { cli_sha256: digest(cli), tui_sha256: tree.digest("hex") }
}
const artifact = hashes()
const output = join(root, "test", "output")
assert.equal(realpathSync(dirname(output)), dirname(output))
mkdirSync(output, { recursive: true })
assert.equal(realpathSync(output), output, "The scratch directory must be inside the repository.")
const scratch = mkdtempSync(join(output, "terminal-smoke-"))
process.on("exit", (code) =>
  writeFileSync(join(scratch, "launcher.json"), JSON.stringify({ code }) + "\n", { flag: "wx" }),
)
const directory = (name) => {
  const path = join(scratch, name)
  mkdirSync(path)
  return path
}
const project = directory("project with spaces")
const home = directory("home")
const config = directory("config")
const temp = directory("temp")
const env = {
  PATH: directory("empty-path"),
  OPENCOMMS_CONFIG_DIR: config,
  HOME: home,
  USERPROFILE: home,
  LOCALAPPDATA: home,
  APPDATA: home,
  XDG_CONFIG_HOME: home,
  TMP: temp,
  TEMP: temp,
  TMPDIR: temp,
  NO_COLOR: "1",
  TERM: "xterm-256color",
  ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR } : {}),
}
console.log("Isolated project in " + relative(root, scratch))
console.log("From Chat, press Tab for Overview. Press 3, then n. Type lab and press Ctrl+S. Type yes and press Enter.")
console.log("Pause lab with p, type yes and press Enter. Visit Activity with 8. Quit with q.")
console.log("Use Ctrl+C to abort. The exercise times out after three minutes.")
const viewport = { columns: stdout.columns, rows: stdout.rows }
const child = spawnSync(process.execPath, [cli, "tui", "--project", project, "--no-color"], {
  cwd: project,
  env,
  stdio: "inherit",
  timeout: 180000,
})
const observed = { exit: child.status, signal: child.signal, error: child.error?.code, ...viewport, ...artifact }
writeFileSync(join(scratch, "exit.json"), JSON.stringify(observed) + "\n", { flag: "wx" })
if (child.error) throw child.error
assert.equal(child.status, 0, "OpenComms did not exit normally.")
assert.deepEqual(hashes(), artifact, "CLI or TUI changed during the smoke test.")
const state = JSON.parse(readFileSync(join(project, ".opencomms", "state.json"), "utf8"))
assert.deepEqual(Object.keys(state.channels), ["lab"])
assert.equal(state.channels.lab.lifecycle, "active")
assert.equal(state.channels.lab.paused, true)
assert.deepEqual(state.channels.lab.members, [])
assert.deepEqual(Object.keys(state.messages), [])
assert.equal(realpathSync(state.channels.lab.worktree), project)
assert.equal(realpathSync(JSON.parse(readFileSync(join(config, "preferences.json"), "utf8")).last_project), project)
const report = {
  result: "PASS",
  ...observed,
  project: relative(root, project),
  channel: "lab",
  paused: true,
  members: 0,
  messages: 0,
}
writeFileSync(join(scratch, "result.json"), JSON.stringify(report) + "\n", { flag: "wx" })
console.log(JSON.stringify(report))
