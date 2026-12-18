import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  copyFileSync,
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
import { crc32, inflateSync } from "node:zlib"

function repositoryRoot(start: string): string {
  for (let current = start; current !== dirname(current); current = dirname(current)) {
    if (
      existsSync(join(current, "scripts", "make-icon.mjs")) &&
      existsSync(join(current, "desktop", "src-tauri", "tauri.conf.json"))
    )
      return current
  }
  throw new Error("Cannot locate the OpenComms packaging sources.")
}
const root = repositoryRoot(dirname(fileURLToPath(import.meta.url)))
const scripts = join(root, "scripts")
const tauri = join(root, "desktop", "src-tauri")
const license = readFileSync(join(root, "LICENSE"), "utf8").replaceAll("\r\n", "\n")
const builder = await import(pathToFileURL(join(scripts, "build-exe.mjs")).href)
const installer = await import(pathToFileURL(join(scripts, "build-installer.mjs")).href)

function fixture(t: TestContext): string {
  const dir = join(root, "test", "output")
  mkdirSync(dir, { recursive: true })
  const scratch = mkdtempSync(join(realpathSync.native(dir), "release-assets-"))
  t.after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }))
  mkdirSync(join(scratch, "scripts"))
  return scratch
}

function verifyPng(bytes: Buffer, size: number) {
  assert.equal(bytes.toString("hex", 0, 8), "89504e470d0a1a0a")
  let offset = 8
  const chunk = (name: string) => {
    const end = offset + 8 + bytes.readUInt32BE(offset)
    assert.equal(bytes.toString("ascii", offset + 4, offset + 8), name)
    assert.equal(crc32(bytes.subarray(offset + 4, end)), bytes.readUInt32BE(end))
    const value = bytes.subarray(offset + 8, end)
    offset = end + 4
    return value
  }
  const header = chunk("IHDR")
  assert.equal(header.readUInt32BE(0), size)
  assert.equal(header.readUInt32BE(4), size)
  assert.deepEqual([...header.subarray(8)], [8, 6, 0, 0, 0])
  const stride = size * 4 + 1
  const pixels = inflateSync(chunk("IDAT"), { maxOutputLength: stride * size })
  assert.equal(pixels.length, stride * size)
  assert.equal(chunk("IEND").length, 0)
  assert.equal(offset, bytes.length)
  for (let y = 0; y < size; y++) assert.equal(pixels[y * stride], 0)
  const pixel = (x: number, y: number) =>
    pixels.readUInt32BE(Math.round(y * size) * stride + 1 + Math.round(x * size) * 4)
  assert.equal(pixel(0, 0), 0)
  assert.equal(pixel(0.5, 0.5), 0x1c1c1cff)
  assert.equal(pixel(0.5, 0.23), 0xe8e8e8ff)
  assert.equal(pixel(0.72, 0.76), 0x7fa878ff)
}

test("Linux produces repeatable RGBA icons from the project drawing and leaves the Windows ICO and module intact", (t) => {
  const scratch = fixture(t)
  const generator = join(scratch, "scripts", "make-icon.mjs")
  copyFileSync(join(scripts, "make-icon.mjs"), generator)
  const generate = (...args: string[]) =>
    execFileSync(process.execPath, [generator, ...args], { cwd: scratch, windowsHide: true, timeout: 15000 })
  generate()
  const original = readFileSync(join(root, "assets", "opencomms.ico"))
  assert.deepEqual(readFileSync(join(tauri, "icons", "icon.ico")), original)
  const embedded = join(scratch, "src", "cli", "icon-base64.ts")
  const before = readFileSync(embedded)
  const config = JSON.parse(readFileSync(join(tauri, "tauri.linux.conf.json"), "utf8"))
  assert.deepEqual(config.bundle.targets, ["deb", "appimage"])
  const icons = new Map([
    ["icons/32x32.png", 32],
    ["icons/128x128.png", 128],
    ["icons/128x128@2x.png", 256],
    ["icons/icon.png", 512],
  ])
  assert.deepEqual(config.bundle.icon, [...icons.keys()])
  const png = (file: string) => readFileSync(join(scratch, "desktop", "src-tauri", file))
  generate("--linux")
  const first = [...icons.keys()].map(png)
  for (const [file, size] of icons) verifyPng(png(file), size)
  generate("--linux")
  assert.deepEqual([...icons.keys()].map(png), first)
  assert.deepEqual(readFileSync(join(scratch, "assets", "opencomms.ico")), original)
  assert.deepEqual(readFileSync(embedded), before)
})

