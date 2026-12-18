#!/usr/bin/env node
/** Build locally with Node SEA. Windows releases require a clean, unsigned image before any independent signing. */
import { execFileSync } from "node:child_process"
import {
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  copyFileSync,
  rmSync,
  mkdtempSync,
  renameSync,
  realpathSync,
  lstatSync,
  readdirSync,
  openSync,
  closeSync,
  readSync,
} from "node:fs"
import { join, dirname, resolve, isAbsolute } from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
/** Enforce the pinned SEA build Node version to avoid incompatible executable blobs. */
function enforceBuildNodePinned() {
  const packageJson = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"))
  const required = packageJson.engines?.buildNode
  if (!required)
    throw new Error("package.json engines.buildNode is missing — SEA builds must be pinned to an exact Node version.")
  if (process.version !== `v${required}`) {
    console.error(`[opencomms-exe] ERROR: SEA builds require Node ${required} exactly.`)
    console.error(`  found:    ${process.version}`)
    console.error(`  required: v${required} (set by package.json engines.buildNode)`)
    console.error(`  fix:      nvm install ${required} && nvm use ${required}, or invoke the pinned binary directly.`)
    process.exit(1)
  }
  console.log(`[opencomms-exe] Node pin OK: ${process.version} (engines.buildNode ${required})`)
}

function run(cmd, args) {
  console.log(`+ ${cmd} ${args.join(" ")}`)
  execFileSync(cmd, args, { cwd: repoRoot, stdio: "inherit", windowsHide: true })
}

/** Windows npm is a .cmd shim Node refuses to spawn — run npm's JS directly. */
function npmRun(script) {
  const candidates = [
    process.env["OPENCOMMS_NPM_CLI"],
    process.env["npm_execpath"],
    join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"),
    join(repoRoot, "node_modules", "npm", "bin", "npm-cli.js"),
  ]
  const npmCli = candidates.find((p) => p && existsSync(p))
  const args = npmCli ? [process.execPath, npmCli, "run", script] : ["npm", "run", script]
  console.log(`+ ${args.join(" ")}`)
  execFileSync(args[0], args.slice(1), { cwd: repoRoot, stdio: "inherit" })
}

// This reads only the PE headers. It does not inspect certificate trust or write any bytes.
export function hasCertificateTable(file) {
  const fd = openSync(file, "r")
  const read = (offset, length) => {
    const bytes = Buffer.alloc(length)
    if (readSync(fd, bytes, 0, length, offset) !== length) throw new Error("Truncated Windows executable header.")
    return bytes
  }
  try {
    const dos = read(0, 64)
    if (dos.readUInt16LE() !== 0x5a4d) throw new Error("Expected a Windows executable.")
    const offset = dos.readUInt32LE(60)
    const pe = read(offset, 24)
    if (pe.readUInt32LE() !== 0x4550) throw new Error("Invalid Windows PE header.")
    const optional = read(offset + 24, pe.readUInt16LE(20))
    const magic = optional.readUInt16LE()
    const directories = magic === 0x20b ? 112 : magic === 0x10b ? 96 : 0
    if (!directories || optional.length < directories + 40 || optional.readUInt32LE(directories - 4) < 5)
      throw new Error("Missing Windows PE certificate directory.")
    // The fifth data directory is a file offset and byte length, even for PE32+.
    return optional.readBigUInt64LE(directories + 32) !== 0n
  } finally {
    closeSync(fd)
  }
}

export function findSignTool(files, arch) {
  const platform = { x64: "x64", ia32: "x86", arm64: "arm64" }[arch]
  if (!files || !isAbsolute(files) || !platform) return
  const kits = join(files, "Windows Kits", "10", "bin")
  if (!existsSync(kits)) return
  const versions = readdirSync(kits)
    .filter((v) => /^10\.0\.\d+\.\d+$/.test(v))
    .sort((a, b) => b.localeCompare(a, "en", { numeric: true }))
  for (const version of versions) {
    const tool = join(kits, version, platform, "signtool.exe")
    if (existsSync(tool) && lstatSync(tool).isFile() && realpathSync.native(tool).toLowerCase() === tool.toLowerCase())
      return tool
  }
}

function prepareExecutable(staged, requireUnsigned) {
  // Always create the copy ourselves, even on a rebuild. Never pass the installed Node binary or the
  // destination selected by the caller to SignTool. Node 22.14's SEA guide specifies remove /s.
  copyFileSync(process.execPath, staged, constants.COPYFILE_EXCL)
  if (process.platform !== "win32" || !hasCertificateTable(staged)) return
  const tool = findSignTool(process.env["ProgramFiles(x86)"] || process.env.ProgramFiles, process.arch)
  if (!tool) {
    const message =
      "Windows SDK SignTool missing. Install the Windows 10 or 11 SDK signing tools to remove the inherited Node signature."
    if (requireUnsigned) throw new Error(message + " Windows release build stopped.")
    console.warn("[opencomms-exe] WARNING: " + message + " Local build only. Do not distribute this build.")
    return
  }
  const stat = lstatSync(staged)
  if (!stat.isFile() || stat.nlink !== 1) throw new Error("Expected an exclusive staged Node copy.")
  run(tool, ["remove", "/s", staged])
  if (hasCertificateTable(staged))
    throw new Error("The staged image still carries a certificate table. Injection cancelled.")
}

