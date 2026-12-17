#!/usr/bin/env node
/** Inno writes HKCU and known-folder shortcuts. Use a disposable user profile. */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { smokeConsoleHeaders } from "./console-access.mjs"

function check(condition, message) {
  if (!condition) throw new Error(message)
}

export function requireDisposableProfile(platform, consent, args = []) {
  check(!args.length, "This installer smoke test accepts no arguments. Use the unit fixtures for a dry run.")
  check(platform === "win32", "The Windows release smoke test must run on Windows.")
  check(
    consent === "1",
    "This test changes per-user installer records and shortcuts. Set OPENCOMMS_DISPOSABLE_WINDOWS_PROFILE=1 only on a disposable Windows account.",
  )
}

function powershell(command, extra = {}) {
  const exe = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
  const prelude = "$ErrorActionPreference='Stop'; [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); "
  try {
    return execFileSync(exe, ["-NoProfile", "-NonInteractive", "-Command", prelude + command], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 30_000,
      stdio: "pipe",
      env: { ...process.env, ...extra },
    })
  } catch {
    throw new Error("Could not inspect or stop the disposable Windows fixture. Check the isolated account.")
  }
}

// Query only the raw per-user registry value, never the inherited process
// environment or expanded references. Only its kind and digest leave PowerShell.
// Neither is logged, written to disk or included in an assertion diagnostic.
export const profileProbe = [
  "$user=[Microsoft.Win32.Registry]::CurrentUser",
  "$installation=$user.OpenSubKey('Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{B1E8B7CF-4A9D-4E16-9D3B-0000C0A22026}_is1')",
  "$markers=$user.OpenSubKey('Software\\OpenComms')",
  "$environment=$user.OpenSubKey('Environment')",
  "$hasMarker=$null -ne $markers -and (($markers.GetValueNames() -contains 'AddedPathByInstaller') -or ($markers.GetValueNames() -contains 'CreatedPathByInstaller'))",
  "$present=$null -ne $environment -and ($environment.GetValueNames() -contains 'Path')",
  "$kind=$null; $digest=$null; $directory=$null",
  "if ($null -ne $installation) { $directory=$installation.GetValue('Inno Setup: App Path') }",
  "if ($present) {",
  "  $kind=$environment.GetValueKind('Path').ToString()",
  "  $raw=$environment.GetValue('Path',$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)",
  "  if ($raw -isnot [string]) { throw 'Unreadable user PATH.' }",
  "  $sha=[Security.Cryptography.SHA256]::Create()",
  "  try { $digest=[BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::Unicode.GetBytes($raw))).Replace('-','') } finally { $sha.Dispose() }",
  "}",
  "[pscustomobject]@{ Installed=($null -ne $installation); Directory=$directory; HasMarker=$hasMarker; Present=$present; Kind=$kind; Digest=$digest; Desktop=[Environment]::GetFolderPath('DesktopDirectory'); Programs=[Environment]::GetFolderPath('Programs') } | ConvertTo-Json -Compress",
].join("\n")
function profile() {
  try {
    return JSON.parse(powershell(profileProbe))
  } catch {
    throw new Error("Cannot read the disposable Windows installer record or user PATH privately.")
  }
}

function inspectProfile(now, original, expectedDir) {
  check(now?.HasMarker === false, "An installer PATH marker exists despite opting out. Inspect the disposable account.")
  const valid =
    (now.Present === false && now.Kind === null && now.Digest === null) ||
    (now.Present === true &&
      ["String", "ExpandString"].includes(now.Kind) &&
      typeof now.Digest === "string" &&
      /^[0-9A-F]{64}$/.test(now.Digest))
  check(valid, "Cannot verify the original user PATH value and type.")
  check(
    now.Installed === !!expectedDir && (expectedDir ? samePath(now.Directory, expectedDir) : now.Directory === null),
    "Unexpected Inno registration. Use a clean disposable profile and inspect the recorded install directory.",
  )
  if (!original) return
  check(
    original.Present === now.Present && original.Kind === now.Kind && original.Digest === now.Digest,
    "The per-user PATH changed despite opting out.",
  )
  check(
    samePath(now.Desktop, original.Desktop) && samePath(now.Programs, original.Programs),
    "The disposable account's shortcut folders changed.",
  )
}

function samePath(a, b) {
  return typeof a === "string" && isAbsolute(a) && resolve(a).toLowerCase() === resolve(b).toLowerCase()
}

