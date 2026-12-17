#!/usr/bin/env node
// Exercise production Rust transport modules without compiling WebView or
// invoking Tauri build scripts. This does not verify the native application.
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const source = join(root, "desktop", "src-tauri")
const output = join(root, "test", "output")
mkdirSync(output, { recursive: true })
const temp = realpathSync(output)
const folder = mkdtempSync(join(temp, "desktop-bridge-"))
const cached = process.argv.includes("--cached-deps")
const substitutions = process.argv.slice(2).filter((arg) => arg !== "--cached-deps")
try {
  if ((substitutions.length && !cached) || substitutions.some((pkg) => !/^[a-zA-Z0-9_-]+@\d+\.\d+\.\d+$/.test(pkg)))
    throw new Error("Usage: node scripts/test-desktop-bridge.mjs [--cached-deps package@locked.version.number ...]")
  const cargo = readFileSync(join(source, "Cargo.toml"), "utf8")
  const locked = readFileSync(join(source, "Cargo.lock"), "utf8")
  const dependencies = cargo.split(/\r?\n/).filter((line) => /^serde(?:_json)? = /.test(line))
  if (dependencies.length !== 2)
    throw new Error("Review the desktop transport dependencies before running this harness.")
  const metadata = cargo.split("[build-dependencies]")[0]
  writeFileSync(
    join(folder, "Cargo.toml"),
    [
      metadata,
      "publish = false",
      "[lib]",
      'path = "bridge.rs"',
      "doctest = false",
      "[dependencies]",
      ...dependencies,
      "[workspace]",
      "",
    ].join("\n"),
  )
  // Cargo may prune unused UI packages in this private copy only.
  if (!cached || substitutions.length) writeFileSync(join(folder, "Cargo.lock"), locked)
  const modules = ["bridge_io", "storage", "dispatch", "coordinator"]
  writeFileSync(
    join(folder, "bridge.rs"),
    modules
      .map((name) => "#[path = " + JSON.stringify(join(source, "src", name + ".rs")) + "]\npub mod " + name + ";\n")
      .join(""),
  )
  const env = { ...process.env, CARGO_NET_OFFLINE: "true", OPENCOMMS_TEST_NODE: process.execPath }
  if (substitutions.length)
    execFileSync("cargo", ["update", "--quiet", "--offline", ...substitutions.flatMap((pkg) => ["-p", pkg])], {
      cwd: folder,
      env,
      stdio: "inherit",
      windowsHide: true,
    })
  execFileSync("cargo", ["test", "--offline", "--lib", "--target-dir", join(folder, "target")], {
    cwd: folder,
    env,
    stdio: "inherit",
    windowsHide: true,
  })
  const after = readFileSync(join(folder, "Cargo.lock"), "utf8")
  const differences = []
  for (const pkg of after.split("[[package]]").slice(1)) {
    const identity = pkg.match(/name = "[^"]+"\r?\nversion = "[^"]+"/)?.[0]
    if (!identity) throw new Error("Unexpected Cargo.lock entry.")
    if (!locked.replaceAll("\r\n", "\n").includes(identity.replaceAll("\r\n", "\n")))
      differences.push(identity.replace(/\r?\n/g, " "))
  }
  if (differences.length) {
    if (!cached)
      throw new Error("Transport dependency differs from the desktop lockfile. Run the full locked native test suite.")
    console.warn(
      "Offline transport tests passed with cached dependency substitutions. Locked native verification remains required.",
      differences,
    )
  } else console.log("Offline desktop transport tests passed using the desktop lockfile versions.")
} finally {
  if (realpathSync(folder) !== folder || dirname(folder) !== temp || !basename(folder).startsWith("desktop-bridge-"))
    throw new Error("Unexpected desktop harness path. Inspect the temporary output manually.")
  rmSync(folder, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 })
}