function build(outDir, requireUnsigned) {
  enforceBuildNodePinned()
  const exeName = process.platform === "win32" ? "opencomms.exe" : "opencomms"
  mkdirSync(outDir, { recursive: true })
  const output = realpathSync.native(outDir)
  const target = join(output, exeName)
  const readme = join(output, "README.txt")
  for (const file of [target, readme]) {
    const previous = lstatSync(file, { throwIfNoEntry: false })
    if (
      previous &&
      (!previous.isFile() ||
        previous.nlink !== 1 ||
        realpathSync.native(file) === realpathSync.native(process.execPath))
    )
      throw new Error("Choose an output directory without linked artifacts or the running Node binary.")
  }
  const temp = mkdtempSync(join(output, ".opencomms-sea-"))
  const staged = join(temp, exeName)
  try {
    prepareExecutable(staged, requireUnsigned)
    console.log(`[opencomms-exe] output dir: ${outDir}`)

    npmRun("build")

    const bundle = join(repoRoot, "dist", "cli", "cli-bundle.cjs")
    run(process.execPath, [
      join(repoRoot, "scripts", "bundle.mjs"),
      "--entry",
      join(repoRoot, "dist", "cli", "main.js"),
      "--format",
      "cjs",
      "--outfile",
      bundle,
    ])
    if (!existsSync(bundle)) throw new Error("CLI bundle was not produced")

    const config = JSON.parse(readFileSync(join(repoRoot, "sea-config.json"), "utf8"))
    for (const asset of Object.values(config.assets)) {
      if (!existsSync(join(repoRoot, asset))) throw new Error("Missing standalone adapter asset: " + asset)
    }
    const blob = join(temp, "sea-prep.blob")
    const seaConfig = join(temp, "sea-config.json")
    writeFileSync(seaConfig, JSON.stringify({ ...config, output: blob }), { flag: "wx" })
    run(process.execPath, ["--experimental-sea-config", seaConfig])
    if (!existsSync(blob)) throw new Error("SEA blob was not produced")
    const postjectCli = join(repoRoot, "node_modules", "postject", "dist", "cli.js")
    if (!existsSync(postjectCli)) throw new Error("postject not installed — run npm install (it is a devDependency)")
    run(process.execPath, [
      postjectCli,
      staged,
      "NODE_SEA_BLOB",
      blob,
      "--sentinel-fuse",
      "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2",
    ])

    if (process.platform === "win32") {
      if (hasCertificateTable(staged)) {
        if (requireUnsigned)
          throw new Error("Windows release rejected. The SEA image still contains a certificate table.")
        console.warn("[opencomms-exe] WARNING: inherited signature data is invalid after injection. Local use only.")
      } else console.log("[opencomms-exe] Unsigned Windows image. No embedded certificate table.")
    }
    const smokeEnv = { ...process.env }
    delete smokeEnv.OPENCOMMS_VERSION
    const probe = (command) =>
      execFileSync(staged, [command], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 30_000,
        env: smokeEnv,
      })
    const smoke = probe("version")
    if (probe("license").trimEnd() !== readFileSync(join(repoRoot, "LICENSE"), "utf8").trimEnd())
      throw new Error("The embedded OpenComms licence differs from the project notice.")
    const expectedVersion = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")).version
    if (smoke.match(/^opencomms ([^\s]+)/)?.[1] !== expectedVersion) {
      throw new Error(`Executable version mismatch: expected opencomms ${expectedVersion}, received ${smoke.trim()}`)
    }
    console.log(`[opencomms-exe] smoke: ${smoke.trim()}`)

    const stagedReadme = join(temp, "README.txt")
    writeFileSync(
      stagedReadme,
      `opencomms standalone executable (built from source at repo root).\nUsage: ${exeName} help | license | gui [--port N] | session list ...\n`,
      { flag: "wx" },
    )
    renameSync(stagedReadme, readme)
    renameSync(staged, target)
  } finally {
    rmSync(temp, { recursive: true, force: true, maxRetries: 3 })
  }
  console.log(`[opencomms-exe] done: ${target}`)
}

const entry = process.argv[1]
if (entry && existsSync(entry) && realpathSync.native(entry) === realpathSync.native(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2)
  const out = args[0] === "--out" ? args.splice(0, 2)[1] : "dist-opencomms"
  if (!out || out.startsWith("--") || args.length > 1 || (args.length && args[0] !== "--require-unsigned"))
    throw new Error("Usage: node scripts/build-exe.mjs [--out dir] [--require-unsigned]")
  build(resolve(repoRoot, out), args.includes("--require-unsigned"))
}
