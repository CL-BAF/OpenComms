#!/usr/bin/env node
// Compare a trusted Tauri package with build outputs or an existing disposable installation.
// This test never installs, removes or runs package maintainer scripts.
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { randomBytes, createHash } from "node:crypto"
import {
  accessSync,
  constants,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../", import.meta.url))
const tauri = join(root, "desktop", "src-tauri")
const display = ":98"
const usage =
  "Usage: node scripts/test-linux-desktop.mjs --deb <built.deb> --sha256 <build digest> [--capture <new.xwd>] [--installed]"
const read = (path) => readFileSync(path, "utf8")
const log = (message) => console.log("[linux-desktop] " + message)

function argumentsForTest(argv) {
  const installed = argv.includes("--installed")
  if (installed) {
    assert.equal(argv.indexOf("--installed"), argv.lastIndexOf("--installed"), usage)
    argv = argv.filter((arg) => arg !== "--installed")
  }
  const flags = new Map()
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i],
      value = argv[i + 1]
    assert.ok(
      ["--deb", "--sha256", "--capture"].includes(name) && !flags.has(name) && value?.trim() && !value.startsWith("--"),
      usage,
    )
    flags.set(name, value)
  }
  assert.ok(flags.get("--deb")?.endsWith(".deb") && /^[a-f0-9]{64}$/i.test(flags.get("--sha256")), usage)
  const capture = flags.has("--capture") && resolve(flags.get("--capture"))
  if (capture) {
    assert.ok(
      capture.endsWith(".xwd") && realpathSync(dirname(capture)) === dirname(capture),
      "Choose an unlinked directory for the .xwd capture.",
    )
    assert.ok(!lstatSync(capture, { throwIfNoEntry: false }), "Refusing to replace an existing capture.")
  }
  return { installed, deb: resolve(flags.get("--deb")), hash: flags.get("--sha256").toLowerCase(), capture }
}
async function digest(file) {
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest("hex")
}
function plain(file) {
  const st = lstatSync(file)
  assert.ok(
    st.isFile() && st.size && realpathSync(file) === file,
    "Expected an unlinked regular file: " + basename(file),
  )
}
function packageFields(fields, version) {
  const field = (name) => {
    const rows = fields.split("\n").filter((row) => row.startsWith(name + ":"))
    assert.equal(rows.length, 1, "Expected one Debian " + name + " field.")
    return rows[0].slice(name.length + 1).trim()
  }
  assert.equal(field("Package"), "open-comms-tauri-desktop-gui")
  assert.equal(field("Version"), version)
  assert.equal(field("Architecture"), "amd64")
  const dependencies = field("Depends")
    .split(",")
    .map((part) => part.trim().split(/\s+/)[0])
  for (const pkg of ["libgtk-3-0", "libwebkit2gtk-4.1-0"])
    assert.ok(dependencies.includes(pkg), "Missing required " + pkg)
  assert.equal(new Set(dependencies).size, dependencies.length, "Tauri already declares GTK and WebKit dependencies.")
}
function matchGui(built, packaged) {
  // The locked Tauri CLI replaces the first bundle marker, then restores the build input.
  const source = Buffer.from("__TAURI_BUNDLE_TYPE_VAR_UNK")
  const stamp = Buffer.from("__TAURI_BUNDLE_TYPE_VAR_DEB")
  const offset = built.indexOf(source)
  assert.ok(offset >= 0 && source.length === stamp.length, "Review the locked Tauri Debian bundle marker.")
  const expected = Buffer.from(built)
  stamp.copy(expected, offset)
  assert.ok(expected.equals(packaged), "Debian GUI differs from the local release build beyond the Tauri DEB marker.")
}
async function compareInstalled(files, rootDir, version, run) {
  const info = run("dpkg-query", [
    "-W",
    "-f=${Status}\\n${Architecture}\\n${Version}\\n",
    "open-comms-tauri-desktop-gui",
  ])
  assert.deepEqual(
    info.trim().split("\n"),
    ["install ok installed", "amd64", version],
    "The installed package record does not match the build.",
  )
  for (const file of files) {
    const destination = file.slice(rootDir.length)
    assert.ok(destination.startsWith("/usr/"))
    plain(destination)
    const st = lstatSync(destination)
    assert.ok(
      st.uid === 0 && (st.mode & 0o6022) === 0 && st.nlink === 1,
      "Invalid owner, permissions or hard link on " + destination,
    )
    assert.equal(
      await digest(destination),
      await digest(file),
      "Installed file differs from the verified package: " + destination,
    )
    if (destination.startsWith("/usr/bin/")) accessSync(destination, constants.X_OK)
  }
}

