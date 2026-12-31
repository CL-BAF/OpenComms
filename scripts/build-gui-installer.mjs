#!/usr/bin/env node
/** Bundle the offline Tauri console with its matching private coordinator.
 * This produces a local installer for testing. It never installs or publishes it. */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { constants, copyFileSync, existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { stageInstaller, verifyInstallerInput } from "./build-installer.mjs"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const triple = "x86_64-pc-windows-msvc"
const digest = (file) => createHash("sha256").update(readFileSync(file)).digest("hex")

function identity(file) {
  const info = lstatSync(file, { bigint: true, throwIfNoEntry: false })
  if (!info) return
  if (!info.isFile() || info.nlink !== 1n || realpathSync.native(file) !== file)
    throw new Error("Expected an unlinked NSIS installer under the build target.")
  return [info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":")
}

/** Check a fresh NSIS installation before launching any of its programs. */
export function verifyGuiInstallation(dir) {
  const expected = new Set(["opencomms-desktop.exe", "opencomms-coordinator.exe", "LICENSE", "uninstall.exe"])
  const files = readdirSync(dir)
  if (files.length !== expected.size || files.some((file) => !expected.has(file)))
    throw new Error("Unexpected GUI installation contents. The terminal command belongs to the npm package.")
  for (const name of files) {
    const file = join(dir, name)
    const info = lstatSync(file)
    if (!info.isFile() || info.nlink !== 1 || realpathSync.native(file) !== file)
      throw new Error("Expected an unlinked regular file in the GUI installation.")
  }
}

/** Never pick the first *.exe left by another build or a different architecture. */
export function stageGuiInstaller(out, bundle, config, compile) {
  if (typeof config.productName !== "string" || !/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/.test(config.productName))
    throw new Error("Unexpected desktop product name.")
  return stageInstaller(
    out,
    config.version,
    (stage, name) => {
      const file = join(bundle, config.productName + "_" + config.version + "_x64-setup.exe")
      const before = identity(file)
      compile()
      const after = identity(file)
      if (!after || after === before) throw new Error("Expected a fresh Windows x64 GUI installer for this version.")
      const staged = join(stage, name)
      copyFileSync(file, staged, constants.COPYFILE_EXCL)
      if (identity(file) !== after || digest(file) !== digest(staged))
        throw new Error("The NSIS installer changed during staging.")
    },
    "gui",
  )
}

function build() {
  if (process.platform !== "win32" || process.arch !== "x64")
    throw new Error("Build the Windows GUI installer on Windows x64.")
  if (process.argv.length !== 2) throw new Error("Usage: npm run build:gui-installer")
  const out = join(root, "dist-release")
  const desktop = join(root, "desktop")
  const tauri = join(desktop, "src-tauri")
  const config = JSON.parse(readFileSync(join(tauri, "tauri.conf.json"), "utf8"))
  const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version
  if (config.version !== version) throw new Error("Desktop and package versions differ.")
  const cli = join(desktop, "node_modules", "@tauri-apps", "cli", "tauri.js")
  if (!existsSync(cli)) throw new Error("Run npm ci --prefix desktop before building the GUI.")
  const target = join(tauri, "target")
  if (realpathSync.native(out) !== out || (existsSync(target) && realpathSync.native(target) !== target))
    throw new Error("Use project-local build directories without links.")
  const coordinator = join(out, "opencomms.exe")
  const original = verifyInstallerInput(coordinator)
  const bundle = join(target, triple, "release", "bundle", "nsis")
  // Cache installer tools in this build target. Tauri verifies its NSIS tools.
  const settings = JSON.stringify({ bundle: { useLocalToolsDir: true } })
  const result = stageGuiInstaller(out, bundle, config, () => {
    execFileSync(
      process.execPath,
      [cli, "build", "--ci", "--target", triple, "--bundles", "nsis", "--config", settings, "--", "--locked"],
      {
        cwd: desktop,
        env: { ...process.env, CARGO_TARGET_DIR: target },
        windowsHide: true,
        stdio: "inherit",
      },
    )
    if (
      digest(coordinator) !== original ||
      digest(join(tauri, "binaries", "opencomms-coordinator-" + triple + ".exe")) !== original
    )
      throw new Error("The GUI coordinator changed during packaging.")
  })
  console.log("[opencomms-gui] Windows x64 installer for verification: " + basename(result))
  console.log(digest(result) + "  " + basename(result))
}

const entry = process.argv[1]
if (entry && existsSync(entry) && realpathSync.native(entry) === realpathSync.native(fileURLToPath(import.meta.url)))
  build()
