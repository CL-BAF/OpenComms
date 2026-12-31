#!/usr/bin/env node
import assert from "node:assert/strict"
import { spawn, execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { homedir } from "node:os"
import { basename, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { verifyGuiInstallation } from "./build-gui-installer.mjs"
import { releaseChecks } from "./test-native-selectors.mjs"

if (process.platform !== "win32") throw new Error("The native release smoke test requires Windows and WebView2.")
if (process.env.OPENCOMMS_DISPOSABLE_WINDOWS_PROFILE !== "1")
  throw new Error(
    "NSIS can change the current user's registry and shortcuts. Set OPENCOMMS_DISPOSABLE_WINDOWS_PROFILE=1 only on a disposable Windows account.",
  )

const repo = resolve(fileURLToPath(new URL("..", import.meta.url)))
const flags = new Map()
for (let i = 2; i < process.argv.length; i += 2) {
  const name = process.argv[i]
  const value = process.argv[i + 1]
  assert.ok(
    ["--installer", "--driver", "--native-driver", "--powershell"].includes(name) &&
      !flags.has(name) &&
      value?.trim() &&
      !value.startsWith("--"),
    "Pass each supported executable flag once with a file path.",
  )
  flags.set(name, resolve(value))
}
function executable(path) {
  assert.ok(
    /\.exe$/i.test(path) && lstatSync(path).isFile() && relative(realpathSync(path), path) === "",
    "Expected an unlinked executable.",
  )
  return path
}
assert.ok(flags.has("--installer"), "Pass the built NSIS package with --installer <path>.")
const installer = executable(flags.get("--installer"))
const driver = executable(flags.get("--driver") || join(homedir(), ".cargo", "bin", "tauri-driver.exe"))
const nativeDriver = flags.has("--native-driver") && executable(flags.get("--native-driver"))
const system = join(process.env.SystemRoot, "System32")
const powershellPath = executable(
  flags.get("--powershell") || join(system, "WindowsPowerShell", "v1.0", "powershell.exe"),
)
const taskkill = executable(join(system, "taskkill.exe"))
const releaseCoordinator = executable(join(repo, "dist-release", "opencomms.exe"))
const releaseGui = executable(
  join(repo, "desktop", "src-tauri", "target", "x86_64-pc-windows-msvc", "release", "opencomms-desktop.exe"),
)
const version = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")).version
const evidence = join(repo, ".verification")
mkdirSync(evidence, { recursive: true })
assert.equal(relative(realpathSync(evidence), evidence), "", "Expected a local verification directory.")
const root = mkdtempSync(join(evidence, "native-release-"))
const installDir = join(root, "Install with spaces")
const project = join(root, "Project")
const profile = join(root, "Profile")
const config = join(root, "Config")
for (const path of [installDir, project, profile, config, join(profile, "AppData", "Local")]) {
  mkdirSync(path, { recursive: true })
}

// Provider credentials and host launch configuration are deliberately absent.
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) =>
    /^(PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|PROGRAMFILES|PROGRAMFILES\(X86\)|PROGRAMW6432|PROGRAMDATA|TEMP|TMP|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE)$/i.test(
      name,
    ),
  ),
)
Object.assign(env, {
  USERPROFILE: profile,
  LOCALAPPDATA: join(profile, "AppData", "Local"),
  APPDATA: join(profile, "AppData", "Roaming"),
  HOME: profile,
  OPENCOMMS_NO_SPAWN: "1",
  OPENCOMMS_NO_WIZARD: "1",
  OPENCOMMS_CONFIG_DIR: config,
})
mkdirSync(env.APPDATA, { recursive: true })
const checks = []
let session = null
let driverProcess = null
const uninstaller = join(installDir, "uninstall.exe")
let uninstallerHash = null
let installed = false
let failure = null
let driverLog = ""
let appPath = ""
let nativeIdentity = null
const pause = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
const check = (name) => {
  checks.push(name)
  console.log(`[native-release] PASS ${name}`)
}
const hash = (path) => createHash("sha256").update(readFileSync(path)).digest("hex")
function nsisGuiBytes(built) {
  // Locked Tauri CLI 2.11.4 patches the first marker for NSIS, then restores the build file.
  // https://github.com/tauri-apps/tauri/blob/tauri-cli-v2.11.4/crates/tauri-bundler/src/bundle.rs
  const sourceMarker = Buffer.from("__TAURI_BUNDLE_TYPE_VAR_UNK", "ascii")
  const packagedMarker = Buffer.from("__TAURI_BUNDLE_TYPE_VAR_NSS", "ascii")
  const offset = built.indexOf(sourceMarker)
  assert.ok(offset >= 0, "Built GUI lacks the Tauri bundle marker; review the locked bundler contract.")
  assert.equal(packagedMarker.length, sourceMarker.length)
  const expected = Buffer.from(built)
  packagedMarker.copy(expected, offset)
  return { expected, offset }
}
const powershell = (code, extra = {}) =>
  execFileSync(powershellPath, ["-NoProfile", "-NonInteractive", "-Command", code], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, ...extra },
    stdio: ["ignore", "pipe", "inherit"],
    timeout: 15_000,
  }).trim()

