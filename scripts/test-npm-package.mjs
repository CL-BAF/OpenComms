#!/usr/bin/env node
/** Inspect the actual npm pack inventory, install it in a clean prefix,
 * then exercise copied adapters and the console outside this checkout. */
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { declarations, entries } from "./build-sdk.mjs"
import { documentationLinks } from "./release-downloads.mjs"
import { tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join, posix, sep } from "node:path"
import { fileURLToPath } from "node:url"

const entry = fileURLToPath(import.meta.url)
const root = dirname(dirname(entry))

// Keep this allowlist independent from package.json. Packaging must fail if
// npm omits an operator guide or includes unrelated development material.
const guides = [
  "desktop/README.md",
  "docs/CAPABILITIES.md",
  "docs/CHATGPT.md",
  "docs/CLAUDE_CODE.md",
  "docs/CLAUDE_DESKTOP.md",
  "docs/CLI.md",
  "docs/CODEX.md",
  "docs/GUI.md",
  "docs/INSTALLATION.md",
  "docs/INTEGRATION_VERIFICATION.md",
  "docs/LINKED_PUSH.md",
  "docs/MCP_PROFILES.md",
  "docs/MIGRATION.md",
  "docs/NETWORK_ADAPTERS.md",
  "docs/NETWORK_API.md",
  "docs/NETWORK_SETUP.md",
  "docs/ONBOARDING.md",
  "docs/OPENCODE.md",
  "docs/RUNTIME.md",
  "docs/SECURITY.md",
  "docs/TASK_EXECUTION.md",
  "docs/TUI.md",
  "docs/WINDOWS_RELEASE.md",
  "docs/engineering/v2.1.0/NETWORK_DECISION.md",
  "docs/guides/providers.md",
  "docs/releases/v2.1.0.md",
]
const helpFiles = ["README.md", ...guides]
const localLinks = new Set(["LICENSE", "package.json", ...helpFiles])