function shortcutInfo(shortcut) {
  return JSON.parse(
    powershell(
      "$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:OPENCOMMS_SMOKE_SHORTCUT); [pscustomobject]@{TargetPath=$s.TargetPath; Arguments=$s.Arguments; WorkingDirectory=$s.WorkingDirectory} | ConvertTo-Json -Compress",
      { OPENCOMMS_SMOKE_SHORTCUT: shortcut },
    ),
  )
}

function sha256(path) {
  const file = lstatSync(path)
  check(file.isFile() && file.nlink === 1 && file.size > 0, "Expected a regular unlinked release file.")
  return createHash("sha256").update(readFileSync(path)).digest("hex")
}

const absent = (path) => !lstatSync(path, { throwIfNoEntry: false })
const silent = ["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART"]

// The live adapter is private. Fixture tests exercise every checkpoint with
// inert local files and no executable, registry or desktop access.
export async function checkInstallationCycle(root, repoRoot, adapter) {
  const before = adapter.profile()
  inspectProfile(before, null, null)
  check(
    [before.Desktop, before.Programs].every(
      (v) => typeof v === "string" && isAbsolute(v) && lstatSync(v, { throwIfNoEntry: false })?.isDirectory(),
    ),
    "Cannot resolve the disposable profile's shortcut folders.",
  )
  const menu = join(before.Programs, "OpenComms")
  const desktopShortcut = join(before.Desktop, "OpenComms.lnk")
  const startShortcut = join(menu, "OpenComms.lnk")
  const uninstallShortcut = join(menu, "Uninstall OpenComms.lnk")
  check(
    absent(desktopShortcut) && absent(menu),
    "This profile already has OpenComms shortcuts. Refusing to change them.",
  )

  const version = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")).version
  check(/^\d+\.\d+\.\d+$/.test(version), "Invalid package version.")
  const release = join(repoRoot, "dist-release")
  const installer = join(release, "OpenComms-Setup-" + version + ".exe")
  const installerHash = sha256(installer)
  const app = join(root, "Install with spaces")
  check(absent(app), "Install directory must be new.")
  const executable = join(app, "opencomms.exe")
  const launcher = join(app, "OpenComms.vbs")
  const uninstaller = join(app, "unins000.exe")
  const payload = new Map([
    [executable, sha256(join(release, "opencomms.exe"))],
    [launcher, sha256(join(repoRoot, "installer", "OpenComms.vbs"))],
    [join(app, "icon.ico"), sha256(join(repoRoot, "assets", "opencomms.ico"))],
    [join(app, "LICENSE"), sha256(join(repoRoot, "LICENSE"))],
  ])
  const project = join(root, "Project", ".opencomms")
  mkdirSync(project, { recursive: true })
  const state = join(project, "state.json")
  const preserved = '{"schema_version":2,"channels":{},"messages":{},"queues":{},"delivered_to":{},"errors":[]}\n'
  writeFileSync(state, preserved, { flag: "wx" })
  const sentinel = join(app, "user-notes.txt")
  const checkData = () => {
    check(readFileSync(state, "utf8") === preserved, "Installer modified unrelated project state.")
    check(readFileSync(sentinel, "utf8") === "preserve this file", "Installer modified unrelated application files.")
  }
  let uninstallHash
  for (const step of ["install", "reinstall"]) {
    check(sha256(installer) === installerHash, "Installer changed during verification.")
    adapter.setup(installer, [...silent, "/DIR=" + app, "/TASKS=desktopicon"])
    inspectProfile(adapter.profile(), before, app)
    check(lstatSync(app).isDirectory() && realpathSync.native(app) === app, "Unexpected installer destination.")
    for (const [path, digest] of payload)
      check(sha256(path) === digest, "Installed payload differs after " + step + ".")
    if (step === "install") writeFileSync(sentinel, "preserve this file", { flag: "wx" })
    checkData()
    check(adapter.version(executable).match(/^opencomms ([^\s]+)/)?.[1] === version, "Installed version mismatch.")
    for (const shortcut of [startShortcut, desktopShortcut]) {
      check(lstatSync(shortcut).isFile(), "Missing OpenComms shortcut.")
      const info = adapter.shortcut(shortcut)
      check(info.TargetPath.toLowerCase().endsWith("\\wscript.exe"), "Shortcut target must be wscript.exe.")
      check(
        info.Arguments.trim().toLowerCase() === '"' + launcher.toLowerCase() + '" gui',
        "Shortcut must quote the full launcher path and request the GUI.",
      )
      check(samePath(info.WorkingDirectory, app), "Shortcut working directory mismatch.")
    }
    check(
      lstatSync(uninstallShortcut).isFile() && samePath(adapter.shortcut(uninstallShortcut).TargetPath, uninstaller),
      "Uninstall shortcut does not target this installation.",
    )
    uninstallHash = sha256(uninstaller)
  }
  await adapter.gui({ executable, launcher, version })
  inspectProfile(adapter.profile(), before, app)
  checkData()
  check(absent(join(app, ".opencomms")), "GUI created project state inside the install directory.")
  check(sha256(uninstaller) === uninstallHash, "Uninstaller changed during the GUI test.")
  adapter.remove(uninstaller, [...silent])
  inspectProfile(adapter.profile(), before, null)
  for (const path of [...payload.keys(), desktopShortcut, startShortcut, uninstallShortcut]) {
    check(absent(path), "Uninstall left an installed file or shortcut behind.")
  }
  checkData()
  check(sha256(installer) === installerHash, "Installer changed during verification.")
}

