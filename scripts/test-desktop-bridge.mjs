#!/usr/bin/env node
// Default to the transport-only test crate. Explicit --webview opt-in builds
// the real test executable and runs only the hidden WebView2 or WebKit workflow.
import { execFileSync } from "node:child_process"
import {
  accessSync,
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath, pathToFileURL } from "node:url"
import { desktopContract } from "./build-desktop-sidecar.mjs"

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const source = join(root, "desktop", "src-tauri")
const output = join(root, "test", "output")
mkdirSync(output, { recursive: true })
const temp = realpathSync(output)
const folder = mkdtempSync(join(temp, "desktop-bridge-"))
let launchedWebview = false
const windows = process.platform === "win32"
const target = windows ? "x86_64-pc-windows-msvc" : "x86_64-unknown-linux-gnu"
const extension = windows ? ".exe" : ""
const browser = windows ? "Windows WebView2" : "Linux WebKit"
const args = process.argv.slice(2)
const usage =
  "Usage: node scripts/test-desktop-bridge.mjs [--coordinator <trusted standalone build> [--dist <compiled directory>]] [--webview | --cached-deps package@locked.version.number ...]"
function option(name) {
  const index = args.indexOf(name)
  if (index < 0) return null
  if (index !== args.lastIndexOf(name) || !args[index + 1]?.trim() || args[index + 1].startsWith("--"))
    throw new Error(usage)
  return resolve(args.splice(index, 2)[1])
}
function localFile(path) {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.isSymbolicLink() || relative(realpathSync(path), path) !== "")
    throw new Error("Expected an unlinked local build artifact.")
}
function checkLinuxDesktop() {
  if (process.getuid() === 0 || process.geteuid() === 0)
    throw new Error("Run the hidden WebKit test as an unprivileged user with normal sandboxing enabled.")
  for (const tool of ["xvfb-run", "Xvfb", "xauth", "dbus-run-session", "dbus-daemon", "timeout"]) {
    try {
      accessSync("/usr/bin/" + tool, constants.X_OK)
    } catch {
      throw new Error("Hidden WebKit test unavailable. Provide /usr/bin/" + tool + " in the Linux test environment.")
    }
  }
  for (const path of ["/tmp/.X99-lock", "/tmp/.X11-unix/X99"]) {
    if (lstatSync(path, { throwIfNoEntry: false }))
      throw new Error("Display :99 is in use. Run the hidden WebKit test in a clean, isolated Linux environment.")
  }
}
function hiddenWorkflow(suite, profile, temporary, isolated) {
  const args = ["--ignored", "--exact", "hidden_webview::bundled_workflow", "--test-threads=1", "--nocapture"]
  const env = { ...isolated, OPENCOMMS_TEST_HIDDEN_WEBVIEW: "1" }
  let command = suite
  if (windows) {
    env.WEBVIEW2_USER_DATA_FOLDER = join(profile, "webview")
  } else {
    checkLinuxDesktop()
    const authority = join(temporary, "Xauthority")
    writeFileSync(authority, "", { flag: "wx", mode: 0o600 })
    // Supply a private display and session bus. Never inherit desktop, bus,
    // renderer or sandbox overrides from the account running the harness.
    Object.assign(env, {
      PATH: "/usr/bin:/bin",
      LANG: "C.UTF-8",
      GDK_BACKEND: "x11",
      LIBGL_ALWAYS_SOFTWARE: "1",
      GSETTINGS_BACKEND: "memory",
      XDG_CACHE_HOME: join(profile, "cache"),
      XDG_DATA_HOME: join(profile, "data"),
      XDG_RUNTIME_DIR: join(profile, "run"),
    })
    for (const dir of [env.XDG_CACHE_HOME, env.XDG_DATA_HOME, env.XDG_RUNTIME_DIR]) mkdirSync(dir, { mode: 0o700 })
    command = "/usr/bin/xvfb-run"
    // Expire the test inside both wrappers so they can reap their own children.
    args.unshift(
      "-n",
      "99",
      "-f",
      authority,
      "-s",
      "-screen 0 1280x800x24 -nolisten tcp",
      "/usr/bin/dbus-run-session",
      "--",
      "/usr/bin/timeout",
      "--kill-after=5s",
      "135s",
      suite,
    )
  }
  return execFileSync(command, args, {
    cwd: folder,
    env,
    timeout: windows ? 65_000 : 155_000,
    stdio: ["ignore", "pipe", "inherit"],
    encoding: "utf8",
    windowsHide: true,
  })
}
// WebView2 can finish a profile write after both the window and the Rust
// process have exited. Retry from the root, checking ownership on every pass,
// so files recreated after a directory listing are picked up as well.
async function cleanup() {
  const deadline = performance.now() + 15_000
  if (launchedWebview) await delay(600)
  while (true) {
    const current = lstatSync(folder, { throwIfNoEntry: false })
    if (!current) return
    if (
      !current.isDirectory() ||
      current.isSymbolicLink() ||
      realpathSync(folder) !== folder ||
      dirname(folder) !== temp ||
      !/^desktop-bridge-[a-zA-Z0-9_-]{6}$/.test(basename(folder))
    )
      throw new Error("Unexpected desktop harness path. Inspect the temporary output manually.")
    try {
      rmSync(folder, { recursive: true, force: true })
      if (!launchedWebview) return
      await delay(350)
    } catch (error) {
      if (!["EBUSY", "ENOTEMPTY", "EPERM", "EACCES", "ENOENT"].includes(error.code) || performance.now() >= deadline)
        throw error
      await delay(250)
    }
    if (performance.now() >= deadline && lstatSync(folder, { throwIfNoEntry: false }))
      throw new Error("The desktop fixture is still in use after 15 seconds. Check the webview test profile.")
  }
}
function compiledModule(dist, module) {
  const path = join(dist, module)
  const local = relative(root, path)
  if (!local || local.startsWith("..") || isAbsolute(local)) throw new Error("Expected output from this checkout.")
  localFile(path)
  return import(pathToFileURL(path).href)
}
function prepareTransport(extra, substitutions, env) {
  const cargo = readFileSync(join(source, "Cargo.toml"), "utf8")
  const locked = readFileSync(join(source, "Cargo.lock"), "utf8")
  const dependencies = cargo.split(/\r?\n/).filter((line) => /^serde(?:_json)? = /.test(line))
  if (dependencies.length !== 2)
    throw new Error("Review the desktop transport dependencies before running this harness.")
  const metadata = cargo.split("[build-dependencies]")[0]
  writeFileSync(
    join(folder, "Cargo.toml"),
    [
      metadata,
      "publish = false",
      "[lib]",
      'path = "bridge.rs"',
      "doctest = false",
      "[dependencies]",
      ...dependencies,
      "[workspace]",
      "",
    ].join("\n"),
  )
  // Cargo may prune unused UI packages in this private copy only.
  writeFileSync(join(folder, "Cargo.lock"), locked)
  const packages = (document) =>
    document
      .split("[[package]]")
      .slice(1)
      .map((part) => {
        const name = part.match(/^name = "([^"]+)"/m)?.[1],
          version = part.match(/^version = "([^"]+)"/m)?.[1]
        if (!name || !version) throw new Error("Unexpected Cargo.lock entry.")
        return name + "@" + version
      })
  const exact = new Set(packages(locked))
  for (const requested of substitutions)
    if (!exact.has(requested)) throw new Error("Not in the desktop lockfile: " + requested)
  const modules = ["bridge_io", "storage", "dispatch", "coordinator"]
  writeFileSync(
    join(folder, "bridge.rs"),
    modules
      .map((name) => "#[path = " + JSON.stringify(join(source, "src", name + ".rs")) + "]\npub mod " + name + ";\n")
      .join("") + extra,
  )
  if (substitutions.length)
    execFileSync("cargo", ["update", "--quiet", "--offline", ...substitutions.flatMap((pkg) => ["-p", pkg])], {
      cwd: folder,
      env,
      stdio: "inherit",
      windowsHide: true,
    })
  // Prune the unused UI graph and check every resolved version before
  // running even dependency build scripts. Freeze this private lock for compilation.
  execFileSync("cargo", ["metadata", "--offline", "--format-version=1"], {
    cwd: folder,
    env,
    stdio: ["ignore", "ignore", "inherit"],
    windowsHide: true,
  })
  const after = readFileSync(join(folder, "Cargo.lock"), "utf8")
  const differences = packages(after).filter((pkg) => !exact.has(pkg))
  if (differences.some((pkg) => !substitutions.some((request) => pkg.split("@")[0] === request.split("@")[0])))
    throw new Error("Unexpected harness dependency changes: " + differences.join(", "))
  return differences
}
try {
  const coordinator = option("--coordinator")
  const compiled = option("--dist")
  const webview = args.includes("--webview")
  if (webview) {
    if (
      !["win32", "linux"].includes(process.platform) ||
      process.arch !== "x64" ||
      !coordinator ||
      args.length !== 1 ||
      process.env.OPENCOMMS_TEST_HIDDEN_WEBVIEW !== "1"
    )
      throw new Error(
        "Hidden webview requires Windows or Linux x64, --coordinator, the exact desktop lock and OPENCOMMS_TEST_HIDDEN_WEBVIEW=1.",
      )
    if (!windows) checkLinuxDesktop()
    args.splice(0, 1)
  }
  const cached = args[0] === "--cached-deps"
  const substitutions = cached ? args.slice(1) : []
  if (
    (!coordinator && compiled) ||
    (args.length && (!cached || !substitutions.length)) ||
    substitutions.some((pkg) => !/^[a-zA-Z0-9_-]+@\d+\.\d+\.\d+$/.test(pkg))
  )
    throw new Error(usage)
  let extra = "",
    digest,
    expected
  if (coordinator) {
    localFile(coordinator)
    const dist = compiled ?? join(root, "dist")
    const contract = desktopContract(await compiledModule(dist, "orchestrator/bridge.js"))
    digest = (await compiledModule(dist, "cli/update.js")).digest
    expected = await digest(coordinator)
    if (webview) {
      const staged = join(source, "binaries", "opencomms-coordinator-" + target + extension)
      localFile(staged)
      if ((await digest(staged)) !== expected) throw new Error("Restage the matching desktop sidecar first.")
      execFileSync(process.execPath, [join(root, "scripts", "test-native-assets.mjs")], {
        cwd: root,
        stdio: "inherit",
        windowsHide: true,
      })
    }
    extra =
      "const PROBE_COMMANDS: &[&str] = &" +
      JSON.stringify(contract.commands) +
      ";\n#[path = " +
      JSON.stringify(join(root, "desktop", "tests", "standalone.rs")) +
      "]\nmod standalone;\n"
  }
  const env = { ...process.env, CARGO_NET_OFFLINE: "true", OPENCOMMS_TEST_NODE: process.execPath }
  const differences = webview ? [] : prepareTransport(extra, substitutions, env)
  const build = webview ? resolve(process.env.CARGO_TARGET_DIR || join(source, "target")) : join(folder, "target")
  const report = execFileSync(
    "cargo",
    [
      "test",
      "--offline",
      "--locked",
      ...(webview ? ["--bin", "opencomms-desktop", "--target", target] : ["--lib"]),
      "--no-run",
      "--message-format=json-render-diagnostics",
      "--target-dir",
      build,
    ],
    {
      cwd: webview ? source : folder,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
      maxBuffer: 4_194_304,
      windowsHide: true,
    },
  )
  const binaries = report
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line))
    .filter((row) => row.reason === "compiler-artifact" && row.profile?.test && row.executable)
  if (binaries.length !== 1) throw new Error("Expected one Rust transport test executable.")
  const exe = binaries[0].executable
  localFile(exe)
  const path = relative(build, exe)
  if (!path || path.startsWith("..") || isAbsolute(path)) throw new Error("Test executable outside isolated output.")
  const install = join(folder, "Install with spaces"),
    profile = join(folder, "private profile"),
    temporary = join(folder, "temporary")
  for (const dir of [install, profile, temporary]) mkdirSync(dir, { mode: 0o700 })
  const suite = join(install, "bridge-tests" + extension)
  copyFileSync(exe, suite, constants.COPYFILE_EXCL)
  if (coordinator) {
    const copy = join(install, "opencomms-coordinator" + extension)
    copyFileSync(coordinator, copy, constants.COPYFILE_EXCL)
    if ((await digest(copy)) !== expected) throw new Error("Standalone coordinator changed during copy.")
    console.log("Testing isolated coordinator SHA-256", expected)
  }
  const isolated = Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      /^(SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS)$/i.test(key),
    ),
  )
  Object.assign(isolated, {
    OPENCOMMS_TEST_NODE: process.execPath,
    OPENCOMMS_NO_WIZARD: "1",
    OPENCOMMS_NO_SPAWN: "1",
    OPENCOMMS_CONFIG_DIR: join(profile, "settings"),
    HOME: profile,
    USERPROFILE: profile,
    LOCALAPPDATA: profile,
    APPDATA: profile,
    XDG_CONFIG_HOME: profile,
    XDG_STATE_HOME: profile,
    TMPDIR: temporary,
    TMP: temporary,
    TEMP: temporary,
  })
  if (webview) {
    launchedWebview = true
    const result = hiddenWorkflow(suite, profile, temporary, isolated)
    if (!/test result: ok\. 1 passed; 0 failed; 0 ignored;/.test(result))
      throw new Error("Expected one successful hidden " + browser + " test.")
    console.log(result.trim())
  } else {
    execFileSync(suite, [], { cwd: folder, env: isolated, timeout: 180_000, stdio: "inherit", windowsHide: true })
    if (coordinator)
      console.log(
        "Standalone coordinator passed the Rust transport probe. WebView and installer remain separate checks.",
      )
  }
  if (differences.length) {
    console.warn(
      "Offline transport tests passed with cached dependency substitutions. Locked native verification remains required.",
      differences,
    )
  } else if (!webview) console.log("Offline desktop transport tests passed using the desktop lockfile versions.")
} finally {
  await cleanup()
}
if (launchedWebview)
  console.log(
    "Hidden " +
      browser +
      " workflow passed and the disposable profile was removed. Installed application testing remains separate.",
  )
