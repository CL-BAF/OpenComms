#!/usr/bin/env node
// Check the exact release executable and wire contract before replacing a
// generated Tauri sidecar. No workspace selection or vendor calls are needed.
import { execFileSync, spawn } from "node:child_process"
import {
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const desktop = join(root, "desktop")
const tauri = join(desktop, "src-tauri")
const read = (path) => readFileSync(path, "utf8")
const json = (path) => JSON.parse(read(path))

function plain(path, directory = false) {
  const info = lstatSync(path)
  if (info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile()) || realpathSync(path) !== path)
    throw new Error("Expected an unlinked build path for " + basename(path) + ".")
}

export function desktopContract(backend) {
  const version = json(join(root, "package.json")).version
  const config = json(join(tauri, "tauri.conf.json"))
  const npm = json(join(desktop, "package-lock.json"))
  const crate = read(join(tauri, "Cargo.toml")).match(/^version = "([^"]+)"$/m)?.[1]
  const cargo = read(join(tauri, "Cargo.lock")).match(/name = "opencomms-desktop"\s+version = "([^"]+)"/)?.[1]
  if (
    !/^\d+\.\d+\.\d+$/.test(version) ||
    [
      json(join(desktop, "package.json")).version,
      npm.version,
      npm.packages[""].version,
      config.version,
      crate,
      cargo,
    ].some((v) => v !== version)
  )
    throw new Error("Align desktop package versions and lockfiles with the public release before packaging.")
  if (
    config.bundle.createUpdaterArtifacts !== false ||
    config.bundle.externalBin?.length !== 1 ||
    config.bundle.externalBin[0] !== "binaries/opencomms-coordinator"
  )
    throw new Error("Review desktop sidecar and updater configuration before packaging.")
  const rust = read(join(tauri, "src", "main.rs")).match(/const ALLOWED_COMMANDS[^=]*= &\[([\s\S]+?)\];/)?.[1]
  const names = (source) => Array.from((source ?? "").matchAll(/"([a-z_]+)"/g), (entry) => entry[1]).sort()
  const commands = names(rust)
  if (
    !commands.length ||
    new Set(commands).size !== commands.length ||
    commands.join(",") !== [...backend.BRIDGE_COMMANDS].sort().join(",")
  )
    throw new Error("Rust and TypeScript named desktop operations differ. Reconcile before building.")
  return { version, commands, identity: backend.BRIDGE_IDENTITY, protocol: backend.BRIDGE_PROTOCOL }
}

export function checkGreeting(line, contract) {
  if (Buffer.byteLength(line) > 16_384) throw new Error("Coordinator greeting exceeds the size limit.")
  let greeting
  try {
    greeting = JSON.parse(line)
  } catch {
    throw new Error("Invalid coordinator greeting.")
  }
  if (
    greeting?.hello !== contract.identity ||
    greeting.protocol !== contract.protocol ||
    greeting.version !== contract.version ||
    !Array.isArray(greeting.api) ||
    greeting.api.length !== contract.commands.length ||
    !greeting.api.every((name) => typeof name === "string") ||
    JSON.stringify([...greeting.api].sort()) !== JSON.stringify([...contract.commands].sort())
  )
    throw new Error("Coordinator identity, protocol, version or operation set differs from the desktop shell.")
}

export async function probeDesktopBridge(child, contract) {
  await new Promise((resolve, reject) => {
    let pending = Buffer.alloc(0),
      accepted = false,
      failure
    const abort = (message) => {
      failure ??= new Error(message)
      if (child.pid && !child.killed) child.kill("SIGKILL")
    }
    const timer = setTimeout(() => abort("Coordinator handshake or EOF shutdown timed out."), 15_000)
    child.on("error", () => abort("Could not start the release coordinator."))
    child.stdin.on("error", () => abort("Failed to acknowledge the coordinator."))
    child.stdout.on("error", () => abort("Could not read the coordinator greeting."))
    child.stdout.on("data", (chunk) => {
      if (accepted || failure || pending.length + chunk.length > 16_384) {
        abort("Unexpected coordinator output.")
        return
      }
      pending = Buffer.concat([pending, chunk])
      const end = pending.indexOf(10)
      if (end < 0) return
      if (end !== pending.length - 1) {
        abort("Unexpected coordinator output after greeting.")
        return
      }
      try {
        checkGreeting(pending.toString("utf8"), contract)
      } catch (error) {
        abort(error.message)
        return
      }
      accepted = true
      child.stdin.end('{"hello_ok":true}\n')
    })
    child.once("close", (code) => {
      clearTimeout(timer)
      if (failure) reject(failure)
      else if (code !== 0 || !accepted)
        reject(new Error("Coordinator did not complete its handshake and EOF shutdown."))
      else resolve()
    })
  })
}

