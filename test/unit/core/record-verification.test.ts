import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

function checkout(start: string): string {
  for (let path = start; path !== dirname(path); path = dirname(path)) {
    if (existsSync(join(path, "scripts", "record-verification.mjs"))) return path
  }
  throw new Error("Missing inventory script.")
}
const repo = checkout(dirname(fileURLToPath(import.meta.url)))
const { recordInventory } = await import(pathToFileURL(join(repo, "scripts", "record-verification.mjs")).href)
const output = ".verification/candidate-1.json"
const args = ["--out", output, "--artifact", "linux-cli"]
const revision = "a".repeat(40)
const hash = (value: Buffer | string) => createHash("sha256").update(value).digest("hex")
const blobs = {
  ".github/workflows/publish-release.yml": Buffer.from("name: fixture\n"),
  LICENSE: Buffer.from("project notice\n"),
  "README.md": Buffer.from("contents\n"),
  "assets/opencomms.ico": Buffer.from([0, 13, 10, 255]),
  "package.json": Buffer.from('{"name":"opencomms","version":"1.6.0"}\n'),
  "scripts/record-verification.mjs": Buffer.from("// fixture\n"),
  "sea-config.json": Buffer.from("{}\n"),
}

// Realistic binary Git plumbing frames without initializing or mutating a checkout.
// The test archive can also run on build workers with no .git directory.
function source(root: string, override?: (command: string, data: Buffer) => Buffer) {
  const objects = Object.entries(blobs).map(([path, bytes]) => ({
    path,
    bytes,
    oid: createHash("sha1")
      .update("blob " + bytes.length + "\0")
      .update(bytes)
      .digest("hex"),
  }))
  const commands: Record<string, Buffer> = {
    "rev-parse": Buffer.from(root + "\n" + revision + "\n"),
    diff: Buffer.alloc(0),
    "ls-files": Buffer.alloc(0),
    "ls-tree": Buffer.from(objects.map(({ path, oid }) => "100644 blob " + oid + "\t" + path + "\0").join("")),
    "cat-file": Buffer.concat(
      objects.flatMap(({ oid, bytes }) => [
        Buffer.from(oid + " blob " + bytes.length + "\n"),
        bytes,
        Buffer.from("\n"),
      ]),
    ),
  }
  return (cwd: string, command: string[], input?: string) => {
    assert.equal(cwd, root)
    const key = command[0]!
    const data = commands[key]
    assert.ok(data, "Unexpected Git command " + key)
    if (key === "cat-file") assert.equal(input, objects.map(({ oid }) => oid + "\n").join(""))
    if (key === "ls-tree") {
      for (const path of [
        "src",
        "scripts",
        "LICENSE",
        "README.md",
        "sea-config.json",
        ".gitattributes",
        ".github/workflows",
        "docs/releases",
      ])
        assert.ok(command.includes(path))
    }
    const phase = command.includes("--others")
      ? "untracked"
      : key === "diff" && command.includes("--cached")
        ? "staged"
        : key
    return override?.(phase, data) ?? data
  }
}

function fixture(t: TestContext) {
  const base = join(repo, "test", "output")
  mkdirSync(base, { recursive: true })
  const root = mkdtempSync(join(realpathSync.native(base), "inventory-"))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const dist = join(root, "dist-release")
  mkdirSync(dist)
  writeFileSync(join(dist, "opencomms"), "local CLI")
  writeFileSync(join(dist, "SHA256SUMS"), "must survive")
  return root
}

