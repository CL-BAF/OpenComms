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

test("Inno Setup gates the x64 CLI and keeps install mode aligned with supported hosts", () => {
  const setup = readFileSync(join(repoRoot, "installer", "OpenComms.iss"), "utf8").replaceAll("\r\n", "\n")
  assert.match(
    setup,
    /#if VER >= EncodeVer\(6, 3, 0\)\nArchitecturesAllowed=x64compatible\nArchitecturesInstallIn64BitMode=x64compatible\n#else\nArchitecturesAllowed=x64\nArchitecturesInstallIn64BitMode=x64\n#endif/,
  )
  assert.match(setup, /Name: "addtopath";.*Flags: unchecked/)
  assert.match(setup, /WizardIsTaskSelected\('addtopath'\) then begin\s+if not AddUserPath then/)
})

test("the Inno script records ownership before changing PATH and preserves the user's registry type", () => {
  const source = readFileSync(join(repoRoot, "installer", "OpenComms.iss"), "utf8")
  const read = source.slice(source.indexOf("function ReadUserPath"), source.indexOf("function UserPathUnchanged"))
  const add = source.slice(source.indexOf("function AddUserPath"), source.indexOf("procedure RemoveUserPath"))
  const remove = source.slice(source.indexOf("procedure RemoveUserPath"), source.indexOf("procedure CurStepChanged"))
  assert.match(read, /if not RegGetValueNames\(HKCU, EnvKey, Names\) then Exit;/)
  assert.match(read, /Present := True;\s+Result := RegQueryStringValue\(HKCU, EnvKey, 'Path', Existing\);/)
  assert.match(add, /if not ReadUserPath\(Existing, HadPath\) then Exit;/)
  assert.match(add, /if PathContains\(Existing, ExpandConstant\('\{app\}'\)\) then begin\s+Result := True;\s+Exit;/)
  assert.match(add, /if HadPath then begin\s+Marker := MarkerValue;[\s\S]+else begin\s+Marker := CreatedMarkerValue;/)
  assert.match(
    add,
    /if not Recorded then Exit;[\s\S]*if UserPathUnchanged\(Existing, HadPath\) then\s+Result := RegWriteStringValue\(HKCU, EnvKey, 'Path', Parts\);/,
  )
  assert.match(add, /if not Result then RegDeleteValue\(HKCU, MarkerKey, Marker\);/)
  assert.match(remove, /if not PathEquals\(OwnedPath, ExpandConstant\('\{app\}'\)\) then Exit;/)
  assert.match(remove, /if \(not Removed\) and \(Part = OwnedPath\) then/)
  assert.match(
    remove,
    /if not UserPathUnchanged\(Original, HadPath\) then Exit;\s+if \(Marker = CreatedMarkerValue\) and \(not Kept\) then begin\s+if not RegDeleteValue\(HKCU, EnvKey, 'Path'\) then Exit;/,
  )
  assert.match(remove, /if not RegWriteStringValue\(HKCU, EnvKey, 'Path', Cleaned\) then Exit;/)
  assert.doesNotMatch(source, /RegWriteExpandStringValue|RegDeleteKey|\bHKLM\b/i)
})

