#!/usr/bin/env node
/** Linux release smoke: verify payload, installer rollback and state preservation. */
import { execFileSync, spawn } from "node:child_process"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
  chmodSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { smokeConsoleHeaders } from "./console-access.mjs"
import { createHash } from "node:crypto"

const args = process.argv.slice(2)
if (args.length) {
  if (args.length !== 2 || args[0] !== "--check-payload" || !args[1])
    throw new Error("Usage: node scripts/test-linux-release.mjs [--check-payload <extraction-root>]")
  console.log(
    "[opencomms-linux-payload] Read-only structure and checksum check. No Linux execution or publisher verification.",
  )
  await verifyPayload(resolve(args[1]))
  console.log("[opencomms-linux-payload] Extracted files and declared SHA-256 values match.")
  process.exit(0)
}
if (process.platform !== "linux" || process.arch !== "x64") {
  throw new Error(
    "The full Linux release smoke test requires Linux x86_64. Use --check-payload for static inspection alone.",
  )
}

const repoRoot = resolve(join(fileURLToPath(new URL("..", import.meta.url))))
const releaseDir = join(repoRoot, "dist-release")
const packageVersion = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")).version
const tarball = join(releaseDir, `opencomms-linux-${packageVersion}-x86_64.tar.gz`)
const sourceExe = join(releaseDir, "opencomms")
if (!existsSync(tarball) || !existsSync(sourceExe))
  throw annotated(
    new Error(
      `Current release ${packageVersion} tarball or executable is missing (run npm run build:release on Linux first).`,
    ),
  )
const smokeEnv = { ...process.env }
delete smokeEnv.OPENCOMMS_VERSION

const temp = realpathSync(tmpdir())
const root = mkdtempSync(join(temp, "opencomms-linux-smoke-"))
const extractDir = join(root, "extract")
const homeDir = join(root, "home")
const configDir = join(homeDir, ".config")
const projectDir = join(root, "Project")
const projectState = join(projectDir, ".opencomms", "state.json")
const preservedState = '{"schema_version":2,"channels":{},"messages":{},"queues":{},"delivered_to":{},"errors":[]}\n'
const port = String(49400 + (process.pid % 500))
let smokeProcess = null

function check(condition, message) {
  if (!condition) {
    // Emit the failed assertion as a GitHub ::error annotation so CI shows
    // WHICH stage failed without needing the (auth-gated) job log.
    console.log(`::error file=scripts/test-linux-release.mjs::${message.replaceAll("\n", " ").slice(0, 380)}`)
    throw new Error(message)
  }
}

/** Wrap a thrown error so non-check() failure paths are observable too. */
function annotated(error) {
  console.log(
    `::error file=scripts/test-linux-release.mjs::${String(error.message ?? error)
      .replaceAll("\n", " ")
      .slice(0, 380)}`,
  )
  return error
}

function sha256(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex")
}

function plainFile(path) {
  const entry = lstatSync(path)
  check(entry.isFile() && entry.nlink === 1 && entry.size > 0, "Expected an unlinked, nonempty " + basename(path))
}

async function verifyManifest(dir, manifest, expected) {
  const { digest, releaseDigest } = await import("../dist/cli/update.js")
  plainFile(manifest)
  const contents = readFileSync(manifest, "utf8")
  check(
    contents.split(/\r?\n/).filter((line) => line.trim()).length === expected.length,
    "Unexpected checksum entry count in " + basename(manifest),
  )
  // Resolve only known paths. Every name must occur exactly once.
  for (const name of expected) {
    const file = join(dir, name)
    plainFile(file)
    const checksum = releaseDigest(contents, name)
    check((await digest(file)) === checksum, "SHA256 mismatch for " + name)
  }
}