async function waitFor(fn, description, timeout = 30_000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const value = await fn()
    if (value) return value
    await pause(250)
  }
  throw new Error(`Timed out: ${description}`)
}

async function run(path, args, timeout = 120_000, windowsVerbatimArguments = false) {
  const child = spawn(path, args, { env, windowsHide: true, windowsVerbatimArguments, stdio: "inherit" })
  await new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`${basename(path)} exceeded ${timeout}ms.`))
    }, timeout)
    child.once("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once("exit", (code) => {
      clearTimeout(timer)
      if (code === 0) resolvePromise()
      else reject(new Error(`${basename(path)} exited with ${code}.`))
    })
  })
}

async function availablePort() {
  const server = createServer()
  await new Promise((resolvePromise, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolvePromise)
  })
  const port = server.address().port
  await new Promise((resolvePromise) => server.close(resolvePromise))
  return port
}

let address
async function webdriver(method, path, body) {
  const response = await fetch(address + path, {
    method,
    redirect: "error",
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  })
  const result = await response.json()
  assert.ok(
    response.ok && typeof result.value?.error !== "string",
    `WebDriver ${method} ${path}: ${result.value?.message || response.status}`,
  )
  return result.value
}
const execute = (script, args = []) => webdriver("POST", `/session/${session}/execute/sync`, { script, args })
const visible = (selector) =>
  execute(
    "const e=document.querySelector(arguments[0]); return !!e && !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length);",
    [selector],
  )
