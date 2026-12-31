#!/usr/bin/env node
/** Build the Windows GUI and terminal package, the Linux release or a private compatibility fixture. */
import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  copyFileSync,
  readFileSync,
  writeFileSync,
  chmodSync,
} from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { createHash } from "node:crypto"
import { fileURLToPath } from "node:url"
import { tmpdir } from "node:os"

const options = process.argv.slice(2)
const coordinatorOnly = options.length === 1 && options[0] === "--coordinator-only"
const legacy = options.length === 1 && options[0] === "--legacy-windows"
if (options.length && !coordinatorOnly && !legacy)
  throw new Error("Usage: build-release.mjs [--coordinator-only | --legacy-windows]")
if ((coordinatorOnly || legacy) && (process.platform !== "win32" || process.arch !== "x64"))
  throw new Error("Build Windows components on Windows x64.")
const windowsRelease = process.platform === "win32" && !coordinatorOnly && !legacy

const repoRoot = resolve(join(fileURLToPath(new URL("..", import.meta.url))))
const outDir = resolve(join(repoRoot, "dist-release"))
const version = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")).version
if (process.platform === "linux" && process.arch !== "x64")
  throw new Error("Linux release packaging currently supports x86_64 only.")
mkdirSync(outDir, { recursive: true })
const node = process.execPath
const buildExe = join(repoRoot, "scripts", "build-exe.mjs")
const gate = process.platform === "win32" ? ["--require-unsigned"] : []
execFileSync(node, [buildExe, "--out", "dist-release", ...gate], { cwd: repoRoot, stdio: "inherit" })

const exe = join(outDir, process.platform === "win32" ? "opencomms.exe" : "opencomms")
if (!existsSync(exe)) throw new Error(`Release executable missing: ${exe}`)
const checksum = createHash("sha256").update(readFileSync(exe)).digest("hex")
writeFileSync(join(outDir, `${exe.split(/[\\/]/).pop()}.sha256`), `${checksum}  ${exe.split(/[\\/]/).pop()}\n`, "utf8")
const releaseArtifacts = windowsRelease ? [] : [exe]

if (windowsRelease) {
  const run = (script, ...args) =>
    execFileSync(node, [join(repoRoot, "scripts", script), ...args], { cwd: repoRoot, stdio: "inherit" })
  run("test-npm-package.mjs", "--retain")
  run("build-shell-asset.mjs")
  run("test-native-assets.mjs")
  run("build-gui-installer.mjs")
  releaseArtifacts.push(
    join(outDir, "OpenComms-GUI-Setup-" + version + ".exe"),
    join(outDir, "opencomms-" + version + ".tgz"),
  )
}

if (legacy) {
  execFileSync(node, [join(repoRoot, "scripts", "build-installer.mjs")], { cwd: repoRoot, stdio: "inherit" })
  const installer = join(outDir, `OpenComms-Setup-${version}.exe`)
  const installerChecksum = createHash("sha256").update(readFileSync(installer)).digest("hex")
  writeFileSync(`${installer}.sha256`, `${installerChecksum}  ${installer.split(/[\\/]/).pop()}\n`, "utf8")
  releaseArtifacts.push(installer)
}

if (process.platform === "linux") {
  releaseArtifacts.push(buildLinuxTarball(repoRoot, outDir))
}
if (!coordinatorOnly)
  writeFileSync(
    join(outDir, "SHA256SUMS"),
    releaseArtifacts
      .map((file) => `${createHash("sha256").update(readFileSync(file)).digest("hex")}  ${file.split(/[\\/]/).pop()}`)
      .join("\n") + "\n",
    "utf8",
  )

if (windowsRelease)
  console.log("[opencomms-release] Windows downloads:", releaseArtifacts.map((file) => basename(file)).join(", "))
else if (coordinatorOnly) console.log("[opencomms-release] Private coordinator:", exe)
else console.log("[opencomms-release] executable:", exe)

function buildLinuxTarball(repoRoot, outDir) {
  const temp = realpathSync(tmpdir())
  const staging = mkdtempSync(join(temp, "opencomms-stage-"))
  try {
    return packageLinuxFiles(repoRoot, outDir, staging)
  } finally {
    if (
      realpathSync(staging) !== staging ||
      dirname(staging) !== temp ||
      !basename(staging).startsWith("opencomms-stage-")
    )
      throw new Error("Unexpected staging path. Inspect Linux release staging manually.")
    rmSync(staging, { recursive: true, force: true })
  }
}

