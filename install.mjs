#!/usr/bin/env node
/** Share preflight, ownership checks and JSONC edits with the packaged installer. */
import { existsSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"

const root = dirname(fileURLToPath(import.meta.url))
const target = resolve(process.argv[2] ?? process.cwd())

try {
  if (
    ["dist/plugin.bundled.js", "dist/cli/install-opencode.js", "dist/integrations/owned-files.js"].some(
      (file) => !existsSync(join(root, file)),
    )
  ) {
    console.log("[OpenComms] Building the plugin and installer.")
    const npm = process.env.npm_execpath
    if (npm) execFileSync(process.execPath, [npm, "run", "build"], { cwd: root, stdio: "inherit" })
    else if (process.platform === "win32") {
      execFileSync("cmd.exe", ["/d", "/s", "/c", "npm run build"], { cwd: root, stdio: "inherit" })
    } else execFileSync("npm", ["run", "build"], { cwd: root, stdio: "inherit" })
  }
  const { opencodeInstallReport, prepareOpencodeInstall } = await import("./dist/cli/install-opencode.js")
  if (!prepareOpencodeInstall) throw new Error("Outdated installer. Run npm run build and retry.")
  const report = opencodeInstallReport({
    targetProject: target,
    sea: false,
    execPath: process.execPath,
    anchorDir: root,
  })
  for (const line of report.lines) (report.ok ? console.log : console.error)(`[OpenComms] ${line}`)
  if (!report.ok) process.exitCode = 1
} catch (error) {
  console.error(`[OpenComms] Installation failed. ${error.message}`)
  process.exitCode = 1
}
