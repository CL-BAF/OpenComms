/** Consumer tests for the unsigned, fixed two-entry Desktop archive. */
import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import {
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runCli } from "../../../src/cli/main.js"
import { buildDesktopBundle, DESKTOP_BUNDLE_DIR } from "../../../src/adapters/claude-desktop/package.js"
import { FALLBACK_VERSION } from "../../../src/version-constants.js"

const name = "opencomms-desktop-" + FALLBACK_VERSION + ".mcpb"
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "Desktop pack "))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }))
  const layout = join(dir, DESKTOP_BUNDLE_DIR)
  const archive = join(dir, name)
  const stage = () => {
    const result = buildDesktopBundle({ projectDir: dir })
    assert.equal(result.ok, true, result.warnings.join(" "))
  }
  const pack = () => runCli(["pack", "claude-desktop", "--json", "--project", dir])
  return { dir, layout, archive, stage, pack }
}

const { verifyArchive } = await import(new URL("../../../../scripts/check-desktop-archive.mjs", import.meta.url).href)

test("pack produces a reproducible unsigned local extension without member pins or project data", (t) => {
  const copies = [fixture(t), fixture(t)]
  for (const f of copies) {
    f.stage()
    const before = readFileSync(join(f.layout, "manifest.json"), "utf8")
    const member = "private-fixture-id"
    writeFileSync(join(f.dir, ".env"), member)
    const pin = runCli(["install-member", "--host", "claude-desktop", "--id", member, "--project", f.dir])
    assert.equal(pin.code, 0, pin.output)
    const result = f.pack()
    assert.equal(result.code, 0, result.output)
    const reported = JSON.parse(result.output)
    assert.equal(reported.ok, true)
    assert.equal(reported.file, name)
    assert.equal(reported.signed, false)
    assert.equal(reported.version, FALLBACK_VERSION)
    const bytes = readFileSync(f.archive)
    assert.equal(reported.sha256, createHash("sha256").update(bytes).digest("hex"))
    assert.equal(reported.bytes, bytes.length)
    assert.ok(!result.output.includes(f.dir) && !result.output.includes(member))
    assert.ok(!bytes.includes(member) && !bytes.includes(f.dir))
    verifyArchive(bytes, f.layout)
    assert.equal(readFileSync(join(f.layout, "manifest.json"), "utf8"), before)
    assert.deepEqual(readdirSync(f.layout).sort(), ["manifest.json", "server"])
    assert.equal(lstatSync(f.archive).nlink, 1)
    if (process.platform !== "win32") assert.equal(lstatSync(f.archive).mode & 0o077, 0)
    const again = f.pack()
    assert.equal(again.code, 1)
    assert.match(JSON.parse(again.output).message, /already exists/)
    assert.deepEqual(readFileSync(f.archive), bytes)
  }
  assert.deepEqual(readFileSync(copies[0]!.archive), readFileSync(copies[1]!.archive))
})
test("pack requires the reviewed version and exact layout without overwriting extra or changed files", (t) => {
  for (const mode of ["absent", "missing", "server", "manifest", "extra", "directory", "alias", "existing"]) {
    const f = fixture(t)
    const server = join(f.layout, "server", "main.mjs")
    const manifest = join(f.layout, "manifest.json")
    const privateText = "unrelated fixture data"
    if (mode !== "absent") f.stage()
    if (mode === "missing") unlinkSync(server)
    if (mode === "server") writeFileSync(server, privateText)
    if (mode === "manifest") writeFileSync(manifest, readFileSync(manifest, "utf8") + " ")
    if (mode === "extra") writeFileSync(join(f.layout, "server", ".env"), privateText)
    if (mode === "directory") mkdirSync(join(f.layout, "backup"))
    if (mode === "alias") linkSync(server, join(f.dir, "copy"))
    if (mode === "existing") writeFileSync(f.archive, privateText)
    const files = () =>
      readdirSync(f.dir, { recursive: true, encoding: "utf8" })
        .sort()
        .map((p) => [p, lstatSync(join(f.dir, p)).isFile() ? readFileSync(join(f.dir, p)) : null])
    const before = files()
    const result = f.pack()
    assert.equal(result.code, 1, mode)
    const body = JSON.parse(result.output)
    assert.equal(body.ok, false)
    assert.match(body.message, /preserve|inspect|prepare|existing|exists|review/i)
    assert.ok(!result.output.includes(privateText))
    assert.deepEqual(files(), before, mode)
  }
})
test("pack accepts only its explicit Desktop target and has side-effect-free help", (t) => {
  const f = fixture(t)
  f.stage()
  const before = readdirSync(f.dir)
  for (const args of [
    [],
    ["claude-code"],
    ["claude-desktop", "--output", "anything"],
    ["claude-desktop", "other"],
    ["--json", "--json", "claude-desktop"],
  ]) {
    assert.notEqual(runCli(["pack", ...args, "--project", f.dir]).code, 0)
  }
  const help = runCli(["pack", "--help", "--project", f.dir])
  assert.equal(help.code, 0)
  assert.match(help.output, /pack claude-desktop/)
  assert.deepEqual(readdirSync(f.dir), before)
  const result = runCli(["--project", f.dir, "pack", "claude-desktop"])
  assert.equal(result.code, 0, result.output)
  assert.match(result.output, /unsigned/i)
  assert.ok(result.output.includes(name))
})

test("pack reports an occupied destination while another publisher still holds its temporary link", (t) => {
  const f = fixture(t)
  f.stage()
  const pending = join(f.dir, "peer-publication.tmp")
  writeFileSync(pending, "complete peer bytes")
  linkSync(pending, f.archive)
  const result = f.pack()
  assert.equal(result.code, 1)
  assert.match(JSON.parse(result.output).message, /already exists/)
  assert.equal(readFileSync(f.archive, "utf8"), "complete peer bytes")
  assert.equal(lstatSync(pending).nlink, 2)
})

test("the installed-package check rejects different names, metadata, omitted payloads and appended files", (t) => {
  const f = fixture(t)
  f.stage()
  assert.equal(f.pack().code, 0)
  const data = readFileSync(f.archive)
  const end = data.length - 22
  const central = data.readUInt32LE(end + 16)
  for (const offset of [14, 30, central + 16, central + 30, central + 32, central + 42, central + 46, end + 8]) {
    const altered = Buffer.from(data)
    altered[offset] = altered[offset]! ^ 1
    assert.throws(() => verifyArchive(altered, f.layout))
  }
  assert.throws(() => verifyArchive(Buffer.concat([data, Buffer.from("secret")]), f.layout))
  assert.throws(() => verifyArchive(data.subarray(1), f.layout))
})
