#!/usr/bin/env node
/** Inspect the actual npm pack inventory, install it in a clean prefix,
 * then exercise copied adapters and the console outside this checkout. */
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join, sep } from "node:path"
import { fileURLToPath } from "node:url"

const entry = fileURLToPath(import.meta.url)
const root = dirname(dirname(entry))

function verifyManifest(pkg) {
  assert.equal(pkg.name, "opencomms", "Unexpected npm package name.")
  assert.equal(pkg.type, "module", "Expected an ESM npm package.")
  assert.equal(pkg.license, "MIT", "Missing npm package MIT declaration.")
  assert.equal(pkg.bin?.opencomms, "./dist/cli/main.js", "Unexpected npm package command.")
  assert.equal(pkg.main, "./dist/plugin.js", "Unexpected npm package main entry.")
  assert.equal(pkg.exports?.["."]?.import, "./dist/plugin.js", "Unexpected npm package import target.")
}

export function verifyInventory(pack, pkg, sources) {
  verifyManifest(pkg)
  assert.equal(pack.name, pkg.name)
  assert.equal(pack.version, pkg.version)
  assert.equal(pack.filename, "opencomms-" + pkg.version + ".tgz")
  assert.equal(basename(pack.filename), pack.filename)
  const expected = [
    "LICENSE",
    "README.md",
    "package.json",
    "dist/adapters/claude-desktop/manifest.json",
    "dist/plugin.bundled.js",
    ...sources
      .filter((path) => path.endsWith(".ts") && !path.endsWith(".d.ts"))
      .map((path) => "dist/" + path.split(sep).join("/").slice(0, -3) + ".js"),
  ]
  assert.ok(expected.includes("dist/cli/main.js") && expected.includes("dist/plugin.js"))
  assert.equal(pack.entryCount, pack.files.length)
  assert.ok(
    pack.files.every((file) => Number.isSafeInteger(file.size) && file.size > 0),
    "Empty npm package file.",
  )
  const actual = pack.files.map((file) => file.path)
  const missing = expected.filter((path) => !actual.includes(path))
  const extra = actual.filter((path) => !expected.includes(path))
  assert.ok(
    !missing.length && !extra.length && actual.length === expected.length && new Set(actual).size === actual.length,
    "Unexpected npm inventory. Check the source tree and rebuild in a clean checkout. Missing " +
      JSON.stringify(missing) +
      " and extra " +
      JSON.stringify(extra),
  )
}

/** Check the public interfaces from the consumer prefix. Both generated
 * command shims and package-name resolution can fail with intact dist files. */
export function verifyPublicInstall(prefix, version) {
  const root = join(prefix, "node_modules", "opencomms")
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
  verifyManifest(pkg)
  assert.equal(pkg.version, version, "Installed npm package version differs from the build.")
  const windows = process.platform === "win32"
  const shim = join(prefix, "node_modules", ".bin", windows ? "opencomms.cmd" : "opencomms")
  assert.ok(existsSync(shim), "Generated npm command is missing.")
  const env = {
    PATH: dirname(process.execPath),
    HOME: prefix,
    USERPROFILE: prefix,
    OPENCOMMS_NO_SPAWN: "1",
    OPENCOMMS_NO_WIZARD: "1",
    OPENCOMMS_CONFIG_DIR: join(prefix, "config"),
  }
  const options = { cwd: prefix, env, encoding: "utf8", windowsHide: true, timeout: 15000 }
  let command
  if (windows) {
    // .cmd requires cmd.exe. Keep the command fixed and relative so no
    // temporary path is interpolated into shell syntax. Disable AutoRun.
    assert.ok(process.env.SystemRoot && isAbsolute(process.env.SystemRoot), "Missing Windows system root.")
    env.SystemRoot = process.env.SystemRoot
    env.ComSpec = join(env.SystemRoot, "System32", "cmd.exe")
    env.PATHEXT = ".COM;.EXE;.BAT;.CMD"
    command = spawnSync(env.ComSpec, ["/d", "/c", "node_modules\\.bin\\opencomms.cmd", "version"], options)
  } else {
    assert.equal(realpathSync(shim), realpathSync(join(root, "dist", "cli", "main.js")), "Wrong npm command target.")
    command = spawnSync(shim, ["version"], options)
  }
  assert.equal(command.status, 0, "Installed npm command failed. " + (command.error?.message ?? command.stderr))
  assert.equal(command.stdout.match(/^opencomms ([^\s]+)/)?.[1], version, "Unexpected npm command version.")
  const probe = `
    import assert from "node:assert/strict"
    import { realpathSync } from "node:fs"
    import { fileURLToPath } from "node:url"
    import plugin, { OpenCommsPlugin } from "opencomms"
    assert.equal(realpathSync(fileURLToPath(import.meta.resolve("opencomms"))), realpathSync("node_modules/opencomms/dist/plugin.js"))
    assert.equal(typeof plugin, "function")
    assert.equal(plugin, OpenCommsPlugin)
  `
  const loaded = spawnSync(process.execPath, ["--input-type=module", "--eval", probe], options)
  assert.equal(loaded.status, 0, "Installed plugin import failed. " + (loaded.error?.message ?? loaded.stderr))
}

function run(args) {
  assert.ok(!args.length || (args.length === 1 && args[0] === "--online"), "Usage: npm run test:package [-- --online]")
  const npm = process.env.OPENCOMMS_NPM_CLI || process.env.npm_execpath
  assert.ok(
    npm && isAbsolute(npm) && basename(npm) === "npm-cli.js" && existsSync(npm),
    "Run with npm or set OPENCOMMS_NPM_CLI to npm-cli.js.",
  )
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
  const temp = realpathSync.native(tmpdir())
  const dir = mkdtempSync(join(temp, "opencomms-npm-"))
  try {
    const report = JSON.parse(
      execFileSync(process.execPath, [npm, "pack", "--ignore-scripts", "--json", "--pack-destination", dir], {
        cwd: root,
        encoding: "utf8",
        windowsHide: true,
        timeout: 60000,
      }),
    )
    assert.equal(report.length, 1)
    const pack = report[0]
    verifyInventory(pack, pkg, readdirSync(join(root, "src"), { recursive: true }))
    const file = join(dir, pack.filename)
    const bytes = readFileSync(file)
    assert.equal(bytes.length, pack.size)
    assert.equal("sha512-" + createHash("sha512").update(bytes).digest("base64"), pack.integrity)
    console.log(
      "Verified " +
        pack.filename +
        ", " +
        pack.entryCount +
        " files, " +
        bytes.length +
        " bytes, SHA-256 " +
        createHash("sha256").update(bytes).digest("hex"),
    )
    execFileSync(process.execPath, [join(root, "scripts/test-standalone-artifacts.mjs"), file, "--npm", ...args], {
      cwd: root,
      env: { ...process.env, OPENCOMMS_NPM_CLI: npm },
      stdio: "inherit",
      windowsHide: true,
      timeout: 180000,
    })
  } finally {
    assert.equal(dirname(realpathSync.native(dir)), temp)
    rmSync(dir, { force: true, recursive: true, maxRetries: 3 })
  }
}

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  realpathSync.native(process.argv[1]) === realpathSync.native(entry)
)
  run(process.argv.slice(2))