async function waitForGui(url, headers, timeoutMs = 30_000) {
  const end = Date.now() + timeoutMs
  let lastError = "unknown error"
  while (Date.now() < end) {
    try {
      const response = await fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(5000) })
      if (response.ok) return response
      lastError = `HTTP ${response.status}`
    } catch (error) {
      lastError = error.message
    }
    await new Promise((done) => setTimeout(done, 250))
  }
  throw new Error(`Installed GUI did not answer at ${url}: ${lastError}`)
}

async function verifyInstalledConsole(config, env, { executable, launcher, version }) {
  const port = String(49300 + (process.pid % 500))
  const base = "http://127.0.0.1:" + port
  try {
    execFileSync(
      join(process.env.SystemRoot, "System32", "wscript.exe"),
      ["//B", launcher, "gui", "--server", "--port", port],
      {
        env,
        stdio: "ignore",
        windowsHide: true,
        timeout: 20_000,
      },
    )
    const headers = await smokeConsoleHeaders(config, port)
    const workspace = await (await waitForGui(base + "/api/workspace", headers)).json()
    check(workspace.ok === true, "Installed GUI workspace endpoint failed.")
    const capabilities = await (await waitForGui(base + "/api/capabilities", headers)).json()
    check(
      capabilities.ok === true && capabilities.data?.version === version,
      "Installed GUI backend does not report the current release version.",
    )
  } finally {
    powershell(
      "$target=$env:OPENCOMMS_SMOKE_EXE; Get-Process -Name opencomms -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $target } | ForEach-Object { $_.Kill(); if (-not $_.WaitForExit(10000)) { throw 'Fixture has not exited.' } }",
      { OPENCOMMS_SMOKE_EXE: executable },
    )
  }
}

async function main() {
  requireDisposableProfile(process.platform, process.env.OPENCOMMS_DISPOSABLE_WINDOWS_PROFILE, process.argv.slice(2))
  const temp = realpathSync.native(tmpdir())
  const root = mkdtempSync(join(temp, "opencomms-release-smoke-"))
  const config = join(root, "Config")
  mkdirSync(config)
  const env = { ...process.env, OPENCOMMS_CONFIG_DIR: config, OPENCOMMS_NO_SPAWN: "1", OPENCOMMS_NO_WIZARD: "1" }
  delete env.OPENCOMMS_VERSION
  delete env.OPENCOMMS_PROJECT
  delete env.OPENCOMMS_MEMBER_ID
  const run = (exe, args) => execFileSync(exe, args, { stdio: "inherit", windowsHide: true, timeout: 120_000 })
  // On a failure preserve the disposable account's files for inspection.
  // Removing them without a verified uninstall could strand Inno registration.
  await checkInstallationCycle(root, dirname(dirname(fileURLToPath(import.meta.url))), {
    profile,
    shortcut: shortcutInfo,
    setup: run,
    remove: run,
    version: (exe) => execFileSync(exe, ["version"], { encoding: "utf8", env, windowsHide: true, timeout: 15_000 }),
    gui: (args) => verifyInstalledConsole(config, env, args),
  })
  check(
    dirname(realpathSync.native(root)) === temp && basename(root).startsWith("opencomms-release-smoke-"),
    "Unexpected temporary directory.",
  )
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 })
  console.log(
    "[opencomms-windows-release] spaced install, same-version reinstall, opted-out PATH, shortcuts, GUI launch, preserved files, and uninstall passed",
  )
}

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url))
)
  await main()
