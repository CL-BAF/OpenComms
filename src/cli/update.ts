/**
 * Explicit self-update; --check is read-only. Verify downloads and validate the
 * candidate before atomic replacement, with rollback and project state preserved.
 * The Windows desktop and terminal command are updated separately.
 */

import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  constants,
  copyFileSync,
  createReadStream,
  createWriteStream,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"
import { pipeline } from "node:stream/promises"
import { compareVersions } from "../integrations/versioning.js"

const REPO = "CL-BAF/OpenComms"
const RELEASES_BASE = "https://github.com/" + REPO + "/releases/download"
const API_LATEST = "https://api.github.com/repos/" + REPO + "/releases/latest"
const MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024
const MAX_METADATA_BYTES = 1024 * 1024
const VERSION = /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/
const RECEIPT = ".opencomms-install"

export interface UpdateResult {
  code: number
  output: string
}

interface CliIo {
  fetchText(url: string): Promise<string>
  fetchToFile(url: string, outPath: string): Promise<void>
  execFile(file: string, args: string[]): { status: number | null; stdout: string }
}

interface UpdateDeps {
  io?: CliIo
  currentVersion: string
  execPath: string
  packaged?: boolean
  platform?: NodeJS.Platform
  arch?: NodeJS.Architecture
}

export { compareVersions }

export function sha256Hex(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex")
}

export async function digest(file: string): Promise<string> {
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest("hex")
}

async function* download(url: string, limit: number) {
  const response = await fetch(url, { signal: AbortSignal.timeout(limit === MAX_METADATA_BYTES ? 30_000 : 120_000) })
  if (!response.ok || !response.body) throw new Error("HTTP " + response.status + " for " + url)
  const reader = response.body.getReader()
  let bytes = 0
  try {
    if (Number(response.headers.get("content-length")) > limit) throw new Error("Download exceeds the size limit.")
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > limit) throw new Error("Download exceeds the size limit.")
      yield chunk.value
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}

function probeEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env, LC_ALL: "C" } as NodeJS.ProcessEnv
  delete env.OPENCOMMS_VERSION
  delete env.TAR_OPTIONS
  delete env.GZIP
  return env
}

const defaultIo: CliIo = {
  async fetchText(url) {
    const chunks = []
    for await (const part of download(url, MAX_METADATA_BYTES)) chunks.push(part)
    return Buffer.concat(chunks).toString("utf8")
  },
  async fetchToFile(url, outPath) {
    await pipeline(download(url, MAX_DOWNLOAD_BYTES), createWriteStream(outPath, { flags: "wx", mode: 0o600 }))
  },
  execFile(file, args) {
    return {
      status: 0,
      stdout: execFileSync(file, args, {
        encoding: "utf8",
        env: probeEnv(),
        timeout: 30_000,
        maxBuffer: 4096,
        stdio: ["ignore", "pipe", "ignore"],
      }),
    }
  },
}

function parseTagVersion(payload: string): string {
  let value: unknown
  try {
    value = JSON.parse(payload)
  } catch {
    throw new Error("GitHub Releases returned invalid JSON.")
  }
  const tag = (value as { tag_name?: unknown } | null)?.tag_name
  if (typeof tag !== "string" || !tag.startsWith("v") || !VERSION.test(tag.slice(1)))
    throw new Error("GitHub Releases did not return a stable vX.Y.Z tag.")
  return tag
}

export function releaseDigest(manifest: string, name: string): string {
  // The release builder writes bare filenames. The opencomms/ prefix appears
  // only in the second, internal manifest inside the Linux tarball.
  const matches = manifest
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/))
    .filter((parts) => parts[1] === name)
  const hash = matches[0]?.[0]
  if (matches.length !== 1 || matches[0]?.length !== 2 || !hash || !/^[0-9a-f]{64}$/i.test(hash))
    throw new Error("SHA256SUMS must contain exactly one valid checksum for " + name + ".")
  return hash.toLowerCase()
}