/** Match the Rust launcher. The CLI accepts only an existing runtime directory. */
export function createSidecarProbe(profile) {
  plain(profile, true)
  const cwd = join(profile, "bootstrap")
  mkdirSync(cwd, { mode: 0o700 })
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      /^(SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS)$/i.test(key),
    ),
  )
  Object.assign(env, {
    HOME: profile,
    USERPROFILE: profile,
    APPDATA: profile,
    LOCALAPPDATA: profile,
    XDG_CONFIG_HOME: profile,
    XDG_STATE_HOME: profile,
    OPENCOMMS_CONFIG_DIR: join(profile, "settings"),
    OPENCOMMS_NO_SPAWN: "1",
    OPENCOMMS_NO_WIZARD: "1",
    TMP: profile,
    TEMP: profile,
    TMPDIR: profile,
  })
  return { cwd, env, args: ["bridge", "--project", cwd, "--bootstrap"] }
}

async function prepare() {
  const windows = process.platform === "win32"
  const target = windows ? "x86_64-pc-windows-msvc" : "x86_64-unknown-linux-gnu"
  const args = process.argv.slice(2)
  if (args.length && (args.length !== 2 || args[0] !== "--target"))
    throw new Error("Usage: build-desktop-sidecar.mjs [--target <triple>]")
  if (
    !["linux", "win32"].includes(process.platform) ||
    process.arch !== "x64" ||
    (args[1] ?? process.env.TAURI_ENV_TARGET_TRIPLE ?? target) !== target
  )
    throw new Error("Build the desktop coordinator on its matching Linux x64 or Windows x64 host.")
  const bridge = join(root, "dist", "orchestrator", "bridge.js")
  const updater = join(root, "dist", "cli", "update.js")
  if (!existsSync(bridge) || !existsSync(updater))
    throw new Error("Run npm run build to compile the current bridge protocol and checksum helpers before packaging.")
  const contract = desktopContract(await import(pathToFileURL(bridge).href))
  const { digest, releaseDigest } = await import(pathToFileURL(updater).href)
  const binaries = join(tauri, "binaries")
  const name = windows ? "opencomms.exe" : "opencomms"
  const source = join(root, "dist-release", name)
  // The Windows coordinator is private to the GUI. Its own build receipt
  // remains valid after the public manifest is written or checked separately.
  const manifest = windows ? source + ".sha256" : join(root, "dist-release", "SHA256SUMS")
  const destination = join(binaries, "opencomms-coordinator-" + target + (windows ? ".exe" : ""))
  if (!existsSync(source) || !existsSync(manifest))
    throw new Error(
      "Run npm run build:coordinator on Windows or npm run build:release on Linux before preparing the desktop coordinator.",
    )
  plain(source)
  plain(manifest)
  plain(binaries, true)
  if (lstatSync(destination, { throwIfNoEntry: false })) plain(destination)
  const expected = releaseDigest(read(manifest), name)
  if ((await digest(source)) !== expected)
    throw new Error("Release executable checksum mismatch. Rebuild before packaging.")
  const stage = mkdtempSync(join(binaries, "opencomms-coordinator-stage-"))
  const staged = join(stage, name)
  const temp = realpathSync(tmpdir())
  let profile
  try {
    profile = mkdtempSync(join(temp, "opencomms-sidecar-check-"))
    copyFileSync(source, staged, constants.COPYFILE_EXCL)
    if ((await digest(staged)) !== expected) throw new Error("Staged coordinator does not match the release.")
    const probe = createSidecarProbe(profile)
    const version = execFileSync(staged, ["version"], {
      cwd: probe.cwd,
      env: probe.env,
      windowsHide: true,
      timeout: 15_000,
      maxBuffer: 4096,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
    if (version.match(/^opencomms (\S+)/)?.[1] !== contract.version)
      throw new Error("Coordinator executable version mismatch.")
    const child = spawn(staged, probe.args, {
      cwd: probe.cwd,
      env: probe.env,
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    })
    await probeDesktopBridge(child, contract)
    if ((await digest(staged)) !== expected) throw new Error("Staged coordinator changed during verification.")
    renameSync(staged, destination)
    console.log(
      "Verified desktop coordinator",
      target,
      contract.version,
      expected,
      contract.commands.length,
      "operations",
    )
  } finally {
    for (const [path, parent, prefix] of [
      [stage, binaries, "opencomms-coordinator-stage-"],
      [profile, temp, "opencomms-sidecar-check-"],
    ]) {
      if (!path) continue
      if (realpathSync(path) !== path || dirname(path) !== parent || !basename(path).startsWith(prefix))
        throw new Error("Unexpected sidecar staging path. Inspect manually.")
      rmSync(path, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 })
    }
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await prepare()
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