test("npm CLI has an executable shebang and resolves POSIX bin symlinks", () => {
  const entry = readFileSync(join(repoRoot, "src", "cli", "main.ts"), "utf8")
  assert.match(entry, /^#!\/usr\/bin\/env node\r?\n/)
  assert.match(entry, /realpathSync\(process\.argv\[1\]\)/)
  assert.doesNotMatch(entry, /rmdir\s+\/s|cmd\.exe.*\/c.*ping/i)
})

test("publishing is an explicit opt-in bound to the reviewed main commit and package version", () => {
  const workflow = (name: string) =>
    readFileSync(join(repoRoot, ".github", "workflows", name + ".yml"), "utf8").replaceAll("\r\n", "\n")
  const publish = workflow("publish-release")
  assert.match(publish, /^  workflow_dispatch:$/m)
  assert.doesNotMatch(publish, /^  (push|pull_request|workflow_run|schedule):|--clobber/m)
  assert.match(publish, /publish:\s+description: .+\s+type: boolean\s+required: true\s+default: false/)
  const boundary = publish.indexOf("\n  publish:\n")
  assert.ok(boundary > 0)
  const verify = publish.slice(0, boundary)
  assert.match(
    verify,
    /\n  prepare:\n    if: github\.event_name == 'workflow_dispatch' && github\.repository == 'CL-BAF\/OpenComms' && github\.ref == 'refs\/heads\/main'\n/,
  )
  assert.doesNotMatch(verify, /contents: write|gh release|gh api --method/)
  assert.match(
    publish.slice(boundary),
    /needs: \[prepare, windows, linux\]\n    if: github\.event_name == 'workflow_dispatch' && github\.repository == 'CL-BAF\/OpenComms' && github\.ref == 'refs\/heads\/main' && inputs\.publish == true && needs\.prepare\.outputs\.pending == 'true'/,
  )
  const uploads = verify.split("\n      - name: ").filter((step) => step.includes("uses: actions/upload-artifact@"))
  assert.equal(uploads.length, 3)
  for (const step of uploads) assert.match(step, /\n        if: [^\n]+ && inputs\.publish == true\n/)
  assert.equal((verify.match(/needs: prepare\n    if: needs\.prepare\.outputs\.pending == 'true'/g) ?? []).length, 2)
  assert.equal((publish.match(/test "\$CONFIRMED_SHA" = "\$GITHUB_SHA"/g) ?? []).length, 2)
  assert.equal((publish.match(/test "\$CONFIRMED_TAG" = "\$tag"/g) ?? []).length, 2)
  assert.match(publish, /test "\$\(gh api .*git\/ref\/heads\/main.*"\$CONFIRMED_SHA"/)
  assert.equal((publish.match(/contents: write/g) ?? []).length, 1)
  assert.ok(
    publish.indexOf("sha256sum -c -") > boundary &&
      publish.indexOf("sha256sum -c -") < publish.indexOf("-F draft=false"),
  )
  const windows = verify.slice(verify.indexOf("\n  windows:"), verify.indexOf("\n  linux:"))
  for (const command of [
    "npm ci",
    "npm ci --prefix desktop",
    "npm run typecheck",
    "npm run format:check",
    "npm run test:unit",
    "npm run test:contract",
    "npm run test:package -- --online",
    "npm run build:release",
    "npm run test:windows-release",
    "node scripts/test-standalone-artifacts.mjs dist-release/opencomms.exe",
    "node scripts/test-native-assets.mjs",
  ]) {
    assert.ok(
      windows.includes("\n        run: " + command + "\n"),
      "Windows must check each exit code independently for " + command,
    )
  }
  for (const job of [windows, workflow("windows-release")]) {
    const npmConsumer = job.indexOf("\n        run: npm run test:package -- --online\n")
    assert.ok(
      npmConsumer > 0 && npmConsumer < job.indexOf("\n        run: npm run build:release\n"),
      "Verify Windows npm command shims and bare plugin imports before packaging Windows installers",
    )
    assert.match(job, /OPENCOMMS_DISPOSABLE_WINDOWS_PROFILE: "1"\n        run: npm run test:windows-release/)
    assert.match(
      job,
      /OPENCOMMS_DISPOSABLE_WINDOWS_PROFILE: "1"\n          OPENCOMMS_TEST_INNO_PATH: "1"\n        run: npm run test:windows-release/,
    )
    assert.equal(
      (job.match(/OPENCOMMS_TEST_INNO_PATH/g) ?? []).length,
      1,
      "PATH opt-in must be scoped to one disposable test",
    )
    assert.equal((job.match(/run: npm run test:windows-release\n/g) ?? []).length, 2)
  }
  for (const os of ["windows", "linux"]) {
    const build = workflow(os + "-release")
    assert.match(
      build,
      /Upload release artifacts\s+if: github\.event_name == 'workflow_dispatch' && inputs\.retain_artifacts == true/,
    )
    assert.doesNotMatch(build, /contents: write|gh release/)
    assert.match(build, /run: npm run test:contract|npm run test:contract 2>&1 \| tee/)
    const copied =
      "node scripts/test-standalone-artifacts.mjs dist-release/opencomms" + (os === "windows" ? ".exe" : "")
    assert.ok(build.includes(copied) && build.indexOf(copied) < build.indexOf("Upload release artifacts"))
    assert.ok(verify.includes(copied))
  }
})

test("Linux terminals are mandatory and the optional desktop job has no publishing authority", () => {
  const workflow = (name: string) =>
    readFileSync(join(repoRoot, ".github", "workflows", name + "-release.yml"), "utf8").replaceAll("\r\n", "\n")
  const linux = workflow("linux")
  const publish = workflow("publish")
  for (const body of [linux, publish]) {
    const terminal = body.indexOf("OPENCOMMS_TEST_STANDALONE=1 python3 scripts/test-terminal-linux.py")
    const standalone = body.indexOf("node scripts/test-standalone-artifacts.mjs dist-release/opencomms\n")
    assert.ok(standalone >= 0 && terminal > standalone)
    assert.ok(terminal < body.indexOf("actions/upload-artifact@", standalone))
  }
  assert.match(linux, /verify_desktop:\s+description: .+\s+type: boolean\s+required: true\s+default: false/)
  const job = linux.slice(linux.indexOf("\n  desktop:\n"))
  assert.match(job, /if: github\.event_name == 'workflow_dispatch' && inputs\.verify_desktop == true/)
  assert.doesNotMatch(job, /actions\/upload|cache:|contents: write|--no-sandbox|DISABLE_SANDBOX/)
  for (const step of [
    "cargo fetch --locked",
    "cargo test --offline --locked",
    "--coordinator dist-release/opencomms --webview",
    "--bundles deb -- --locked --offline",
    'test "$' + '{#packages[@]}" -eq 1',
    "scripts/test-linux-desktop.mjs --deb",
    '--sha256 "$digest"',
  ])
    assert.ok(job.includes(step), "Missing " + step)
})

test("release inputs are pinned and the npm, browser and scheduler checks precede artifact creation", () => {
  const workflow = (name: string) =>
    readFileSync(join(repoRoot, ".github", "workflows", name + "-release.yml"), "utf8").replaceAll("\r\n", "\n")
  const release = workflow("publish")
  for (const name of ["linux", "windows", "publish"]) {
    const body = workflow(name)
    const actions = body.split("\n").filter((line) => line.includes("uses: "))
    assert.ok(actions.length >= 3)
    for (const action of actions) assert.match(action, /uses: [\w./-]+@[a-f\d]{40}(?: +#.*)?$/)
    assert.ok(body.includes("npm run audit"))
    assert.ok(body.includes("npm run format:check"))
    assert.doesNotMatch(body, /npm run test:(?:all|live|vendor)|npm publish/)
    if (name === "windows") continue
    const linux = body.slice(body.indexOf("\n  linux:"))
    const build = linux.indexOf("npm run build:release")
    for (const check of [
      "npm audit\n",
      "npm run test:package -- --online",
      "npm run test:browser",
      "node scripts/benchmark-tasks.mjs dist --smoke",
    ]) {
      assert.ok(linux.indexOf(check) >= 0 && linux.indexOf(check) < build, "Missing pre-build check: " + check)
    }
  }
  assert.match(release, /npm audit --prefix desktop/)
  assert.match(release, /cargo install tauri-driver --version \d+\.\d+\.\d+ --locked/)
  assert.doesNotMatch(release, /cargo install --git/)
  assert.match(release, /prepare-webview-driver\.ps1 -OutputDirectory \$driverDir/)
  assert.match(release, /--native-driver \$driver /)
  const helper = readFileSync(join(repoRoot, "scripts", "prepare-webview-driver.ps1"), "utf8")
  assert.match(helper, /Get-AuthenticodeSignature -LiteralPath \$driver/)
  assert.match(helper, /CN=Microsoft Corporation/)
  assert.match(helper, /ProductVersion -ne \$version/)
})