async function verifyPayload(dir) {
  const payload = join(dir, "opencomms")
  check(lstatSync(dir).isDirectory() && lstatSync(payload).isDirectory(), "Expected a plain extraction directory.")
  const names = ["opencomms", "opencomms.service", "install.sh", "README-linux.txt", "LICENSE"]
  check(
    readdirSync(dir).length === 1 && readdirSync(payload).length === names.length + 1,
    "Unexpected payload entries.",
  )
  await verifyManifest(
    dir,
    join(payload, "SHA256SUMS"),
    names.map((name) => "opencomms/" + name),
  )
  // A Windows checkout can have CRLF where a Linux build had LF. The
  // manifest above still verifies the exact bytes shipped in the archive.
  const expected = readFileSync(new URL("../LICENSE", import.meta.url), "utf8").replaceAll("\r\n", "\n")
  check(
    readFileSync(join(payload, "LICENSE"), "utf8").replaceAll("\r\n", "\n") === expected,
    "Payload LICENSE differs from the OpenComms project notice.",
  )
}

function verifyDownloadChecksums(installer) {
  const tools = join(root, "download-tools")
  const sumsFile = join(root, "download-SHA256SUMS")
  const downloadLog = join(root, "download-urls.txt")
  const downloadBin = join(homeDir, "download-bin")
  const tarballName = `opencomms-linux-${packageVersion}-x86_64.tar.gz`
  const tarballUrl = `https://github.com/CL-BAF/OpenComms/releases/download/v${packageVersion}/${tarballName}`
  mkdirSync(tools)
  writeFileSync(
    join(tools, "curl"),
    `#!/bin/sh
set -eu
out=""
url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out=$2; shift 2 ;;
    *) url=$1; shift ;;
  esac
done
printf '%s\\n' "$url" >> "$OPENCOMMS_SMOKE_DOWNLOAD_LOG"
if [ "$url" = "$OPENCOMMS_SMOKE_TARBALL_URL" ]; then
  cp "$OPENCOMMS_SMOKE_TARBALL" "$out"
elif [ "$url" = "$OPENCOMMS_SMOKE_SUMS_URL" ]; then
  cp "$OPENCOMMS_SMOKE_MANIFEST" "$out"
else
  exit 19
fi
`,
    "utf8",
  )
  chmodSync(join(tools, "curl"), 0o755)
  const env = {
    ...smokeEnv,
    HOME: homeDir,
    XDG_CONFIG_HOME: configDir,
    PATH: `${tools}:${process.env.PATH}`,
    OPENCOMMS_SMOKE_DOWNLOAD_LOG: downloadLog,
    OPENCOMMS_SMOKE_TARBALL_URL: tarballUrl,
    OPENCOMMS_SMOKE_SUMS_URL: `https://github.com/CL-BAF/OpenComms/releases/download/v${packageVersion}/SHA256SUMS`,
    OPENCOMMS_SMOKE_TARBALL: tarball,
    OPENCOMMS_SMOKE_MANIFEST: sumsFile,
  }
  const args = ["--version", `v${packageVersion}`, "--bin-dir", downloadBin, "--no-path-edit"]
  const tarballEntry = `${sha256(tarball)}  ${tarballName}\n`
  const otherPlatformEntry = `${"f".repeat(64)}  OpenComms-Setup-${packageVersion}.exe\n`
  writeFileSync(sumsFile, tarballEntry + otherPlatformEntry)
  execFileSync(installer, args, { env, stdio: "pipe", timeout: 60_000 })
  const downloadedExe = join(downloadBin, "opencomms")
  check(
    sha256(downloadedExe) === sha256(sourceExe),
    "Download installer failed to install the tarball from a mixed-platform checksum manifest.",
  )
  check(
    readFileSync(downloadLog, "utf8").split("\n").includes(tarballUrl),
    "Download installer requested a filename different from the release builder.",
  )
  for (const [name, manifest, expectedError] of [
    ["incorrect", `${"0".repeat(64)}  ${tarballName}\n`, /checksum verification FAILED/],
    ["missing", otherPlatformEntry, /exactly one entry/],
    ["duplicate", tarballEntry + tarballEntry, /exactly one entry/],
    ["malformed", `not-a-hash  ${tarballName}\n`, /checksum entry is malformed/],
  ]) {
    writeFileSync(sumsFile, manifest)
    let refused = false
    try {
      execFileSync(installer, args, { env, stdio: "pipe", timeout: 60_000 })
    } catch (error) {
      refused = expectedError.test(String(error.stderr ?? error.message))
    }
    check(refused, `Download installer did not refuse a ${name} tarball checksum entry.`)
    check(sha256(downloadedExe) === sha256(sourceExe), `A ${name} checksum entry modified the installed binary.`)
  }
}