test("inventory binds explicit filenames to digests, separates source, trust and test claims, and preserves existing files", (t) => {
  const root = fixture(t)
  const dist = join(root, "dist-release")
  mkdirSync(join(root, ".verification"))
  writeFileSync(join(root, ".verification", "source-manifest.json"), "previous report")
  mkdirSync(join(root, "test", "output"), { recursive: true })
  writeFileSync(join(root, "test", "output", "local-only.txt"), "local scratch")
  writeFileSync(join(root, "validation-unit-final.log"), "# tests 42\n# pass 42\n")
  writeFileSync(join(dist, "unrequested.tgz"), "private")
  // Inert PE headers, one with a nonzero certificate-directory field.
  const pe = Buffer.alloc(64 + 24 + 112 + 128)
  pe.write("MZ", 0)
  pe.writeUInt32LE(64, 60)
  pe.write("PE", 64)
  pe.writeUInt16LE(112 + 128, 64 + 20)
  pe.writeUInt16LE(0x20b, 64 + 24)
  pe.writeUInt32LE(16, 64 + 24 + 112 - 4)
  writeFileSync(join(dist, "opencomms.exe"), pe)
  writeFileSync(join(dist, "OpenComms-Setup-1.6.0.exe"), pe)
  pe.writeUInt32LE(1, 64 + 24 + 112 + 32)
  writeFileSync(join(dist, "OpenComms-GUI-Setup-1.6.0.exe"), pe)
  writeFileSync(join(dist, "opencomms-linux-1.6.0-x86_64.tar.gz"), "tar")
  writeFileSync(join(dist, "opencomms-1.6.0.tgz"), "package")
  writeFileSync(join(dist, "OpenComms Tauri Desktop GUI_1.6.0_amd64.deb"), "deb")
  writeFileSync(join(dist, "opencomms-desktop-1.6.0.mcpb"), "extension")
  const kinds = [
    "linux-desktop",
    "desktop-extension",
    "windows-installer",
    "windows-desktop",
    "npm-package",
    "linux-tar",
    "windows-cli",
  ]
  const call = [...args, ...kinds.flatMap((kind) => ["--artifact", kind])]
  recordInventory(root, call, source(root))
  const text = readFileSync(join(root, output), "utf8")
  const report = JSON.parse(text)
  assert.equal(report.git_revision, revision)
  assert.equal(report.package_version, "1.6.0")
  assert.equal(report.inventory_signature, "unsigned")
  assert.equal(report.artifact_signature_verification, "not_performed")
  assert.equal(report.artifact_source_linkage, "unverified")
  assert.equal(report.test_evidence, "not_collected")
  assert.deepEqual(
    report.source.files,
    Object.entries(blobs).map(([path, bytes]) => ({ path, mode: "100644", sha256: hash(bytes) })),
  )
  assert.equal(report.source.sha256, hash(JSON.stringify(report.source.files)))
  assert.deepEqual(
    report.artifacts.map((f: { kind: string }) => f.kind),
    ["linux-cli", ...kinds].sort(),
  )
  for (const item of report.artifacts) {
    const payload = readFileSync(join(root, item.path))
    assert.equal(item.sha256, hash(payload))
    assert.equal(item.bytes, payload.length)
    assert.equal(item.pe_certificate_table, item.kind.startsWith("windows-") ? item.kind === "windows-desktop" : null)
  }
  for (const value of [
    root,
    JSON.stringify(root).slice(1, -1),
    "local-only",
    "local scratch",
    "validation-unit",
    "unrequested",
    "previous report",
  ])
    assert.ok(!text.includes(value))
  assert.equal(readFileSync(join(dist, "SHA256SUMS"), "utf8"), "must survive")
  assert.equal(readFileSync(join(root, ".verification", "source-manifest.json"), "utf8"), "previous report")
  assert.throws(() => recordInventory(root, call, source(root)), /Existing output preserved/)
  assert.equal(readFileSync(join(root, output), "utf8"), text)
  assert.deepEqual(readdirSync(join(root, ".verification")).sort(), ["candidate-1.json", "source-manifest.json"])
})

test("inventory refuses redirected paths, unknown or repeated artifact selections and missing versioned outputs", (t) => {
  const root = fixture(t)
  for (const invalid of [
    [],
    args.slice(0, 2),
    [...args, "--artifact", "linux-cli"],
    [...args, "--artifact", "constructor"],
    [...args, "--artifact", "../private"],
    ...[
      ".verification/../release.json",
      ".VERIFICATION/other.json",
      ".verification/aux.json",
      join(root, output),
      "candidate.json",
    ].map((name) => ["--out", name, ...args.slice(2)]),
  ]) {
    assert.throws(() => recordInventory(root, invalid, source(root)), /Usage/)
  }
  writeFileSync(join(root, "dist-release", "opencomms-1.5.0.tgz"), "wrong version")
  assert.throws(() => recordInventory(root, [...args, "--artifact", "npm-package"], source(root)), /ENOENT|missing/i)
  const escaped = join(root, "unrelated")
  mkdirSync(escaped)
  symlinkSync(escaped, join(root, ".verification"), process.platform === "win32" ? "junction" : "dir")
  assert.throws(() => recordInventory(root, args, source(root)), /direct local/)
  assert.deepEqual(readdirSync(escaped), [])
})

test("inventory refuses a linked or empty artifact without leaving an output", (t) => {
  const root = fixture(t)
  const path = join(root, "dist-release", "opencomms")
  writeFileSync(path, "")
  assert.throws(() => recordInventory(root, args, source(root)), /nonempty/)
  writeFileSync(path, "CLI")
  linkSync(path, join(root, "duplicate"))
  assert.throws(() => recordInventory(root, args, source(root)), /unlinked/)
  assert.equal(existsSync(join(root, output)), false)
})

test("no inventory on dirty, ignored, incomplete or moving source snapshots", (t) => {
  const root = fixture(t)
  let checked = false
  for (const [command, error] of [
    ["diff", /clean checkout/],
    ["staged", /clean checkout/],
    ["untracked", /clean checkout/],
    ["ls-files", /ignored/],
    ["cat-file", /Truncated/],
    ["rev-parse", /revision changed/],
  ] as const) {
    const git = source(root, (key, data) => {
      if (key !== command) return data
      if (key === "cat-file") return data.subarray(0, -1)
      if (key === "rev-parse") {
        if (checked) return Buffer.from(root + "\n" + "b".repeat(40) + "\n")
        checked = true
        return data
      }
      return Buffer.from("private-input\0")
    })
    assert.throws(() => recordInventory(root, args, git), error)
    assert.equal(existsSync(join(root, output)), false)
  }
  const corrupt = source(root, (key, data) => {
    if (key === "cat-file") data[data.length - 2] = 0
    return data
  })
  assert.throws(() => recordInventory(root, args, corrupt), /content does not match/)
  assert.equal(existsSync(join(root, output)), false)
})