function headerFixture(directories = 112) {
  // A header fixture with no certificate data or executable code.
  const header = Buffer.alloc(64 + 24 + directories + 16 * 8)
  header.write("MZ", 0)
  header.writeUInt32LE(64, 60)
  header.write("PE", 64)
  header.writeUInt16LE(directories + 16 * 8, 64 + 20)
  header.writeUInt16LE(directories === 96 ? 0x10b : 0x20b, 64 + 24)
  return header
}

test("Windows release gate rejects malformed headers and treats either nonzero certificate field as present", (t) => {
  const file = join(fixture(t), "header.dat")
  const check = (bytes: Buffer) => {
    writeFileSync(file, bytes)
    return builder.hasCertificateTable(file)
  }
  assert.throws(() => check(Buffer.alloc(0)), /Truncated/)
  assert.throws(() => check(Buffer.alloc(64)), /Windows executable/)
  for (const directories of [96, 112]) {
    const header = headerFixture(directories)
    const start = 64 + 24 + directories
    assert.throws(() => check(header), /certificate directory/)
    header.writeUInt32LE(16, start - 4)
    assert.equal(check(header), false)
    header.writeUInt32LE(1, start + 32)
    assert.equal(check(header), true)
    header.writeUInt32LE(0, start + 32)
    header.writeUInt32LE(1, start + 36)
    assert.equal(check(header), true)
    assert.throws(() => check(header.subarray(0, -1)), /Truncated/)
  }
})

test("installer preflight refuses an inherited certificate field before any SDK verification", (t) => {
  const file = join(fixture(t), "input.dat")
  const header = headerFixture()
  header.writeUInt32LE(16, 64 + 24 + 112 - 4)
  writeFileSync(file, header)
  const expected = createHash("sha256").update(header).digest("hex")
  assert.equal(installer.verifyInstallerInput(file), expected)
  assert.throws(() => installer.verifyInstallerInput(file, expected), /missing its certificate table/)
  header.writeUInt32LE(1, 64 + 24 + 112 + 32)
  writeFileSync(file, header)
  assert.throws(() => installer.verifyInstallerInput(file), /require-unsigned/)
  assert.throws(() => installer.verifyInstallerInput(file, expected), /checksum does not match/)
})

test("installer staging requires a fresh compiler output and leaves the previous one after failure", (t) => {
  const scratch = fixture(t)
  const name = "OpenComms-Setup-1.2.3.exe"
  const old = join(scratch, name)
  writeFileSync(old, "previous")
  const stage = (compile: (dir: string) => void) => installer.stageInstaller(scratch, "1.2.3", compile)
  assert.throws(() => stage(() => {}), /fresh current-version/)
  assert.throws(() => stage((dir) => writeFileSync(join(dir, name), "invalid")), /Truncated/)
  assert.throws(
    () =>
      stage((dir) => {
        writeFileSync(join(dir, name), "interrupted")
        throw new Error("compiler failure")
      }),
    /compiler failure/,
  )
  assert.equal(readFileSync(old, "utf8"), "previous")
  assert.deepEqual(readdirSync(scratch).sort(), [name, "scripts"])
  const inert = headerFixture()
  inert.writeUInt32LE(16, 64 + 24 + 112 - 4)
  assert.equal(
    stage((dir) => writeFileSync(join(dir, name), inert)),
    old,
  )
  assert.deepEqual(readFileSync(old), inert)
  assert.deepEqual(readdirSync(scratch).sort(), [name, "scripts"])
})