export function renderGuide(name, text, version, sources) {
  assert.match(version, /^\d+\.\d+\.\d+$/, "Invalid package version.")
  assert.ok(helpFiles.includes(name), "Unexpected package guide: " + name)
  const body = documentationLinks(text, posix.dirname(name), "v" + version, localLinks, sources)
  if (name !== "README.md") return body
  const note =
    "> This package includes the operator guides for offline use. Links to source files and engineering records " +
    "point to the matching release tag and may be unavailable before publication."
  return body.replace(/^(# OpenComms)(\r?\n)/, (_, title, eol) => title + eol + eol + note + eol)
}

/** The working tree may contain untracked guides, links or differently cased
 * filenames. Only regular blobs in the selected commit can back a release. */
export function verifyGuideTree(tree, version) {
  const files = new Set()
  for (const record of tree.split("\0")) {
    const file = /^100(?:644|755) blob [0-9a-f]{40}\t(.+)$/s.exec(record)?.[1]
    if (file) files.add(file)
  }
  const sources = new Set()
  for (const name of helpFiles) renderGuide(name, readFileSync(join(root, name), "utf8"), version, sources)
  const missing = [...helpFiles, ...sources].filter((name) => !files.has(name))
  assert.ok(!missing.length, "Release commit lacks regular files for the guides: " + missing.join(", "))
  return sources.size
}

function checkGuideCommit(commit) {
  assert.match(commit, /^[0-9a-f]{40}$/, "Expected a full reviewed commit SHA.")
  const tree = execFileSync("git", ["ls-tree", "-rz", "--full-tree", commit, "--"], {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
    timeout: 30000,
  })
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
  const count = verifyGuideTree(tree, version)
  console.log("Verified " + helpFiles.length + " guides and " + count + " source files at " + commit)
}

export function verifyInstalledGuides(installed, version) {
  for (const name of helpFiles) {
    const target = join(installed, name)
    const source = readFileSync(join(root, name), "utf8")
    const expected = renderGuide(name, source, version)
    assert.ok(
      lstatSync(target, { throwIfNoEntry: false })?.isFile() && readFileSync(target, "utf8") === expected,
      "Missing or stale installed guide: " + name,
    )
  }
}

/** Copy only the verified npm inventory. Never edit the checkout to prepare
 * distribution links, even temporarily. */
function stagePackage(dir, pack) {
  const base = realpathSync.native(root)
  const staged = join(dir, "package")
  mkdirSync(staged)
  for (const { path, size } of pack.files) {
    const from = join(base, path)
    const to = join(staged, path)
    const stat = lstatSync(from)
    assert.ok(stat.isFile() && realpathSync.native(from) === from, "Linked package input: " + path)
    const data = readFileSync(from)
    assert.equal(data.length, size, "Package input changed: " + path)
    let content = data
    if (path.endsWith(".md")) content = renderGuide(path, data.toString("utf8"), pack.version)
    if (path === "package.json") {
      // The guard belongs to the checkout. Its script is absent from the installed package.
      const manifest = JSON.parse(data.toString("utf8"))
      delete manifest.scripts.prepack
      content = JSON.stringify(manifest, null, 2) + "\n"
    }
    mkdirSync(dirname(to), { recursive: true })
    writeFileSync(to, content, { flag: "wx", mode: stat.mode & 0o777 })
  }
  return staged
}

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
  const sdk = sources.includes("api.ts")
  if (sdk)
    for (const [name, target] of Object.entries(entries)) {
      assert.deepEqual(
        pkg.exports?.[name],
        { types: "./dist/" + target + ".d.ts", import: "./dist/" + target + ".js" },
        "Unexpected npm package export " + name,
      )
    }
  assert.equal(pack.name, pkg.name)
  assert.equal(pack.version, pkg.version)
  assert.equal(pack.filename, "opencomms-" + pkg.version + ".tgz")
  assert.equal(basename(pack.filename), pack.filename)
  const expected = [
    "LICENSE",
    "README.md",
    "package.json",
    "dist/adapter-checksums.json",
    "dist/adapters/claude-desktop/manifest.json",
    "dist/plugin.bundled.js",
    ...(sdk ? guides : []),
    ...(sdk ? declarations.map((path) => "dist/" + path + ".d.ts") : []),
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
  assert.equal(pkg.scripts?.prepack, undefined, "The checkout pack guard leaked into the installed package.")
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
  if (windows) {
    // .cmd requires cmd.exe. Keep the command fixed and relative so no
    // temporary path is interpolated into shell syntax. Disable AutoRun.
    assert.ok(process.env.SystemRoot && isAbsolute(process.env.SystemRoot), "Missing Windows system root.")
    env.SystemRoot = process.env.SystemRoot
    env.ComSpec = join(env.SystemRoot, "System32", "cmd.exe")
    env.PATHEXT = ".COM;.EXE;.BAT;.CMD"
  } else {
    assert.equal(realpathSync(shim), realpathSync(join(root, "dist", "cli", "main.js")), "Wrong npm command target.")
  }
  const runCommand = (...args) =>
    windows
      ? spawnSync(env.ComSpec, ["/d", "/c", "node_modules\\.bin\\opencomms.cmd", ...args], options)
      : spawnSync(shim, args, options)
  const command = runCommand("version")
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
  if (pkg.exports?.["./api"]) {
    const help = runCommand("tui", "--help")
    assert.equal(help.status, 0, "Installed terminal help failed. " + (help.error?.message ?? help.stderr))
    assert.match(help.stdout, /opencomms tui --network/)
    assert.match(help.stdout, /opencomms tui --providers/)
    const guiHelp = runCommand("gui", "--help")
    assert.equal(guiHelp.status, 0, "Installed GUI help failed. " + (guiHelp.error?.message ?? guiHelp.stderr))
    assert.match(guiHelp.stdout, /opencomms gui --network/)
    assert.match(guiHelp.stdout, /opencomms gui --providers/)
    assert.match(guiHelp.stdout, /Windows GUI installer/)
    const redirected = runCommand("tui", "--network")
    assert.equal(redirected.status, 2, "The terminal must refuse redirected input.")
    assert.match(redirected.stderr, /needs an interactive terminal/)
    verifyInstalledGuides(root, version)
    verifyInstalledSdk(prefix, options)
  }
}

function verifyInstalledSdk(prefix, options) {
  const probe = `
    import assert from "node:assert/strict"
    import * as api from "opencomms/api"
    import { OpenCommsOperator } from "opencomms/operator"
    import { openAiCompatibleModel } from "opencomms/model"
    assert.equal(api.API_VERSION, 1)
    assert.equal(typeof api.OpenCommsClient, "function")
    assert.equal(typeof api.createNetworkAdapter, "function")
    assert.equal(typeof openAiCompatibleModel, "function")
    assert.equal(api.OpenCommsOperator, undefined)
    assert.equal(api.openAiCompatibleModel, undefined)
    assert.equal(api.AGENT_METHODS["node.init"], undefined)
    const local=new OpenCommsOperator()
    assert.equal((await local.call("node.status")).initialized,false)
    await local.close()
  `
  const loaded = spawnSync(process.execPath, ["--input-type=module", "--eval", probe], options)
  assert.equal(loaded.status, 0, "Installed SDK import failed. " + (loaded.error?.message ?? loaded.stderr))
  const source = join(prefix, "verify-opencomms.mts")
  writeFileSync(
    source,
    `
    import { OpenCommsClient, createNetworkAdapter, operationId, type NetworkMessage } from "opencomms/api"
    import { OpenCommsOperator } from "opencomms/operator"
    import { openAiCompatibleModel } from "opencomms/model"
    declare const credential:string
    const client=new OpenCommsClient({credential})
    const adapter=createNetworkAdapter(client,{confirm:preview=>preview.action==="send"})
    const model=openAiCompatibleModel({model:"demo",base_url:"http://127.0.0.1:8888/v1"})
    const id:string=(await client.call("identity.get")).agent
    const inbox:NetworkMessage[]=(await client.call("messages.inbox")).items
    const sent=await client.call("messages.send",{channel:"a/b",to:"reader",text:"example",operation_id:operationId()})
    const ids:string[]=sent.ids
    const owner=new OpenCommsOperator()
    await owner.call("agents.register",{agent:"reader",confirm:true})
    const history=await owner.call("node.audit",{filter:"events",limit:20})
    const curs:number|null=history.next_before
    const ordinals:number[]=history.items.map(entry=>entry.ordinal)
    // @ts-expect-error operator history stays on the operator API
    await client.call("node.audit",{})
    // @ts-expect-error operator control is unavailable to an agent
    await client.call("node.init",{name:"one",confirm:true})
    // @ts-expect-error no message admission without an explicit recipient and operation ID
    await client.call("messages.send",{channel:"a/b",text:"example"})
    // @ts-expect-error mandatory approval cannot be omitted
    await owner.call("agents.register",{agent:"reader"})
    // @ts-expect-error replies are typed
    const result:number=sent.duplicate
    // @ts-expect-error presence has a required argument
    await client.call("presence.set")
  `,
    { flag: "wx" },
  )
  const typecheck = spawnSync(
    process.execPath,
    [
      join(root, "node_modules", "typescript", "bin", "tsc"),
      "--noEmit",
      "--strict",
      "--target",
      "ES2022",
      "--module",
      "NodeNext",
      source,
    ],
    { ...options, timeout: 45000 },
  )
  assert.equal(
    typecheck.status,
    0,
    "Installed TypeScript consumer failed. " + (typecheck.error?.message ?? typecheck.stdout + typecheck.stderr),
  )
}

/** Retain only the archive whose bytes were tested in the disposable installation. */
export function retainTerminalPackage(out, version, bytes, integrity) {
  assert.match(version, /^\d+\.\d+\.\d+$/, "Invalid release version.")
  assert.ok(
    Buffer.isBuffer(bytes) && bytes.length > 3 && bytes.subarray(0, 3).equals(Buffer.from([31, 139, 8])),
    "Expected a gzip archive.",
  )
  assert.equal(
    "sha512-" + createHash("sha512").update(bytes).digest("base64"),
    integrity,
    "Package integrity mismatch.",
  )
  mkdirSync(out, { recursive: true })
  assert.ok(lstatSync(out).isDirectory(), "Choose an unlinked output directory.")
  const file = join(out, "opencomms-" + version + ".tgz")
  const prior = lstatSync(file, { throwIfNoEntry: false })
  if (prior && (!prior.isFile() || prior.nlink !== 1)) throw new Error("Choose an unlinked package destination.")
  const stage = mkdtempSync(join(out, ".opencomms-package-"))
  try {
    const next = join(stage, basename(file))
    writeFileSync(next, bytes, { flag: "wx" })
    assert.ok(readFileSync(next).equals(bytes), "Staged npm archive differs from verified bytes.")
    renameSync(next, file)
    return file
  } finally {
    rmSync(stage, { force: true, recursive: true, maxRetries: 3 })
  }
}

function run(args) {
  if (args.length === 1 && args[0] === "--unstaged") {
    console.error(
      "Run npm run build:terminal and use the verified .tgz in dist-release. Packing the checkout skips guide preparation.",
    )
    process.exitCode = 1
    return
  }
  if (args.length === 2 && args[0] === "--check-source-links") return checkGuideCommit(args[1])
  assert.ok(
    new Set(args).size === args.length &&
      args.every((arg) => ["--online", "--retain", "--windows-linked-recovery"].includes(arg)),
    "Usage: npm run test:package [-- --online --retain --windows-linked-recovery]",
  )
  const windowsRecovery = args.includes("--windows-linked-recovery")
  if (windowsRecovery) assert.equal(process.platform, "win32", "Linked recovery requires a Windows test host.")
  const npm = process.env.OPENCOMMS_NPM_CLI || process.env.npm_execpath
  assert.ok(
    npm && isAbsolute(npm) && basename(npm) === "npm-cli.js" && existsSync(npm),
    "Run with npm or set OPENCOMMS_NPM_CLI to npm-cli.js.",
  )
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
  const temp = realpathSync.native(tmpdir())
  const dir = mkdtempSync(join(temp, "opencomms-npm-"))
  try {
    const sources = readdirSync(join(root, "src"), { recursive: true })
    const inspect = (cwd, ...flags) => {
      const argv = [npm, "pack", "--ignore-scripts", "--json", "--pack-destination", dir, ...flags]
      const report = JSON.parse(
        execFileSync(process.execPath, argv, { cwd, encoding: "utf8", windowsHide: true, timeout: 60000 }),
      )
      assert.equal(report.length, 1)
      verifyInventory(report[0], pkg, sources)
      return report[0]
    }
    const staged = stagePackage(dir, inspect(root, "--dry-run"))
    const pack = inspect(staged)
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
    execFileSync(
      process.execPath,
      [join(root, "scripts/test-standalone-artifacts.mjs"), file, "--npm", ...args.filter((arg) => arg !== "--retain")],
      {
        cwd: root,
        env: { ...process.env, OPENCOMMS_NPM_CLI: npm },
        stdio: "inherit",
        windowsHide: true,
        // The recovery probe compiles two local Rust fixtures and restarts both test listeners.
        timeout: windowsRecovery ? 600000 : 240000,
      },
    )
    if (args.includes("--retain")) {
      assert.ok(readFileSync(file).equals(bytes), "Archive changed during the installed package test.")
      const retained = retainTerminalPackage(join(root, "dist-release"), pkg.version, bytes, pack.integrity)
      console.log("Verified terminal package " + basename(retained) + " for opencomms tui")
    }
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
