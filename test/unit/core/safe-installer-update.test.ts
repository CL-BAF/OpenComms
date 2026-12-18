import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { test, type TestContext } from "node:test"
import { sha256Hex, updateCommand } from "../../../src/cli/update.js"

const release = "1.6.0"
const current = "1.5.0"
const asset = "opencomms-linux-" + release + "-x86_64.tar.gz"
const releaseBase = "https://github.com/CL-BAF/OpenComms/releases/download/v" + release + "/"
const api = "https://api.github.com/repos/CL-BAF/OpenComms/releases/latest"
const deps = { currentVersion: current, platform: "linux" as const, arch: "x64" as const, packaged: true }

test("unsupported updates and unknown flags fail before network or executable access", async () => {
  let calls = 0
  function unexpected(): never {
    calls++
    throw new Error("Unexpected I/O")
  }
  const io = { fetchText: unexpected, fetchToFile: unexpected, execFile: unexpected }
  for (const option of [
    { packaged: false },
    { platform: "win32" as const },
    { platform: "darwin" as const },
    { arch: "arm64" as const },
  ]) {
    const result = await updateCommand(["--json"], { ...deps, ...option, io, execPath: process.execPath })
    assert.equal(result.code, 1)
    assert.equal(JSON.parse(result.output).ok, false)
  }
  assert.equal((await updateCommand(["--chek"], { ...deps, io, execPath: process.execPath })).code, 1)
  assert.equal(calls, 0)
})

test("check is metadata-only, validates JSON and reports version ordering", async () => {
  const io = {
    async fetchText(url: string) {
      assert.equal(url, api)
      return JSON.stringify({ tag_name: "v" + release })
    },
    async fetchToFile() {
      throw new Error("unexpected download")
    },
    execFile(): never {
      throw new Error("unexpected probe")
    },
  }
  const check = (version: string) =>
    updateCommand(["--check", "--json"], { ...deps, io, currentVersion: version, execPath: "missing", packaged: false })
  for (const version of [current, release, "10.0.1"]) {
    const result = await check(version)
    assert.equal(result.code, 0)
    assert.deepEqual(JSON.parse(result.output).data, {
      current: version,
      latest: "v" + release,
      up_to_date: version !== current,
    })
  }
  for (const invalid of [
    '"tag_name":"v9.0.0"',
    '{"tag_name":"v9.0.0/../file"}',
    '{"tag_name":"v09.0.0"}',
    '{"nested":{"tag_name":"v9.0.0"}}',
  ]) {
    io.fetchText = async () => invalid
    assert.equal((await check(current)).code, 1)
  }
})

function fixture(t: TestContext) {
  const temp = realpathSync(tmpdir())
  const root = mkdtempSync(join(temp, "opencomms-updater-"))
  t.after(() => {
    assert.equal(dirname(realpathSync(root)), temp)
    assert.ok(basename(root).startsWith("opencomms-updater-"))
    rmSync(root, { recursive: true, force: true })
  })
  const dir = join(root, "bin")
  const bin = join(dir, "opencomms")
  const receipt = join(dir, ".opencomms-install")
  const archive = join(root, asset)
  const payload = join(root, "opencomms")
  mkdirSync(payload)
  mkdirSync(dir)
  const makeReceipt = (version: string) =>
    ["opencomms-linux-v1", version, sha256Hex(Buffer.from(version)), "a".repeat(64), ""].join("\n")
  writeFileSync(bin, current, { mode: 0o755 })
  writeFileSync(receipt, makeReceipt(current))
  writeFileSync(join(payload, "opencomms"), release)
  const tar = process.platform === "win32" ? join(process.env.SystemRoot!, "System32", "tar.exe") : "tar"
  execFileSync(tar, ["-czf", archive, "-C", root, "opencomms"], { windowsHide: true })
  const data = readFileSync(archive)
  const hash = sha256Hex(data)
  const state = {
    manifest: hash + "  " + asset + "\n" + "a".repeat(64) + "  opencomms.exe\n",
    data,
    probes: [] as string[],
    requests: [] as string[],
    postInstall: () => release as string,
    beforeDownload: () => {},
  }
  const io = {
    async fetchText(url: string) {
      state.requests.push(url)
      if (url === api) return JSON.stringify({ tag_name: "v" + release })
      assert.equal(url, releaseBase + "SHA256SUMS")
      return state.manifest
    },
    async fetchToFile(url: string, path: string) {
      state.requests.push(url)
      assert.equal(url, releaseBase + asset)
      state.beforeDownload()
      writeFileSync(path, state.data)
    },
    execFile(path: string, args: string[]) {
      assert.deepEqual(args, ["version"])
      state.probes.push(path)
      const value = readFileSync(path, "utf8")
      const version = path === bin && value === release ? state.postInstall() : value
      return { status: 0, stdout: "opencomms " + version + " (state schema v2)\n" }
    },
  }
  const run = () => updateCommand(["--json"], { ...deps, io, execPath: bin })
  function verify(version: string) {
    assert.equal(readFileSync(bin, "utf8"), version)
    assert.equal(readFileSync(receipt, "utf8"), makeReceipt(version))
    assert.deepEqual(readdirSync(dir).sort(), [".opencomms-install", "opencomms"])
  }
  return { state, hash, run, root, bin, dir, receipt, verify }
}