test("native and standalone installers include the same project notice without a new release asset", () => {
  const config = JSON.parse(readFileSync(join(tauri, "tauri.conf.json"), "utf8"))
  assert.equal(config.bundle.resources["../../LICENSE"], "LICENSE")
  assert.equal(join(tauri, "../../LICENSE"), join(root, "LICENSE"))
  const source = readFileSync(join(root, "installer", "OpenComms.iss"), "utf8")
  assert.match(source, /^Source: "\.\.\\LICENSE"; DestDir: "\{app\}"; Flags: onlyifdoesntexist\r?$/m)
  assert.match(source, /Notice := AppDir \+ '\\LICENSE';/)
  assert.match(source, /IsLinked\(Notice\)/)
  assert.match(source, /DirExists\(Notice\)/)
  assert.match(source, /GetSHA256OfFile\(Notice\) <> GetSHA256OfFile\(ExpandConstant\('\{tmp\}\\LICENSE'\)\)/)
  assert.match(source, /FileExists\(Launcher\) or FileExists\(Notice\)/)
})

test("Linux payload-only inspection requires the current notice even if a replacement has a matching checksum", (t) => {
  const scratch = fixture(t)
  const root = join(scratch, "extracted")
  const payload = join(root, "opencomms")
  mkdirSync(payload, { recursive: true })
  const manifest = join(payload, "SHA256SUMS")
  const line = (name: string, content: string) => {
    writeFileSync(join(payload, name), content)
    return createHash("sha256").update(content).digest("hex") + "  opencomms/" + name
  }
  const files = ["opencomms", "install.sh", "opencomms.service", "README-linux.txt"].map((name) => line(name, name))
  const inspect = (entries: string[]) => {
    writeFileSync(manifest, entries.join("\r\n") + "\r\n")
    const result = spawnSync(process.execPath, [join(scripts, "test-linux-release.mjs"), "--check-payload", root], {
      cwd: scratch,
      encoding: "utf8",
      timeout: 15000,
      windowsHide: true,
    })
    assert.ifError(result.error)
    assert.match(result.stdout, /Read-only structure and checksum check/)
    return result
  }
  assert.equal(inspect(files).status, 1)
  const wrong = inspect([...files, line("LICENSE", "MIT License\n")])
  assert.equal(wrong.status, 1)
  assert.match(wrong.stderr, /Payload LICENSE differs/)
  const windows = inspect([...files, line("LICENSE", license.replaceAll("\n", "\r\n"))])
  assert.equal(windows.status, 0, windows.stderr)
  const lines = [...files, line("LICENSE", license)]
  const valid = inspect(lines)
  assert.equal(valid.status, 0, valid.stderr)
  assert.match(valid.stdout, /declared SHA-256 values match/)
  assert.equal(inspect(lines.slice(1)).status, 1)
  assert.equal(inspect([...lines.slice(0, -1), lines[0]!]).status, 1)
  assert.equal(inspect(lines.map((line) => line.replace("opencomms/install.sh", "opencomms/../install.sh"))).status, 1)
  writeFileSync(join(payload, "install.sh"), "different")
  assert.equal(inspect(lines).status, 1)
  assert.equal(readFileSync(join(payload, "install.sh"), "utf8"), "different")
})

test("bundling retains the shebang, project and third-party notices while resolving each entrypoint correctly", (t) => {
  const scratch = fixture(t)
  const source = join(scratch, "anchor.mjs")
  writeFileSync(source, '#!/usr/bin/env node\nimport "toml"\nconsole.log(JSON.stringify(import.meta.dirname ?? null))')
  for (const format of ["cjs", "esm"]) {
    const out = join(scratch, format === "cjs" ? "cli.cjs" : "cli.mjs")
    const result = spawnSync(
      process.execPath,
      [join(scripts, "bundle.mjs"), "--entry", source, "--format", format, "--outfile", out],
      { cwd: scratch, encoding: "utf8", windowsHide: true, timeout: 15000 },
    )
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stderr)
    assert.doesNotMatch(result.stderr, /empty-import-meta/)
    const contents = readFileSync(out, "utf8")
    assert.ok(contents.startsWith("#!/usr/bin/env node\n/*!\n" + license.trimEnd() + "\n*/\n"))
    assert.match(contents, /\/\*!\ntoml\n/)
    const anchor = JSON.parse(
      execFileSync(process.execPath, [out], { cwd: scratch, encoding: "utf8", windowsHide: true, timeout: 15000 }),
    )
    assert.equal(anchor, format === "cjs" ? null : scratch)
  }
})