async function readGui(path, headers, timeoutMs = 30_000) {
  const url = "http://127.0.0.1:" + port + "/api/" + path
  const end = Date.now() + timeoutMs
  let lastError = "unknown error"
  while (Date.now() < end) {
    try {
      const response = await fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(3000) })
      if (response.ok) return await response.json()
      lastError = `HTTP ${response.status}`
      await response.body?.cancel()
    } catch (error) {
      lastError = error.message
    }
    await new Promise((done) => setTimeout(done, 250))
  }
  throw annotated(new Error(`GUI did not answer at ${url}: ${lastError}`))
}

async function stopSmokeGui() {
  const child = smokeProcess
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return
  child.ref()
  const wait = (milliseconds) =>
    new Promise((resolveWait) => {
      const done = () => {
        clearTimeout(timer)
        resolveWait(true)
      }
      const timer = setTimeout(() => {
        child.off("exit", done)
        resolveWait(false)
      }, milliseconds)
      child.once("exit", done)
    })
  child.kill("SIGTERM")
  if (!(await wait(10_000))) {
    child.kill("SIGKILL")
    if (!(await wait(5_000))) throw new Error("The smoke GUI did not stop. Inspect the temporary project.")
  }
  smokeProcess = null
}

try {
  mkdirSync(extractDir, { recursive: true })
  mkdirSync(projectDir, { recursive: true })
  mkdirSync(configDir, { recursive: true })
  smokeEnv.HOME = homeDir
  smokeEnv.XDG_CONFIG_HOME = configDir
  smokeEnv.OPENCOMMS_CONFIG_DIR = join(root, "settings")
  delete smokeEnv.OPENCOMMS_INSTALL_DIR
  delete smokeEnv.SUDO_USER
  delete smokeEnv.TAR_OPTIONS
  delete smokeEnv.GZIP
  await verifyManifest(releaseDir, join(releaseDir, "SHA256SUMS"), ["opencomms", basename(tarball)])
  await verifyManifest(releaseDir, tarball + ".sha256", [basename(tarball)])
  execFileSync("tar", ["-xzf", tarball, "-C", extractDir], { env: smokeEnv, stdio: "inherit", timeout: 60000 })
  await verifyPayload(extractDir)
  const payloadDir = join(extractDir, "opencomms")

  // Exec-bit assertions (copyFileSync does not preserve modes — the builder
  // must chmod; without this the smoke test's direct exec fails EACCES).
  for (const name of ["opencomms", "install.sh"]) {
    const mode = statSync(join(payloadDir, name)).mode
    check((mode & 0o111) === 0o111, `Tarball payload opencomms/${name} is not executable (mode ${mode.toString(8)}).`)
  }

  const exe = join(payloadDir, "opencomms")
  check(sha256(exe) === sha256(sourceExe), "Tarball contains a different executable from the current release build.")
  check(
    execFileSync(exe, ["version"], { encoding: "utf8", env: smokeEnv, timeout: 30000 }).match(
      /^opencomms ([^\s]+)/,
    )?.[1] === packageVersion,
    "Tarball executable does not report the current package version.",
  )
  const doctor = execFileSync(exe, ["doctor", "--project", projectDir], {
    encoding: "utf8",
    env: smokeEnv,
    timeout: 30000,
  })
  check(doctor.includes("OpenComms doctor"), "Exe did not answer to doctor.")

  const spacedProject = join(root, "My Projects", "demo repo & lab | #1")
  mkdirSync(join(spacedProject, ".opencomms"), { recursive: true })
  mkdirSync(join(projectDir, ".opencomms"), { recursive: true })
  writeFileSync(projectState, preservedState, "utf8")
  const binDir = join(homeDir, ".local", "bin")
  execFileSync(
    join(payloadDir, "install.sh"),
    ["--exe", exe, "--bin-dir", binDir, "--project", spacedProject, "--service"],
    {
      env: smokeEnv,
      stdio: "inherit",
    },
  )
  const installedExe = join(binDir, "opencomms")
  check(existsSync(installedExe), "install.sh did not install the binary.")
  check(sha256(installedExe) === sha256(sourceExe), "Linux installer did not preserve the release executable bytes.")
  const receipt = join(binDir, ".opencomms-install")
  const sentinel = join(binDir, "project-notes.txt")
  writeFileSync(sentinel, "unrelated data", { flag: "wx" })
  check(existsSync(receipt), "Linux installer did not record file ownership.")
  check(
    execFileSync(installedExe, ["version"], { encoding: "utf8", env: smokeEnv }).match(/^opencomms ([^\s]+)/)?.[1] ===
      packageVersion,
    "Installed Linux executable does not report the current package version.",
  )
  const unitFile = join(configDir, "systemd", "user", "opencomms.service")
  check(existsSync(unitFile), "install.sh did not write the unit.")
  const unit = readFileSync(unitFile, "utf8")
  // systemd consumes a raw path in the first two directives. Only ExecStart
  // parses a list of arguments and removes surrounding quotation marks.
  const directives = unit.split("\n")
  for (const [key, expected] of [
    ["WorkingDirectory", spacedProject],
    ["AssertPathIsDirectory", spacedProject],
    ["ExecStart", '"' + installedExe + '" gui --project "' + spacedProject + '" --server --no-open'],
  ]) {
    const lines = directives.filter((line) => line.startsWith(key + "="))
    check(lines.length === 1 && lines[0] === key + "=" + expected, "Unexpected unit directive " + key)
  }
  check(!/[@]BIN@|[@]PROJECT_DIR@/.test(unit), "Unit still contains unresolved placeholders.")
  if (process.env.GITHUB_ACTIONS === "true") {
    // The Linux release jobs use Ubuntu 24.04. Check syntax without registering,
    // reloading, enabling or launching any service. Keep checks local to this unit.
    const runtime = join(root, "runtime")
    mkdirSync(runtime, { mode: 0o700 })
    execFileSync(
      "/usr/bin/systemd-analyze",
      ["--user", "--man=no", "--generators=no", "--recursive-errors=no", "verify", unitFile],
      {
        env: { ...smokeEnv, XDG_RUNTIME_DIR: runtime, SYSTEMD_ENVIRONMENT_GENERATOR_PATH: runtime },
        stdio: "inherit",
        timeout: 30_000,
      },
    )
  }
  // Only daemon-reload may run; service activation and privilege commands remain instructions.
  // Exclude comments, printed help and heredocs when inspecting executed commands.
  const rawInstaller = readFileSync(join(payloadDir, "install.sh"), "utf8")
  check(
    !rawInstaller.includes("\r"),
    "install.sh contains CR bytes (must be LF-only for Linux; CRLF breaks sh on some values and breaks this file's static analysis).",
  )
  const installerSource = rawInstaller.replace(/\r\n/g, "\n")
  const installerLines = installerSource.split("\n")
  const isHeredocRange = (() => {
    const ranges = []
    let start = null
    for (let i = 0; i < installerLines.length; i++) {
      const marker = installerLines[i].match(/<<\s*(?:'([^']+)'|(\w+))/)
      if (marker) {
        start = { begin: i, endTag: marker[1] ?? marker[2] }
      } else if (start && installerLines[i].trim() === start.endTag) {
        ranges.push([start.begin, i])
        start = null
      }
    }
    return (index) => ranges.some(([begin, end]) => index > begin && index < end)
  })()
  const codeLines = installerLines
    .map((line, index) => {
      // Ignore full-line shell comments; printed text is filtered separately.
      const stripped = line.replace(/(^|\s)#.*$/, "$1")
      return { line: stripped, index }
    })
    .filter(({ index }) => !isHeredocRange(index))
  const sudoInCode = codeLines.filter((entry) => /\bsudo\b/.test(entry.line))
  check(sudoInCode.length === 0, `install.sh references sudo in code: ${sudoInCode[0]?.line.trim().slice(0, 80)}`)
  const executedLines = codeLines
    .map((entry) => entry.line.trim())
    .filter((trimmed) => {
      if (trimmed === "") return false
      if (/printf/.test(trimmed)) return false
      if (/command\s+-v\s+systemctl/.test(trimmed) || /systemctl\s+--version/.test(trimmed)) return false
      return /systemctl|loginctl/.test(trimmed)
    })
  for (const line of executedLines) {
    check(
      /systemctl\s+--user\s+daemon-reload/.test(line),
      `install.sh executes a systemctl action other than the approved daemon-reload: ${line.trim()}`,
    )
  }
  check(
    executedLines.every((line) => /daemon-reload/.test(line)),
    "install.sh executes non-daemon-reload systemctl/loginctl commands.",
  )

  const gui = spawn(installedExe, ["gui", "--project", spacedProject, "--server", "--no-open", "--port", port], {
    detached: true,
    stdio: "ignore",
    env: smokeEnv,
  })
  smokeProcess = gui
  gui.unref()
  const headers = await smokeConsoleHeaders(smokeEnv.OPENCOMMS_CONFIG_DIR, port)
  const workspace = await readGui("workspace", headers)
  check(workspace.ok === true, "GUI workspace endpoint failed.")
  const capabilities = await readGui("capabilities", headers)
  check(
    capabilities.ok === true && capabilities.data?.version === packageVersion,
    "Installed Linux GUI backend does not report the current release version.",
  )
  check(!existsSync(join(root, "extract", ".opencomms")), "GUI created state inside the extraction dir.")
  check(!existsSync(join(payloadDir, ".opencomms")), "GUI created state inside the payload dir.")

  await stopSmokeGui()
  check(readFileSync(projectState, "utf8") === preservedState, "GUI smoke modified the project .opencomms state.")

  execFileSync(join(payloadDir, "install.sh"), ["--uninstall"], {
    env: smokeEnv,
    stdio: "pipe",
  })
  check(!existsSync(installedExe), "Uninstall left the binary behind.")
  check(!existsSync(unitFile), "Uninstall left the unit behind.")
  check(!existsSync(receipt), "Uninstall left a stale installer receipt.")
  check(readFileSync(sentinel, "utf8") === "unrelated data", "Uninstall modified unrelated files.")
  check(readFileSync(projectState, "utf8") === preservedState, "Uninstall modified project .opencomms state.")

  const regExe = installedExe

  const regProject = join(root, "Update Project")
  mkdirSync(join(regProject, ".opencomms"), { recursive: true })
  const regState = join(regProject, ".opencomms", "state.json")
  writeFileSync(regState, preservedState, "utf8")
  execFileSync(join(payloadDir, "install.sh"), ["--exe", exe, "--bin-dir", binDir, "--no-path-edit"], {
    env: smokeEnv,
    stdio: "pipe",
  })
  check(existsSync(regExe), "Re-install did not restore the binary (9a precondition).")

  execFileSync(join(payloadDir, "install.sh"), ["--exe", exe, "--bin-dir", binDir, "--no-path-edit"], {
    env: smokeEnv,
    stdio: "pipe",
  })
  const binDirEntries = readdirSync(binDir)
  check(
    binDirEntries.filter((name) => name.startsWith(".opencomms-new-") || name.startsWith(".opencomms-prev-")).length ===
      0,
    `Installer left staging residue in the bin dir: ${binDirEntries.join(", ")}`,
  )
  check(
    execFileSync(regExe, ["version"], { encoding: "utf8", env: smokeEnv }).includes("opencomms "),
    "Re-installed binary does not answer version (idempotency).",
  )

  const profile = join(homeDir, ".profile")
  rmSync(profile, { force: true })
  execFileSync(join(payloadDir, "install.sh"), ["--exe", exe, "--bin-dir", binDir], {
    env: smokeEnv,
    stdio: "pipe",
  })
  const firstCount = readFileSync(profile, "utf8").split(binDir).length - 1
  check(firstCount === 1, `~/.profile has ${firstCount} PATH entries after first install, expected 1.`)
  execFileSync(join(payloadDir, "install.sh"), ["--exe", exe, "--bin-dir", binDir], {
    env: smokeEnv,
    stdio: "pipe",
  })
  const secondCount = readFileSync(profile, "utf8").split(binDir).length - 1
  check(
    secondCount === 1,
    `~/.profile has ${secondCount} PATH entries after second install, expected 1 (no duplicate appends).`,
  )

  const defective = join(homeDir, "defective-opencomms")
  writeFileSync(defective, "#!/bin/sh\nexit 1\n", "utf8")
  chmodSync(defective, 0o755)
  let rollbackCaught = false
  try {
    execFileSync(join(payloadDir, "install.sh"), ["--exe", defective, "--bin-dir", binDir, "--no-path-edit"], {
      env: smokeEnv,
      stdio: "pipe",
    })
  } catch {
    rollbackCaught = true
  }
  check(rollbackCaught, "Installer ACCEPTED a defective binary (execute-before-install must refuse it).")
  check(
    execFileSync(regExe, ["version"], { encoding: "utf8" }).includes("opencomms "),
    "GOOD binary was clobbered by the defective one (atomic replace/rollback failed).",
  )
  rmSync(defective, { force: true })

  const guarded = join(homeDir, "guarded-candidate")
  const previousReceipt = readFileSync(receipt, "utf8")
  for (const [args, version, expectedError] of [
    [["--node-daemon", "wss://invalid.example"], packageVersion, /unsupported/],
    [["--service"], packageVersion, /--project/],
    [["--version", "v1.2.3/other"], packageVersion, /stable vX.Y.Z/],
    [[], "0.0.1", /Refusing downgrade/],
    [[], "999.0.0", /Restored previous/],
  ]) {
    writeFileSync(guarded, '#!/bin/sh\ncase "$0" in */opencomms) exit 8 ;; esac\necho "opencomms ' + version + '"\n', {
      mode: 0o600,
    })
    let reason = ""
    try {
      execFileSync(join(payloadDir, "install.sh"), ["--exe", guarded, "--bin-dir", binDir, "--no-path-edit", ...args], {
        env: { ...smokeEnv, OPENCOMMS_ALLOW_DOWNGRADE: "0" },
        stdio: "pipe",
        timeout: 60_000,
      })
    } catch (error) {
      reason = String(error.stderr ?? error.message)
    }
    check(
      expectedError.test(reason),
      "Expected installer refusal or rollback: " + expectedError + ". Received: " + reason,
    )
    check(sha256(regExe) === sha256(sourceExe), "Installer changed the working executable after a failed upgrade.")
    check(readFileSync(receipt, "utf8") === previousReceipt, "Failed upgrade changed the previous installer receipt.")
    check((statSync(guarded).mode & 0o777) === 0o600, "Installer modified the user-supplied candidate's mode.")
    check(
      !readdirSync(binDir).some((name) => name.startsWith(".opencomms-stage-") || name.endsWith(".lock")),
      "Interrupted installer left staging or lock files.",
    )
  }

  check(readFileSync(regState, "utf8") === preservedState, "Re-install modified project .opencomms state.")

  execFileSync(join(payloadDir, "install.sh"), ["--uninstall"], {
    env: smokeEnv,
    stdio: "pipe",
  })
  check(!existsSync(regExe), "Uninstall (post-regression) left the binary behind.")

  verifyDownloadChecksums(join(payloadDir, "install.sh"))

  console.log(
    "[opencomms-linux-release] extraction, checksums, current artifact identity, GUI, installer regressions, applicable download checksum entries, and uninstall passed",
  )
} catch (error) {
  console.log(
    `::error file=scripts/test-linux-release.mjs::${String(error.message ?? error)
      .replaceAll("\n", " ")
      .slice(0, 380)}`,
  )
  throw error
} finally {
  await stopSmokeGui()
  check(
    realpathSync(root) === root && dirname(root) === temp && basename(root).startsWith("opencomms-linux-smoke-"),
    "Unexpected smoke staging directory.",
  )
  rmSync(root, { recursive: true, force: true })
}