async function element(selector) {
  await waitFor(() => visible(selector), `visible ${selector}`)
  const result = await webdriver("POST", `/session/${session}/element`, { using: "css selector", value: selector })
  return result["element-6066-11e4-a52e-4f735466cecf"]
}
async function click(selector) {
  await webdriver("POST", `/session/${session}/element/${await element(selector)}/click`, {})
}
async function fill(selector, text) {
  const id = await element(selector)
  await webdriver("POST", `/session/${session}/element/${id}/clear`, {})
  await webdriver("POST", `/session/${session}/element/${id}/value`, { text })
}
const ui = releaseChecks({
  click,
  fill,
  // Serialize only the fixed test predicates. The project and version travel
  // as WebDriver arguments and never form part of the script.
  wait: (predicate, value, description) =>
    waitFor(() => execute("return (" + predicate.toString() + ")(arguments[0]);", [value]), description),
})
async function invoke(cmd, args = {}) {
  return webdriver("POST", `/session/${session}/execute/async`, {
    script:
      "const done=arguments[arguments.length-1]; window.__TAURI__.core.invoke('orchestrator_invoke',{cmd:arguments[0],args:arguments[1]}).then(result=>done({resolved:true,result}),error=>done({resolved:false,error}));",
    args: [cmd, args],
  })
}
// Toolhelp avoids the WMI service; limited-information handles verify executable paths.
const processSnapshotScript = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::Error.WriteLine('[native-release] process inspector: compiling Win32 bindings')
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
public static class OpenCommsProcessSnapshot {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct Entry {
    public uint size, usage, pid;
    public UIntPtr heap;
    public uint module, threads, parent;
    public int priority;
    public uint flags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string name;
  }
  public sealed class Row { public uint pid, parent; public string name; }
  [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool Process32FirstW(IntPtr snapshot, ref Entry entry);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool Process32NextW(IntPtr snapshot, ref Entry entry);
  [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool QueryFullProcessImageNameW(IntPtr process, uint flags, StringBuilder path, ref uint length);
  [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);
  public static Row[] ForInstall(string directory) {
    string prefix = Path.GetFullPath(directory).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
    var rows = new List<Row>();
    IntPtr snapshot = CreateToolhelp32Snapshot(2, 0);
    if (snapshot == new IntPtr(-1)) throw new Win32Exception(Marshal.GetLastWin32Error());
    try {
      var entry = new Entry { size = (uint)Marshal.SizeOf(typeof(Entry)) };
      if (Process32FirstW(snapshot, ref entry)) {
        do {
          if (!String.Equals(entry.name, "opencomms-desktop.exe", StringComparison.OrdinalIgnoreCase) &&
              !String.Equals(entry.name, "opencomms-coordinator.exe", StringComparison.OrdinalIgnoreCase)) continue;
          IntPtr process = OpenProcess(0x1000, false, entry.pid);
          if (process == IntPtr.Zero) {
            int error = Marshal.GetLastWin32Error();
            if (error == 87) continue; // Exited between snapshot and handle acquisition.
            throw new Win32Exception(error, "Cannot inspect native process " + entry.pid);
          }
          try {
            uint length = 32768;
            var path = new StringBuilder((int)length);
            if (!QueryFullProcessImageNameW(process, 0, path, ref length)) throw new Win32Exception(Marshal.GetLastWin32Error());
            if (path.ToString().StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
              rows.Add(new Row { pid = entry.pid, parent = entry.parent, name = entry.name });
          } finally { CloseHandle(process); }
        } while (Process32NextW(snapshot, ref entry));
      }
      int endError = Marshal.GetLastWin32Error();
      if (endError != 18) throw new Win32Exception(endError, "Native process snapshot did not finish");
    } finally { CloseHandle(snapshot); }
    return rows.ToArray();
  }
}
'@
[Console]::Error.WriteLine('[native-release] process inspector: bindings ready; querying snapshot')
$rows = @([OpenCommsProcessSnapshot]::ForInstall($env:OPENCOMMS_NATIVE_SMOKE_INSTALL))
[Console]::Error.WriteLine('[native-release] process inspector: snapshot ready; writing JSON')
ConvertTo-Json -InputObject $rows -Compress
[Console]::Error.WriteLine('[native-release] process inspector: complete')
`
function installedProcesses() {
  const json = powershell(processSnapshotScript, { OPENCOMMS_NATIVE_SMOKE_INSTALL: installDir })
  return JSON.parse(json || "[]")
}
function closeApp(pid) {
  const closed = powershell(
    "$process=Get-Process -Id ([int]$env:OPENCOMMS_NATIVE_SMOKE_PID) -ErrorAction Stop; $process.CloseMainWindow()",
    { OPENCOMMS_NATIVE_SMOKE_PID: String(pid) },
  )
  assert.equal(closed, "True", "The installed GUI must expose a window that can close normally.")
}
// A child process cannot see registry PATH changes through process.env.
// Return only fingerprints, never machine-specific directories in the evidence.
function pathSignature() {
  const value = powershell(`
    $ErrorActionPreference = "Stop"
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
      foreach ($scope in "User", "Machine") {
        $path = [Environment]::GetEnvironmentVariable("Path", $scope)
        if ($scope -eq "Machine" -and [string]::IsNullOrEmpty($path)) { throw "Cannot inspect the system PATH" }
        $bytes = [Text.Encoding]::Unicode.GetBytes(($null -eq $path).ToString() + $path)
        [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace("-", "")
      }
    } finally { $sha.Dispose() }
  `)
  assert.ok(/^[A-F0-9]{64}\r?\n[A-F0-9]{64}$/.test(value), "Could not verify the user and system PATH.")
  return value
}

async function removeGui() {
  const file = executable(uninstaller)
  assert.equal(hash(file), uninstallerHash, "The installed uninstaller changed.")
  await run(file, ["/S"])
}

try {
  const originalPath = pathSignature()
  const installerHash = hash(installer)
  const coordinatorHash = hash(releaseCoordinator)
  const licenseHash = hash(join(repo, "LICENSE"))
  const builtGui = readFileSync(releaseGui)
  const packagedGui = nsisGuiBytes(builtGui)
  assert.equal(installedProcesses().length, 0, "The isolated installation directory already has running processes.")
  check("native process inspector preflight succeeds before installation")
  // NSIS requires /D last and without quotes, even when the directory contains spaces.
  await run(resolve(installer), ["/S", `/D=${installDir}`], 120_000, true)
  verifyGuiInstallation(installDir)
  uninstallerHash = hash(uninstaller)
  installed = true
  assert.equal(pathSignature(), originalPath, "The GUI installer changed PATH.")
  check(
    "GUI installation contains only the desktop app, private coordinator, license and uninstaller and preserves PATH",
  )
  appPath = join(installDir, "opencomms-desktop.exe")
  const coordinator = join(installDir, "opencomms-coordinator.exe")
  const license = join(installDir, "LICENSE")
  assert.ok(existsSync(appPath), "NSIS package omitted the native executable.")
  assert.ok(existsSync(coordinator), "NSIS package omitted the coordinator beside the executable.")
  const notice = lstatSync(license)
  assert.ok(
    notice.isFile() && notice.nlink === 1 && notice.size > 0 && relative(realpathSync(license), license) === "",
    "Expected an unlinked LICENSE beside the installed GUI.",
  )
  assert.equal(hash(license), licenseHash, "NSIS LICENSE differs from the project notice.")
  const installedGui = readFileSync(executable(appPath))
  nativeIdentity = {
    algorithm: "SHA-256",
    installer_sha256: installerHash,
    coordinator_sha256: coordinatorHash,
    license_sha256: licenseHash,
    build_sha256: createHash("sha256").update(builtGui).digest("hex"),
    expected_nsis_sha256: createHash("sha256").update(packagedGui.expected).digest("hex"),
    installed_sha256: createHash("sha256").update(installedGui).digest("hex"),
    bundle_marker_offset: packagedGui.offset,
    bundle_marker_transition: "UNK -> NSS",
  }
  assert.equal(installedGui.length, packagedGui.expected.length, "Installed GUI length differs from its build.")
  assert.equal(
    nativeIdentity.installed_sha256,
    nativeIdentity.expected_nsis_sha256,
    "Installed GUI differs from the built executable beyond Tauri's documented NSIS marker.",
  )
  assert.equal(hash(executable(coordinator)), coordinatorHash, "Installed coordinator differs from the release SEA.")
  assert.match(
    execFileSync(coordinator, ["version"], { env, encoding: "utf8", windowsHide: true, timeout: 15_000 }),
    new RegExp(`opencomms ${version.replaceAll(".", "\\.")}\\b`),
  )
  check("NSIS isolated installation and current coordinator identity")
  check("NSIS installed the full project licence")

  const port = await availablePort()
  const nativePort = await waitFor(async () => {
    const candidate = await availablePort()
    return candidate !== port && candidate
  }, "distinct WebDriver ports")
  address = `http://127.0.0.1:${port}`
  const driverArgs = ["--port", String(port), "--native-port", String(nativePort)]
  if (nativeDriver) driverArgs.push("--native-driver", resolve(nativeDriver))
  driverProcess = spawn(driver, driverArgs, { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
  driverProcess.on("error", (error) => {
    failure = error
  })
  const capture = (data) => {
    driverLog = (driverLog + data.toString()).slice(-100_000)
  }
  driverProcess.stdout.on("data", capture)
  driverProcess.stderr.on("data", capture)
  await waitFor(async () => {
    if (failure) throw failure
    if (driverProcess.exitCode !== null) throw new Error(`tauri-driver exited early: ${driverProcess.exitCode}`)
    try {
      return (await fetch(`${address}/status`, { redirect: "error", signal: AbortSignal.timeout(1000) })).ok
    } catch {
      return false
    }
  }, "tauri-driver ready")
  const opened = await webdriver("POST", "/session", {
    capabilities: { alwaysMatch: { browserName: "wry", "tauri:options": { application: appPath } } },
  })
  session = opened.sessionId
  assert.ok(session, "WebDriver did not create a native WebView session.")
  await webdriver("POST", `/session/${session}/timeouts`, { script: 125_000, implicit: 0, pageLoad: 60_000 })
  await ui.ready()
  const pageUrl = await webdriver("GET", `/session/${session}/url`)
  assert.ok(!/^https?:\/\/(localhost|127\.0\.0\.1)(:|\/)/i.test(pageUrl), "Native GUI loaded a loopback HTTP page.")
  check("installed WebView loads bundled GUI and real Tauri IPC")
  const asset = await webdriver("POST", `/session/${session}/execute/async`, {
    script:
      "const done=arguments[arguments.length-1]; fetch(new URL('./app.js',location.href)).then(r=>{if(!r.ok)throw new Error('Packaged app.js is unavailable'); return r.text();}).then(text=>done({ok:true,text}),error=>done({ok:false,message:String(error)}));",
    args: [],
  })
  assert.equal(asset.ok, true, asset.message)
  assert.equal(
    createHash("sha256").update(asset.text, "utf8").digest("hex"),
    hash(join(repo, "desktop", "dist-shell", "app.js")),
    "Packaged WebView assets differ from the final GUI build.",
  )
  check("installed GUI script matches the current offline asset build")

  await ui.select(project)
  check("GUI project selection rebinds the packaged coordinator")

  await ui.createChannel()
  const statePath = join(project, ".opencomms", "state.json")
  assert.ok(
    JSON.parse(readFileSync(statePath, "utf8")).channels["native-release-smoke"],
    "GUI channel creation was not persisted.",
  )
  assert.equal(
    existsSync(join(installDir, ".opencomms")),
    false,
    "Native bootstrap wrote channel state into its install directory.",
  )
  check("GUI channel creation persists in the selected project")

  const diagnostics = await invoke("diagnostics")
  assert.equal(diagnostics.resolved, true)
  assert.equal(diagnostics.result.ok, true)
  assert.equal(diagnostics.result.data.version, version)
  assert.equal(diagnostics.result.data.port, null, "Native bridge unexpectedly reported a network listener.")
  assert.ok(diagnostics.result.id && diagnostics.result.request_id, "Coordinator response lacks correlation metadata.")
  await ui.diagnostics(version)
  check("packaged GUI and coordinator report the release version")

  const capability = await invoke("capabilities")
  assert.equal(capability.resolved, true)
  assert.equal(capability.result.ok, true)
  assert.equal(capability.result.data.actions.session_create.state, "supported")
  const joinCommand = await invoke("session_join_command", { name: "native-release-smoke", host: "codex" })
  assert.equal(joinCommand.resolved, true)
  assert.equal(joinCommand.result.ok, true)
  assert.match(JSON.stringify(joinCommand.result.data), /native-release-smoke/)
  check("packaged native capabilities and host join command succeed")

  const refused = await invoke("arbitrary_proxy", { url: "https://example.invalid" })
  assert.equal(refused.resolved, false)
  assert.equal(refused.error.code, "unsupported")
  assert.equal(refused.error.outcome, "not_executed")
  assert.ok(refused.error.request_id && refused.error.error.recovery)
  const healthy = await invoke("sessions_list")
  assert.equal(healthy.resolved, true)
  assert.equal(healthy.result.ok, true)
  check("unknown native operations are bounded, correlated and leave the connection healthy")

  const tracked = installedProcesses()
  const gui = tracked.find((row) => row.name.toLowerCase() === "opencomms-desktop.exe")
  const child = tracked.find((row) => row.name.toLowerCase() === "opencomms-coordinator.exe")
  assert.ok(gui && child, "Native GUI must have an actual installed coordinator child.")
  assert.equal(child.parent, gui.pid, "Coordinator was not launched by the installed GUI.")
  closeApp(gui.pid)
  await waitFor(() => installedProcesses().length === 0, "GUI and coordinator disappear after normal close", 30_000)
  const runtime = join(env.LOCALAPPDATA, "OpenComms", "bridge-runtime")
  const logs = readFileSync(join(runtime, "logs", "bridge.log"), "utf8")
  assert.match(logs, /coordinator closed cleanly/)
  assert.doesNotMatch(logs, /coordinator stopped without clean EOF|shutdown deadline exceeded/)
  check("normal window close receives clean EOF and reaps its coordinator")
  const geometry = JSON.parse(readFileSync(join(runtime, "window.json"), "utf8"))
  assert.deepEqual(Object.keys(geometry).sort(), ["height", "maximized", "width"])
  assert.equal(typeof geometry.maximized, "boolean")
  assert.ok(Number.isInteger(geometry.width) && geometry.width >= 720 && geometry.width <= 8192)
  assert.ok(Number.isInteger(geometry.height) && geometry.height >= 480 && geometry.height <= 4320)
  check("normal window close persists bounded geometry in the disposable profile")
  await webdriver("DELETE", `/session/${session}`).catch(() => {})
  session = null

  await removeGui()
  await waitFor(
    () => !existsSync(appPath) && !existsSync(coordinator) && !existsSync(license),
    "native uninstall completes",
  )
  installed = false
  assert.equal(pathSignature(), originalPath, "The GUI uninstaller changed PATH.")
  check("GUI uninstall preserves user and system PATH")
  assert.ok(
    JSON.parse(readFileSync(statePath, "utf8")).channels["native-release-smoke"],
    "Uninstall removed project state.",
  )
  check("NSIS uninstall removes executables and preserves project state")
  assert.equal(hash(installer), installerHash, "NSIS package changed during verification.")
  assert.equal(hash(releaseCoordinator), coordinatorHash, "Release coordinator changed during verification.")
} catch (error) {
  failure = error
} finally {
  if (session) await webdriver("DELETE", `/session/${session}`).catch(() => {})
  if (driverProcess?.pid && driverProcess.exitCode === null && driverProcess.signalCode === null) {
    try {
      execFileSync(taskkill, ["/PID", String(driverProcess.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      })
    } catch {}
  }
  // Cleanup is scoped to executable paths in this test's install directory.
  try {
    if (installed) {
      for (const row of installedProcesses()) {
        try {
          execFileSync(taskkill, ["/PID", String(row.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" })
        } catch {}
      }
      await removeGui()
    }
  } catch {}
  writeFileSync(join(evidence, "native-release-driver.log"), driverLog)
  writeFileSync(
    join(evidence, "native-release-summary.json"),
    JSON.stringify(
      {
        version,
        installer: basename(installer),
        platform: process.platform,
        node: process.version,
        process_inspector: {
          runtime: basename(powershellPath),
          timeout_ms: 15_000,
          environment: "host",
        },
        native_identity: nativeIdentity,
        checks,
        passed: checks.length,
        failed: failure ? 1 : 0,
        provider_execution: "not attempted; credentials and host launch configuration excluded",
        error: failure?.message || null,
      },
      null,
      2,
    ) + "\n",
  )
}
if (failure) throw failure
console.log(
  `[native-release] ${checks.length} checks passed in the installed Windows WebView; no provider execution attempted.`,
)