test("SDK discovery requires an absolute versioned Windows Kits directory and matching architecture", (t) => {
  const scratch = fixture(t)
  const path = (version: string) => join(scratch, "Windows Kits", "10", "bin", version, "x64", "signtool.exe")
  for (const version of ["10.0.9000.0", "10.0.26100.0", "10.0.99999.0-dev"]) {
    mkdirSync(dirname(path(version)), { recursive: true })
    writeFileSync(path(version), "")
  }
  assert.equal(builder.findSignTool(scratch, "x64"), path("10.0.26100.0"))
  assert.equal(builder.findSignTool(scratch, "arm64"), undefined)
  assert.equal(builder.findSignTool(".", "x64"), undefined)
  assert.equal(builder.findSignTool(undefined, "x64"), undefined)
})

test("linked executable or README outputs stop a build before copying Node", (t) => {
  const scratch = fixture(t)
  const build = join(scratch, "scripts", "build-exe.mjs")
  copyFileSync(join(scripts, "build-exe.mjs"), build)
  writeFileSync(join(scratch, "package.json"), JSON.stringify({ engines: { buildNode: process.versions.node } }))
  const original = join(scratch, "unrelated")
  writeFileSync(original, "untouched")
  for (const name of ["README.txt", process.platform === "win32" ? "opencomms.exe" : "opencomms"]) {
    const target = join(scratch, name + "-dir")
    mkdirSync(target)
    linkSync(original, join(target, name))
    const result = spawnSync(process.execPath, [build, "--out", target], {
      cwd: scratch,
      env: { ...process.env, "ProgramFiles(x86)": join(scratch, "missing-sdk"), OPENCOMMS_NPM_CLI: original },
      encoding: "utf8",
      windowsHide: true,
      timeout: 15000,
    })
    assert.ifError(result.error)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /without linked artifacts/)
    assert.deepEqual(readdirSync(target), [name])
    assert.equal(readFileSync(original, "utf8"), "untouched")
  }
})

test("a missing Windows SDK stops a signed Node release before compilation and preserves prior artifacts", (t) => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
  if (
    process.platform !== "win32" ||
    process.versions.node !== pkg.engines.buildNode ||
    !builder.hasCertificateTable(process.execPath)
  ) {
    return t.skip("Requires the signed, pinned Windows Node distribution")
  }
  const scratch = fixture(t)
  const target = join(scratch, "dist-release")
  mkdirSync(target)
  writeFileSync(join(target, "opencomms.exe"), "previous output")
  writeFileSync(join(scratch, "package.json"), JSON.stringify(pkg))
  for (const file of ["build-release.mjs", "build-exe.mjs"]) {
    copyFileSync(join(scripts, file), join(scratch, "scripts", file))
  }
  const stop = join(scratch, "stop.cjs")
  writeFileSync(stop, 'throw new Error("Unexpected npm invocation")')
  const result = spawnSync(process.execPath, [join(scratch, "scripts", "build-release.mjs")], {
    cwd: scratch,
    env: { ...process.env, "ProgramFiles(x86)": join(scratch, "missing-sdk"), OPENCOMMS_NPM_CLI: stop },
    encoding: "utf8",
    windowsHide: true,
    timeout: 15000,
  })
  assert.ifError(result.error)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Windows SDK SignTool missing.*Windows release build stopped/)
  assert.doesNotMatch(result.stderr, /Unexpected npm invocation/)
  assert.deepEqual(readdirSync(target), ["opencomms.exe"])
  assert.equal(readFileSync(join(target, "opencomms.exe"), "utf8"), "previous output")
})

const publicPackage = {
  name: "opencomms",
  version: "1.6.0",
  type: "module",
  license: "MIT",
  main: "./dist/plugin.js",
  exports: { ".": { import: "./dist/plugin.js" } },
  bin: { opencomms: "./dist/cli/main.js" },
}