async function inspect(deb, hash, fixture, run, installed) {
  plain(deb)
  assert.equal(await digest(deb), hash, "Wrong Debian package digest.")
  const version = JSON.parse(read(join(root, "package.json"))).version
  const config = JSON.parse(read(join(tauri, "tauri.conf.json")))
  assert.equal(config.version, version)
  packageFields(run("dpkg-deb", ["--field", deb, "Package", "Version", "Architecture", "Depends"]), version)
  const payload = join(fixture, "payload"),
    gui = join(payload, "usr/bin/opencomms-desktop"),
    coordinator = join(payload, "usr/bin/opencomms-coordinator")
  const desktop = join(payload, "usr/share/applications", config.productName + ".desktop")
  // The Debian bundler uses the product name, including spaces, for resources.
  const license = join(payload, "usr/lib", config.productName, "LICENSE")
  const icons = ["32x32", "128x128", "256x256@2", "512x512"].map((name) =>
    join(payload, "usr/share/icons/hicolor", name, "apps/opencomms-desktop.png"),
  )
  const expected = [gui, coordinator, desktop, license, ...icons]
  const allowed = new Set(expected)
  const contents = run("dpkg-deb", ["--contents", deb])
  assert.ok(
    contents
      .trim()
      .split("\n")
      .every((row) => /^[d-][rwx-]{9}\s/.test(row) && !row.includes("../")),
    "Unexpected link or special file in Debian archive.",
  )
  run("dpkg-deb", ["--extract", deb, payload])
  assert.equal(await digest(deb), hash, "Package changed during extraction.")
  for (const entry of readdirSync(payload, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue
    const path = join(entry.parentPath, entry.name)
    assert.ok(
      entry.isFile() && allowed.delete(path) && lstatSync(path).nlink === 1,
      "Unexpected desktop payload entry " + JSON.stringify(path.slice(payload.length)),
    )
  }
  assert.equal(allowed.size, 0, "Incomplete desktop payload.")
  assert.ok(
    readFileSync(license).equals(readFileSync(join(root, "LICENSE"))),
    "Debian LICENSE differs from the project notice.",
  )
  for (const exe of [gui, coordinator]) accessSync(exe, constants.X_OK)
  if (installed) {
    await compareInstalled(expected, payload, version, run)
  } else {
    const release = join(tauri, "target/x86_64-unknown-linux-gnu/release/opencomms-desktop")
    const sea = join(root, "dist-release/opencomms")
    plain(release)
    plain(sea)
    matchGui(readFileSync(release), readFileSync(gui))
    assert.equal(
      await digest(coordinator),
      await digest(sea),
      "Adjacent coordinator differs from the standalone build.",
    )
  }
  run("desktop-file-validate", [desktop])
  const launcher = read(desktop).split("\n")
  for (const value of [
    "Type=Application",
    "Terminal=false",
    "Exec=opencomms-desktop",
    "Icon=opencomms-desktop",
    "Name=" + config.productName,
  ])
    assert.ok(launcher.includes(value), "Unexpected desktop launcher.")
  const categories =
    launcher
      .find((line) => line.startsWith("Categories="))
      ?.slice("Categories=".length)
      .split(";") ?? []
  assert.ok(categories.includes("Development"), "Missing Development menu category.")
  log(
    "Verified " +
      version +
      " amd64, " +
      expected.length +
      " " +
      (installed ? "installed" : "extracted") +
      " files, project licence, desktop entry, GUI and adjacent coordinator.",
  )
  return installed
    ? { gui: gui.slice(payload.length), coordinator: coordinator.slice(payload.length) }
    : { gui, coordinator }
}

// Send the standard window-manager close request to the one verified GTK window.
// A bare Xvfb has no window manager. Destroying the X window would skip normal shutdown.
const closeWindow = String.raw`
import ctypes as c, sys
x = c.CDLL("libX11.so.6")
class Client(c.Structure):
    _fields_ = [("type", c.c_int), ("serial", c.c_ulong), ("sent", c.c_int),
                ("display", c.c_void_p), ("window", c.c_ulong), ("message", c.c_ulong),
                ("format", c.c_int), ("data", c.c_long * 5)]
class Event(c.Union):
    _fields_ = [("client", Client), ("padding", c.c_long * 24)]
x.XOpenDisplay.argtypes = [c.c_char_p]
x.XOpenDisplay.restype = c.c_void_p
x.XInternAtom.argtypes = [c.c_void_p, c.c_char_p, c.c_int]
x.XInternAtom.restype = c.c_ulong
x.XSendEvent.argtypes = [c.c_void_p, c.c_ulong, c.c_int, c.c_long, c.POINTER(Event)]
x.XCloseDisplay.argtypes = [c.c_void_p]
d = x.XOpenDisplay(None)
if not d: raise SystemExit("Private X display unavailable.")
try:
    e = Event()
    e.client.type, e.client.format = 33, 32
    e.client.display, e.client.window = d, int(sys.argv[1],16)
    e.client.message = x.XInternAtom(d, b"WM_PROTOCOLS", 1)
    e.client.data[0] = x.XInternAtom(d, b"WM_DELETE_WINDOW", 1)
    if not e.client.message or not e.client.data[0] or not x.XSendEvent(d, e.client.window, 0, 0, c.byref(e)):
        raise SystemExit("Desktop did not advertise a close protocol.")
finally:
    x.XCloseDisplay(d)
`

function procExe(pid) {
  try {
    return readlinkSync("/proc/" + pid + "/exe")
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ESRCH") return null
    throw error
  }
}
function childPids(pid) {
  const tasks = "/proc/" + pid + "/task"
  const children = new Set()
  for (const tid of readdirSync(tasks)) {
    try {
      for (const child of read(join(tasks, tid, "children"))
        .trim()
        .split(/\s+/))
        if (child) children.add(child)
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ESRCH") throw error
    }
  }
  return [...children]
}
function windowOf(run, pid) {
  const tree = run("xwininfo", ["-root", "-tree"])
  for (const [, id] of tree.matchAll(/^\s*(0x[0-9a-f]+)\s+"[^"\n]*OpenComms[^"\n]*"/gim)) {
    const props = run("xprop", ["-id", id, "_NET_WM_PID", "WM_PROTOCOLS"])
    if (props.match(/_NET_WM_PID\(CARDINAL\) = (\d+)/)?.[1] !== pid || !props.includes("WM_DELETE_WINDOW")) continue
    const info = run("xwininfo", ["-id", id])
    const width = Number(info.match(/Width:\s*(\d+)/)?.[1]),
      height = Number(info.match(/Height:\s*(\d+)/)?.[1])
    if (info.includes("Map State: IsViewable") && width >= 720 && height >= 480) return { id, width, height }
  }
}
async function waitUntil(label, probe, timeout = 30000) {
  const end = performance.now() + timeout
  do {
    const result = probe()
    if (result) return result
    await delay(180)
  } while (performance.now() < end)
  throw new Error("Timed out waiting for " + label + ".")
}
function running(child) {
  return child && child.exitCode === null && child.signalCode === null
}
async function stop(child) {
  if (!running(child)) return
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    try {
      process.kill(-child.pid, signal)
    } catch (e) {
      if (e.code !== "ESRCH") throw e
    }
    for (let i = 0; i < 20; i++) {
      if (!running(child)) return
      await delay(100)
    }
  }
  throw new Error("Disposable process did not exit.")
}
async function main() {
  const { deb, hash, capture, installed } = argumentsForTest(process.argv.slice(2))
  assert.ok(
    process.platform === "linux" && process.arch === "x64" && process.getuid() !== 0 && process.geteuid() !== 0,
    "Run as a non-root user in an isolated Linux x64 guest.",
  )
  for (const command of [
    "dpkg-deb",
    "desktop-file-validate",
    "Xvfb",
    "xauth",
    "dbus-run-session",
    "xdpyinfo",
    "xwininfo",
    "xprop",
    "python3",
    ...(capture ? ["xwd"] : []),
  ])
    accessSync("/usr/bin/" + command, constants.X_OK)
  for (const path of ["/tmp/.X98-lock", "/tmp/.X11-unix/X98"])
    assert.ok(!lstatSync(path, { throwIfNoEntry: false }), "Display :98 is occupied. Use a fresh guest.")
  const fixture = mkdtempSync("/tmp/opencomms-deb-")
  const env = {
    PATH: "/usr/bin:/bin",
    LANG: "C.UTF-8",
    DISPLAY: display,
    GDK_BACKEND: "x11",
    LIBGL_ALWAYS_SOFTWARE: "1",
    GSETTINGS_BACKEND: "memory",
    XAUTHORITY: join(fixture, "Xauthority"),
    OPENCOMMS_NO_WIZARD: "1",
    OPENCOMMS_NO_SPAWN: "1",
  }
  const run = (name, args, options = {}) =>
    execFileSync("/usr/bin/" + name, args, {
      encoding: "utf8",
      env,
      cwd: fixture,
      timeout: 15000,
      maxBuffer: 8 * 1024 * 1024,
      ...options,
    })
  const start = (name, args) =>
    spawn("/usr/bin/" + name, args, { env, cwd: fixture, stdio: ["ignore", "ignore", "inherit"], detached: true })
  let server, session
  try {
    for (const name of [
      "HOME",
      "XDG_STATE_HOME",
      "XDG_CACHE_HOME",
      "XDG_DATA_HOME",
      "XDG_CONFIG_HOME",
      "XDG_RUNTIME_DIR",
      "OPENCOMMS_CONFIG_DIR",
      "TMPDIR",
    ]) {
      env[name] = join(fixture, name)
      mkdirSync(env[name], { mode: 0o700 })
    }
    const { gui, coordinator } = await inspect(deb, hash, fixture, run, installed)
    const runtime = join(env.XDG_STATE_HOME, "OpenComms/bridge-runtime")
    const history = join(runtime, "logs/bridge.log")
    writeFileSync(env.XAUTHORITY, "", { flag: "wx", mode: 0o600 })
    run("xauth", ["-q", "source", "-"], {
      input: "add " + display + " MIT-MAGIC-COOKIE-1 " + randomBytes(16).toString("hex") + "\n",
    })
    server = start("Xvfb", [
      display,
      "-auth",
      env.XAUTHORITY,
      "-screen",
      "0",
      "1440x900x24",
      "-nolisten",
      "tcp",
      "-noreset",
    ])
    await waitUntil(
      "private Xvfb",
      () => {
        assert.ok(running(server), "Could not start Xvfb.")
        if (!existsSync("/tmp/.X11-unix/X98")) return false
        try {
          return run("xdpyinfo", [], { timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }).includes("1440x900")
        } catch {
          return false
        }
      },
      12000,
    )
    session = start("dbus-run-session", ["--", gui])
    const target = await waitUntil(
      "mapped GUI and coordinator handshake",
      () => {
        assert.ok(running(server) && running(session), "The disposable desktop exited before startup.")
        if (!existsSync(history) || !read(history).includes("coordinator connected")) return
        const pid = childPids(session.pid).find((id) => procExe(id) === gui)
        if (!pid) return
        const sidecar = childPids(pid).find((id) => procExe(id) === coordinator)
        const win = windowOf(run, pid)
        if (sidecar && win) return { pid, sidecar, ...win }
      },
      45000,
    )
    log(
      "Verified a mapped OpenComms window, the " +
        (installed ? "installed" : "extracted") +
        " process pair and coordinator handshake.",
    )
    // Allow the first workspace response to render. Every action rechecks the exact window.
    await delay(1500)
    const verify = () => {
      assert.ok(running(server) && running(session))
      assert.equal(procExe(target.pid), gui)
      assert.equal(procExe(target.sidecar), coordinator)
      assert.equal(windowOf(run, target.pid)?.id, target.id)
    }
    verify()
    if (capture) {
      const image = run("xwd", ["-silent", "-id", target.id], { encoding: "buffer" })
      assert.ok(
        image.length > 100 &&
          image.readUInt32BE(4) === 7 &&
          image.readUInt32BE(16) === target.width &&
          image.readUInt32BE(20) === target.height,
        "XWD dimensions differ from the fixture window.",
      )
      writeFileSync(capture, image, { flag: "wx", mode: 0o600 })
      log("Captured only the verified " + target.width + "×" + target.height + " fixture window.")
      verify()
    }
    run("python3", ["-I", "-S", "-", target.id], { input: closeWindow })
    await waitUntil(
      "normal desktop exit",
      () => !running(session) && !procExe(target.pid) && !procExe(target.sidecar),
      18000,
    )
    assert.equal(session.exitCode, 0, "Desktop process failed.")
    const logs = read(history)
    assert.match(logs, /coordinator closed cleanly/)
    assert.doesNotMatch(logs, /without clean EOF|deadline exceeded|coordinator disconnected/)
    const state = JSON.parse(read(join(runtime, "window.json")))
    assert.ok(state.width > 0 && state.height > 0 && !existsSync(join(runtime, ".opencomms/state.json")))
    log("Graceful window close, saved geometry and clean coordinator exit.")
  } finally {
    try {
      await stop(session)
    } finally {
      await stop(server)
    }
    rmSync(fixture, { recursive: true, force: true, maxRetries: 3 })
  }
}
await main()
