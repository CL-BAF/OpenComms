import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { ICON_ICO_BASE64, iconIcoBytes } from "../../../src/cli/icon-base64.js"

function repositoryRoot(start: string): string {
  for (let folder = start; folder !== dirname(folder); folder = dirname(folder)) {
    if (existsSync(join(folder, "installer", "OpenComms.iss")) && existsSync(join(folder, "package.json")))
      return folder
  }
  throw new Error("Cannot find the OpenComms release sources.")
}
const repoRoot = repositoryRoot(dirname(fileURLToPath(import.meta.url)))

test("compressed embedded installer icon preserves the packaged ICO bytes", () => {
  const packagedIcon = readFileSync(join(repoRoot, "assets", "opencomms.ico"))
  assert.deepEqual(Buffer.from(iconIcoBytes()), packagedIcon)
  assert.deepEqual(Buffer.from(ICON_ICO_BASE64, "base64"), packagedIcon)
})

test("Windows installer definition is per-user, GUI-safe, and project-state preserving", () => {
  const iss = readFileSync(join(repoRoot, "installer", "OpenComms.iss"), "utf8")
  assert.match(iss, /PrivilegesRequired=lowest/)
  assert.match(iss, /DefaultDirName=\{localappdata\}\\Programs\\OpenComms/)
  assert.match(iss, /OutputBaseFilename=OpenComms-Setup-\{#AppVersion\}/)
  assert.match(iss, /Name: "\{autodesktop\}\\OpenComms".*Tasks: desktopicon/)
  assert.match(iss, /Filename: "\{sys\}\\wscript\.exe"/)
  assert.match(iss, /Parameters: "\{code:Quote\|\{app\}\\OpenComms\.vbs\} gui"/)
  assert.doesNotMatch(iss, /\[UninstallDelete\]|filesandordirs|DelTree\s*\(/i)
  assert.match(iss, /function PrepareToInstall/)
  assert.match(iss, /opencomms-wizard\.json/)
  assert.match(iss, /RegWriteStringValue\(HKCU, MarkerKey, MarkerValue, ExpandConstant\('\{app\}'\)\)/)

  const launcher = readFileSync(join(repoRoot, "installer", "OpenComms.vbs"), "utf8")
  assert.match(launcher, /CurrentDirectory/)
  assert.match(launcher, /shell\.Run[\s\S]*, 0, False/)
  assert.match(launcher, /opencomms\.exe/)
})

test("npm CLI has an executable shebang and resolves POSIX bin symlinks", () => {
  const entry = readFileSync(join(repoRoot, "src", "cli", "main.ts"), "utf8")
  assert.match(entry, /^#!\/usr\/bin\/env node\r?\n/)
  assert.match(entry, /realpathSync\(process\.argv\[1\]\)/)
  assert.doesNotMatch(entry, /rmdir\s+\/s|cmd\.exe.*\/c.*ping/i)
})

test("publishing is an explicit opt-in bound to the reviewed main commit and package version", () => {
  const workflow = (name: string) => readFileSync(join(repoRoot, ".github", "workflows", name + ".yml"), "utf8")
  const publish = workflow("publish-release")
  assert.match(publish, /^  workflow_dispatch:$/m)
  assert.doesNotMatch(publish, /^  (push|pull_request|workflow_run|schedule):|--clobber/m)
  assert.match(publish, /publish:\s+description: .+\s+type: boolean\s+required: true\s+default: false/)
  assert.equal((publish.match(/github\.ref == 'refs\/heads\/main' && inputs\.publish == true/g) ?? []).length, 2)
  assert.equal((publish.match(/test "\$CONFIRMED_SHA" = "\$GITHUB_SHA"/g) ?? []).length, 2)
  assert.equal((publish.match(/test "\$CONFIRMED_TAG" = "\$tag"/g) ?? []).length, 2)
  assert.match(publish, /test "\$\(gh api .*git\/ref\/heads\/main.*"\$CONFIRMED_SHA"/)
  assert.equal((publish.match(/contents: write/g) ?? []).length, 1)
  assert.ok(publish.indexOf("sha256sum -c -") < publish.indexOf("-F draft=false"))
  for (const os of ["windows", "linux"]) {
    const build = workflow(os + "-release")
    assert.match(
      build,
      /Upload release artifacts\s+if: github\.event_name == 'workflow_dispatch' && inputs\.retain_artifacts == true/,
    )
    assert.doesNotMatch(build, /contents: write|gh release/)
  }
})