function extractCandidate(archive: string, candidate: string): void {
  // Never unpack archive-provided paths, permissions or links onto disk.
  const member = "opencomms/opencomms"
  const tar = process.platform === "win32" ? join(process.env.SystemRoot!, "System32", "tar.exe") : "/usr/bin/tar"
  const options = { env: probeEnv(), timeout: 60_000, windowsHide: true }
  const listing = execFileSync(tar, ["-tvzf", archive, "--", member], {
    ...options,
    encoding: "utf8",
    maxBuffer: 16_384,
  }).trim()
  if (!listing.startsWith("-") || /[\r\n]/.test(listing) || !listing.endsWith(" " + member))
    throw new Error("Archive must contain exactly one regular " + member + " file.")
  const bytes = execFileSync(tar, ["-xOzf", archive, "--", member], { ...options, maxBuffer: MAX_DOWNLOAD_BYTES })
  if (!bytes.length || bytes.byteLength > MAX_DOWNLOAD_BYTES) throw new Error("Invalid executable size.")
  writeFileSync(candidate, bytes, { mode: 0o700, flag: "wx", flush: true })
}

function verifyVersion(io: CliIo, file: string, version: string): void {
  const response = io.execFile(file, ["version"])
  if (response.status !== 0 || response.stdout.match(/^opencomms ([^\s]+)/)?.[1] !== version)
    throw new Error("Executable did not report the expected OpenComms version " + version + ".")
}

function validateBinary(file: string): void {
  if (!isAbsolute(file) || basename(file) !== "opencomms" || realpathSync(file) !== resolve(file))
    throw new Error("Refusing to replace a linked or unexpected executable. Use the original installer.")
  const stat = lstatSync(file)
  if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid()))
    throw new Error("Update requires a regular, user-owned standalone executable.")
  if (file === process.execPath && process.platform === "linux") {
    const running = statSync("/proc/self/exe")
    if (running.dev !== stat.dev || running.ino !== stat.ino)
      throw new Error("Executable changed. Restart before updating.")
  }
}

function readReceipt(file: string, current: string, previousHash: string): string | undefined {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return undefined // Standalone portable binaries have no shell installer receipt.
  if (!stat.isFile() || stat.size > 512 || stat.nlink !== 1) throw new Error("Invalid Linux installer receipt.")
  const lines = readFileSync(file, "utf8").split("\n")
  if (
    lines.length !== 5 ||
    lines[0] !== "opencomms-linux-v1" ||
    lines[1] !== current ||
    lines[2] !== previousHash ||
    !/^(?:-|[0-9a-f]{64})$/.test(lines[3] ?? "") ||
    lines[4] !== ""
  ) {
    throw new Error("Linux installer receipt does not match this executable. Inspect the installation first.")
  }
  return lines[3]
}