test("updater accepts release-builder filenames, probes the exact version and carries forward service ownership", async (t) => {
  const { run, state, verify } = fixture(t)
  const result = await run()
  assert.equal(result.code, 0, result.output)
  assert.equal(JSON.parse(result.output).data.updated, true)
  assert.deepEqual(state.requests, [api, releaseBase + "SHA256SUMS", releaseBase + asset])
  assert.equal(state.probes.length, 3)
  verify(release)
})

test("updater refuses duplicate, malformed, prefixed, missing and incorrect checksum entries", async (t) => {
  const { state, run, hash, verify } = fixture(t)
  for (const manifest of [
    state.manifest + state.manifest,
    hash + "  " + asset + "  extra",
    hash + "  opencomms/" + asset,
    "bad  " + asset,
    "",
    "0".repeat(64) + "  " + asset,
  ]) {
    state.manifest = manifest
    const result = await run()
    assert.equal(result.code, 1)
    assert.match(result.output, /checksum/i)
    verify(current)
  }
})

test("failed post-install probe rolls back atomically and preserves the receipt", async (t) => {
  const { state, run, verify } = fixture(t)
  state.postInstall = () => release + "-wrong"
  const result = await run()
  assert.equal(result.code, 1)
  assert.match(result.output, /Previous executable restored/)
  verify(current)
})

test("a changed target retains its verified backup without an inaccurate rollback claim", async (t) => {
  const { bin, state, run, dir, root } = fixture(t)
  state.postInstall = () => {
    renameSync(bin, join(root, "moved"))
    writeFileSync(bin, "another process")
    return "unexpected"
  }
  const result = await run()
  assert.equal(result.code, 1)
  assert.match(result.output, /Rollback failed/)
  assert.doesNotMatch(result.output, /restored/)
  assert.equal(readFileSync(bin, "utf8"), "another process")
  const stage = readdirSync(dir).find((name) => name.startsWith(".opencomms-update-"))
  assert.ok(stage)
  assert.equal(readFileSync(join(dir, stage, "previous"), "utf8"), current)
})

test("updater respects a competing installer and refuses changed binaries and mismatched receipts", async (t) => {
  const { state, run, dir, bin, receipt } = fixture(t)
  const lock = join(dir, ".opencomms-install.lock")
  mkdirSync(lock)
  assert.match((await run()).output, /Cannot acquire/)
  assert.ok(existsSync(lock))
  const valid = readFileSync(receipt)
  renameSync(lock, join(dir, "renamed-lock"))
  writeFileSync(receipt, "invalid")
  assert.match((await run()).output, /receipt/)
  assert.equal(state.probes.length, 0)
  writeFileSync(receipt, valid)
  state.beforeDownload = () => writeFileSync(bin, "concurrent change")
  assert.match((await run()).output, /changed during update/)
  assert.equal(readFileSync(bin, "utf8"), "concurrent change")
})
