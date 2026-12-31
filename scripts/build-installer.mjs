#!/usr/bin/env node
/** Build a fresh Windows installer with Inno Setup 6 on a trusted build host. */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs"
import { basename, isAbsolute, join } from "node:path"
import { fileURLToPath } from "node:url"
import { findSignTool, hasCertificateTable } from "./build-exe.mjs"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const hash = (file) => createHash("sha256").update(readFileSync(file)).digest("hex")

function plainFile(file) {
  const stat = lstatSync(file)
  if (!stat.isFile() || stat.nlink !== 1 || !stat.size)
    throw new Error("Expected a regular, unlinked " + basename(file))
}

// Never package a local-only SEA with an invalid inherited signature. A
// future signed input requires a separately reviewed digest and OS verification.
export function verifyInstallerInput(exe, reviewedDigest) {
  plainFile(exe)
  const digest = hash(exe)
  if (!hasCertificateTable(exe)) {
    if (reviewedDigest !== undefined)
      throw new Error("The reviewed signed executable is missing its certificate table.")
    return digest
  }
  if (reviewedDigest === undefined)
    throw new Error("A certificate table remains. Rebuild with --require-unsigned before packaging.")
  if (reviewedDigest !== digest) throw new Error("The reviewed signed executable checksum does not match.")
  const verifier = findSignTool(process.env["ProgramFiles(x86)"] || process.env.ProgramFiles, process.arch)
  if (process.platform !== "win32" || !verifier) throw new Error("Windows SDK SignTool is required for signed inputs.")
  execFileSync(verifier, ["verify", "/pa", "/all", exe], { stdio: "inherit", windowsHide: true, timeout: 60000 })
  return digest
}

export function stageInstaller(out, version, compile, kind = "standalone") {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Invalid release version.")
  if (!["standalone", "gui"].includes(kind)) throw new Error("Unknown installer type.")
  const name = (kind === "gui" ? "OpenComms-GUI-Setup-" : "OpenComms-Setup-") + version + ".exe"
  const target = join(out, name)
  const previous = lstatSync(target, { throwIfNoEntry: false })
  if (previous && (!previous.isFile() || previous.nlink !== 1))
    throw new Error("Choose an unlinked installer destination.")
  const stage = mkdtempSync(join(out, ".opencomms-setup-"))
  try {
    compile(stage, name)
    const fresh = join(stage, name)
    if (!existsSync(fresh)) throw new Error("Compiler did not produce a fresh current-version installer.")
    plainFile(fresh)
    hasCertificateTable(fresh) // Also rejects missing or malformed PE headers.
    renameSync(fresh, target)
    return target
  } finally {
    rmSync(stage, { recursive: true, force: true, maxRetries: 3 })
  }
}

function buildInstaller(args) {
  if (process.platform !== "win32" || process.arch !== "x64")
    throw new Error("Run npm run build:legacy-windows for compatibility testing on Windows x64.")
  if (args.length && (args.length !== 2 || args[0] !== "--signed-sha256" || !/^[0-9a-f]{64}$/.test(args[1])))
    throw new Error("Usage: node scripts/build-installer.mjs [--signed-sha256 <reviewed lowercase SHA-256>]")
  const out = join(repoRoot, "dist-release")
  const exe = join(out, "opencomms.exe")
  if (!existsSync(exe)) throw new Error("Run npm run build:exe -- --out dist-release --require-unsigned first.")
  if (realpathSync.native(out) !== out) throw new Error("Use a project-local dist-release directory.")
  const digest = verifyInstallerInput(exe, args[1])
  const version = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")).version
  const versionEnv = { ...process.env }
  delete versionEnv.OPENCOMMS_VERSION
  const executableVersion = execFileSync(exe, ["version"], {
    encoding: "utf8",
    timeout: 30_000,
    windowsHide: true,
    env: versionEnv,
  }).match(/^opencomms ([^\s]+)/)?.[1]
  if (executableVersion !== version)
    throw new Error(`Release executable version ${executableVersion ?? "unknown"} differs from package ${version}.`)

  const iscc = [
    process.env.ISCC_EXE,
    process.env.INNO_SETUP_HOME && join(process.env.INNO_SETUP_HOME, "ISCC.exe"),
    "C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe",
    "C:\\Program Files\\Inno Setup 6\\ISCC.exe",
  ].find((file) => file && isAbsolute(file) && existsSync(file) && lstatSync(file).isFile())
  if (!iscc) throw new Error("ISCC.exe not found. Install Inno Setup 6 or set ISCC_EXE to its full path.")

  const result = stageInstaller(out, version, (stage) => {
    execFileSync(iscc, [`/DAppVersion=${version}`, `/O${stage}`, join(repoRoot, "installer", "OpenComms.iss")], {
      cwd: repoRoot,
      stdio: "inherit",
      windowsHide: true,
      timeout: 600000,
    })
    plainFile(exe)
    if (hash(exe) !== digest) throw new Error("Release executable changed during compilation.")
  })
  console.log("[opencomms-installer] produced: " + basename(result))
}

const entry = process.argv[1]
if (entry && existsSync(entry) && realpathSync.native(entry) === realpathSync.native(fileURLToPath(import.meta.url)))
  buildInstaller(process.argv.slice(2))