async function install(io: CliIo, binPath: string, current: string, tag: string): Promise<void> {
  const dir = dirname(binPath)
  const lock = join(dir, ".opencomms-install.lock")
  try {
    mkdirSync(lock, { mode: 0o700 })
  } catch {
    throw new Error("Cannot acquire " + lock + ". Check permissions and active or interrupted installs.")
  }
  let staging: string | undefined
  let retainBackup = false
  try {
    validateBinary(binPath)
    const previous = lstatSync(binPath)
    const previousHash = await digest(binPath)
    const receipt = join(dir, RECEIPT)
    const unitHash = readReceipt(receipt, current, previousHash)
    verifyVersion(io, binPath, current)
    const version = tag.slice(1)
    const name = "opencomms-linux-" + version + "-x86_64.tar.gz"
    const base = RELEASES_BASE + "/" + tag + "/"
    const expected = releaseDigest(await io.fetchText(base + "SHA256SUMS"), name)
    staging = mkdtempSync(join(dir, ".opencomms-update-"))
    const archive = join(staging, name)
    const candidate = join(staging, "candidate")
    const backup = join(staging, "previous")
    const nextReceipt = join(staging, RECEIPT)
    await io.fetchToFile(base + name, archive)
    if ((await digest(archive)) !== expected)
      throw new Error("Checksum mismatch for " + name + ". Nothing was installed.")
    extractCandidate(archive, candidate)
    const candidateHash = await digest(candidate)
    verifyVersion(io, candidate, version)
    chmodSync(candidate, previous.mode & 0o777)
    if (unitHash)
      writeFileSync(nextReceipt, ["opencomms-linux-v1", version, candidateHash, unitHash, ""].join("\n"), {
        mode: 0o600,
        flag: "wx",
        flush: true,
      })
    validateBinary(binPath)
    if (
      (await digest(candidate)) !== candidateHash ||
      (await digest(binPath)) !== previousHash ||
      readReceipt(receipt, current, previousHash) !== unitHash
    )
      throw new Error("Installation changed during update. Retry after inspection.")
    copyFileSync(binPath, backup, constants.COPYFILE_EXCL)
    if ((await digest(backup)) !== previousHash) throw new Error("Backup verification failed. Nothing was installed.")
    renameSync(candidate, binPath)
    try {
      verifyVersion(io, binPath, version)
      if ((await digest(binPath)) !== candidateHash) throw new Error("Installed executable changed unexpectedly.")
      if (readReceipt(receipt, current, previousHash) !== unitHash)
        throw new Error("Installer receipt changed during validation.")
      if (unitHash) renameSync(nextReceipt, receipt)
    } catch (error) {
      try {
        if (!lstatSync(binPath).isFile() || (await digest(binPath)) !== candidateHash)
          throw new Error("Target changed after replacement. Inspect before restoring.")
        renameSync(backup, binPath)
      } catch (rollbackError) {
        retainBackup = true
        throw new Error(
          (error as Error).message +
            " Rollback failed: " +
            (rollbackError as Error).message +
            " Previous executable retained at " +
            backup,
        )
      }
      throw new Error((error as Error).message + " Previous executable restored.")
    }
  } finally {
    if (staging && !retainBackup) {
      try {
        if (dirname(realpathSync(staging)) === dir && basename(staging).startsWith(".opencomms-update-"))
          rmSync(staging, { recursive: true, force: true })
      } catch {
        process.stderr.write("Inspect temporary update files at " + staging + "\n")
      }
    }
    try {
      rmdirSync(lock)
    } catch {
      process.stderr.write("Inspect installer lock at " + lock + "\n")
    }
  }
}

export async function updateCommand(argv: string[], deps: UpdateDeps): Promise<UpdateResult> {
  const checkOnly = argv.includes("--check")
  const asJson = argv.includes("--json")
  const io = deps.io ?? defaultIo
  const platform = deps.platform ?? process.platform
  const current = deps.currentVersion
  function fail(message: string): UpdateResult {
    return { code: 1, output: asJson ? JSON.stringify({ ok: false, error: message }) : message }
  }
  if (argv.some((arg) => !["--json", "--check"].includes(arg)) || new Set(argv).size !== argv.length)
    return fail("Usage: opencomms update [--check] [--json]")
  if (!VERSION.test(current)) return fail("The current version is not a stable X.Y.Z release.")
  try {
    if (!checkOnly) {
      if (!deps.packaged)
        return fail(
          "In-place updates require the standalone Linux x86_64 executable. " +
            "For registry packages use npm update opencomms locally or npm update -g opencomms for a global install. " +
            "For a tarball, install the reviewed replacement in the same scope. For a source checkout, update and rebuild it.",
        )
      if (platform === "win32")
        return fail(
          "On Windows the .exe installer is for the desktop GUI only. To update the terminal command, " +
            "install the verified opencomms-<version>.tgz from GitHub Releases with npm, then run opencomms tui. " +
            "Use where.exe opencomms to check for older standalone copies on PATH.",
        )
      if (platform !== "linux" || (deps.arch ?? process.arch) !== "x64")
        return fail("In-place update only supports Linux x86_64.")
      validateBinary(deps.execPath)
    }
    const latest = parseTagVersion(await io.fetchText(API_LATEST))
    const upToDate = compareVersions(current, latest) >= 0
    let line = upToDate ? "opencomms is up to date (" + current + ")" : "update available: " + current + " -> " + latest
    const updated = !checkOnly && !upToDate
    if (updated) {
      await install(io, deps.execPath, current, latest)
      line =
        "updated: " +
        current +
        " -> " +
        latest +
        " (" +
        deps.execPath +
        ")\nRunning sessions keep the previous version until restarted."
    }
    return {
      code: 0,
      output: asJson
        ? JSON.stringify({
            ok: true,
            data: { current, latest, up_to_date: upToDate || updated, ...(checkOnly ? {} : { updated }) },
          })
        : line,
    }
  } catch (error) {
    return fail("Update failed: " + (error as Error).message)
  }
}