function packageLinuxFiles(repoRoot, outDir, staging) {
  const payloadDir = join(staging, "opencomms")
  mkdirSync(payloadDir, { recursive: true })

  copyFileSync(join(outDir, "opencomms"), join(payloadDir, "opencomms"))
  // copyFileSync drops executable mode; restore it before creating the tarball.
  chmodSync(join(payloadDir, "opencomms"), 0o755)
  const unitSource = join(repoRoot, "installer", "linux", "opencomms.service")
  if (!existsSync(unitSource)) throw new Error("Missing installer/linux/opencomms.service (unit template)")
  copyFileSync(unitSource, join(payloadDir, "opencomms.service"))
  const installShSource = join(repoRoot, "scripts", "install.sh")
  if (!existsSync(installShSource)) throw new Error("Missing scripts/install.sh (Linux installer)")
  copyFileSync(installShSource, join(payloadDir, "install.sh"))
  chmodSync(join(payloadDir, "install.sh"), 0o755)
  writeFileSync(join(payloadDir, "README-linux.txt"), readmeLinux(version), "utf8")
  copyFileSync(join(repoRoot, "LICENSE"), join(payloadDir, "LICENSE"))

  const payloadFiles = ["opencomms", "opencomms.service", "install.sh", "README-linux.txt", "LICENSE"]
  const sums = payloadFiles
    .map((base) => {
      const file = join(payloadDir, base)
      return `${createHash("sha256").update(readFileSync(file)).digest("hex")}  opencomms/${base}`
    })
    .join("\n")
  // Payload checksums live inside the tarball; its own checksum lives beside it.
  writeFileSync(join(payloadDir, "SHA256SUMS"), `${sums}\n`, "utf8")

  const tarball = join(outDir, `opencomms-linux-${version}-x86_64.tar.gz`)
  const env = { ...process.env }
  delete env.TAR_OPTIONS
  delete env.GZIP
  execFileSync("tar", ["-czf", tarball, "-C", staging, "opencomms"], { cwd: repoRoot, stdio: "inherit", env })
  const tarChecksum = createHash("sha256").update(readFileSync(tarball)).digest("hex")
  writeFileSync(
    join(outDir, `${tarball.split(/[\\/]/).pop()}.sha256`),
    `${tarChecksum}  ${tarball.split(/[\\/]/).pop()}\n`,
    "utf8",
  )
  console.log(`[opencomms-release] linux tarball: ${tarball}`)
  return tarball
}

function readmeLinux(version) {
  return `OpenComms ${version} — Linux server release (tarball)

Contents:
  opencomms/opencomms           standalone executable (Node SEA, no Node.js needed)
  opencomms/opencomms.service   systemd USER unit template (@BIN@/@PROJECT_DIR@ placeholders)
  opencomms/install.sh          installer (binary, unit, PATH note; service
                                enable/start and linger actions remain manual)
  opencomms/README-linux.txt    this file
  opencomms/LICENSE             OpenComms MIT licence and copyright notice

Quick start (no root required):
  tar -xzf opencomms-linux-*.tar.gz
  sha256sum -c opencomms/SHA256SUMS                # in the extraction directory
  opencomms/opencomms doctor                      # verify it runs
  opencomms/opencomms gui --project /path --server --no-open

Headless service (recommended on servers):
  ./opencomms/install.sh --exe /abs/path/opencomms \\
    --project /path/to/project --service
Then enable the service with:
  systemctl --user daemon-reload
  systemctl --user enable --now opencomms
  loginctl enable-linger \$USER     # optional: run the service before login

Uninstall:
  systemctl --user disable --now opencomms  # if previously enabled
  ./opencomms/install.sh --uninstall   # preserves project state
  systemctl --user daemon-reload       # if the service was installed

Installation writes .opencomms-install beside the binary to track the
executable and optional service by checksum. Leave this receipt in place.
For older untracked installations, inspect the existing binary and unit,
then move them aside before upgrading. Uninstall leaves shell profiles alone.
If setup was interrupted, verify no installer is running and inspect the
.opencomms-stage-* or .opencomms-update-* recovery files before removing an
empty .opencomms-install.lock directory. Never discard an unverified backup.

Headless daemon = \`opencomms gui --server --no-open\` (loopback-only, never
network-exposed). Verify with \`opencomms doctor\`.

OpenComms persists project state and may store local credentials for managed
runtime connections. Keep project data private. Vendor
authentication is configured separately in the selected host. Uninstall
preserves project state and does not remove host credentials.

Check the downloaded archive against the release SHA256SUMS before extracting.
Checksums detect corruption and do not provide a separate publisher signature.
`
}