test("the npm package inventory rejects missing, stale, duplicate and unrelated members", async () => {
  const { verifyInventory } = await import(pathToFileURL(join(scripts, "test-npm-package.mjs")).href)
  const paths = [
    "LICENSE",
    "README.md",
    "package.json",
    "dist/adapters/claude-desktop/manifest.json",
    "dist/plugin.bundled.js",
    "dist/cli/main.js",
    "dist/plugin.js",
  ]
  const read = (members: string[], changes: object = {}) =>
    verifyInventory(
      {
        ...publicPackage,
        filename: "opencomms-1.6.0.tgz",
        entryCount: members.length,
        files: members.map((path) => ({ path, size: 1 })),
      },
      { ...publicPackage, ...changes },
      ["cli/main.ts", "plugin.ts", "types.d.ts"],
    )
  read(paths)
  for (const entries of [
    paths.slice(1),
    [...paths, "dist/stale.js"],
    [...paths, ".opencomms/state.json"],
    [...paths, "dist/cli/cli-bundle.cjs"],
    [...paths.slice(0, -1), "LICENSE"],
  ])
    assert.throws(() => read(entries), /Unexpected npm inventory/)
  for (const changes of [
    { bin: { opencomms: "./dist/missing.js" } },
    { bin: undefined },
    { main: "./dist/missing.js" },
    { exports: { ".": { import: "./dist/missing.js" } } },
    { exports: {} },
    { type: "commonjs" },
    { license: undefined },
  ])
    assert.throws(() => read(paths, changes), /npm package/)
})

test("the npm consumer check uses the public executable and bare plugin import", async (t) => {
  const { verifyPublicInstall } = await import(pathToFileURL(join(scripts, "test-npm-package.mjs")).href)
  const install = join(fixture(t), "consumer with spaces")
  const base = join(install, "node_modules", "opencomms")
  const cli = join(base, "dist", "cli", "main.js")
  const plugin = join(base, "dist", "plugin.js")
  const bins = join(install, "node_modules", ".bin")
  mkdirSync(dirname(cli), { recursive: true })
  mkdirSync(bins)
  const manifest = join(base, "package.json")
  writeFileSync(manifest, JSON.stringify(publicPackage))
  writeFileSync(
    cli,
    '#!/usr/bin/env node\nif(process.argv[2] !== "version") process.exit(2)\nconsole.log("opencomms 1.6.0")\n',
    { mode: 0o755 },
  )
  writeFileSync(plugin, "export function OpenCommsPlugin() {}\nexport default OpenCommsPlugin\n")
  const check = () => verifyPublicInstall(install, publicPackage.version)
  assert.throws(check, /npm command/)
  if (process.platform === "win32") {
    writeFileSync(join(bins, "opencomms.cmd"), '@node "node_modules\\opencomms\\dist\\cli\\main.js" %*\r\n')
  } else symlinkSync("../opencomms/dist/cli/main.js", join(bins, "opencomms"))
  // The enclosing checkout is itself named "opencomms". Matching exports
  // from a self-reference must not pass in place of the installed package.
  const consumer = join(install, "package.json")
  writeFileSync(consumer, JSON.stringify({ name: "opencomms", exports: "./self.mjs" }))
  copyFileSync(plugin, join(install, "self.mjs"))
  assert.throws(check, /plugin import/)
  writeFileSync(consumer, JSON.stringify({ name: "isolated-consumer", private: true }))
  check()
  // A working direct script or dist path cannot substitute for either public entry point.
  writeFileSync(manifest, JSON.stringify({ ...publicPackage, bin: {} }))
  assert.throws(check, /npm package/)
  writeFileSync(manifest, JSON.stringify(publicPackage))
  writeFileSync(plugin, "export function OpenCommsPlugin() {}\nexport default function unrelated() {}\n")
  assert.throws(check, /plugin import/)
  writeFileSync(plugin, "export function OpenCommsPlugin() {}\nexport default OpenCommsPlugin\n")
  writeFileSync(cli, '#!/usr/bin/env node\nconsole.log("opencomms 1.5.0")\n')
  assert.throws(check, /npm command/)
  writeFileSync(cli, "#!/usr/bin/env node\nprocess.exit(3)\n")
  assert.throws(check, /npm command/)
})
