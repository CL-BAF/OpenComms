import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { basename, dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

function checkout(start: string) {
  for (let path = start; path !== dirname(path); path = dirname(path)) {
    if (existsSync(join(path, "scripts", "test-windows-release.mjs"))) return path
  }
  throw new Error("Cannot locate Windows smoke script.")
}
const repo = checkout(dirname(fileURLToPath(import.meta.url)))
const smoke = await import(pathToFileURL(join(repo, "scripts", "test-windows-release.mjs")).href)
const digest = (value: string) => createHash("sha256").update(value, "utf16le").digest("hex").toUpperCase()
const synthetic = "%SYNTHETIC_TOOLS%;C:\\other path;;"
type Step = "install" | "reinstall" | "uninstall"
type PathKind = "String" | "ExpandString" | null

// All binaries, shortcuts, project state, and user observations are inert fixtures.
// No installer, script host, provider, registry or actual profile is involved.
function fixture(t: TestContext, kind: PathKind = "ExpandString", raw = synthetic) {
  const output = join(repo, "test", "output")
  mkdirSync(output, { recursive: true })
  const root = mkdtempSync(join(realpathSync.native(output), "dry-inno-"))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const files = join(root, "inputs")
  const release = join(files, "dist-release")
  const app = join(root, "Install with spaces")
  const profile = {
    Installed: false,
    Directory: null as string | null,
    HasMarker: false,
    OwnedMarker: null as string | null,
    WithApp: digest((raw ? raw + ";" : "") + app),
    Present: kind !== null,
    Kind: kind,
    Digest: kind ? digest(raw) : null,
    Desktop: join(root, "Desktop"),
    Programs: join(root, "Start Menu"),
  }
  for (const folder of [release, join(files, "installer"), join(files, "assets"), profile.Desktop, profile.Programs])
    mkdirSync(folder, { recursive: true })
  writeFileSync(join(files, "package.json"), '{"version":"1.6.0"}')
  const setup = join(release, "OpenComms-Setup-1.6.0.exe")
  writeFileSync(setup, "inert setup")
  const marker = join(app, "user-notes.txt")
  const project = join(root, "Project", ".opencomms", "state.json")
  const menu = join(profile.Programs, "OpenComms")
  const shortcuts = [
    join(menu, "OpenComms.lnk"),
    join(menu, "Uninstall OpenComms.lnk"),
    join(profile.Desktop, "OpenComms.lnk"),
  ]
  const uninstall = join(app, "unins000.exe")
  const payload = new Map([
    [join(files, "LICENSE"), join(app, "LICENSE")],
    [join(release, "opencomms.exe"), join(app, "opencomms.exe")],
    [join(files, "installer", "OpenComms.vbs"), join(app, "OpenComms.vbs")],
    [join(files, "assets", "opencomms.ico"), join(app, "icon.ico")],
  ])
  for (const source of payload.keys()) writeFileSync(source, "inert " + basename(source))
  const calls: string[] = []
  let expectOptIn = false
  const silent = ["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART"]
  const faults = { after: (_step: Step) => {}, quote: true }
  const adapter = {
    profile: () => ({ ...profile }),
    setup: (path: string, args: string[]) => {
      assert.equal(path, setup)
      assert.deepEqual(args, [
        ...silent,
        "/DIR=" + app,
        expectOptIn ? "/TASKS=desktopicon,addtopath" : "/TASKS=desktopicon",
      ])
      const stage = profile.Installed ? "reinstall" : "install"
      calls.push(stage)
      if (stage === "reinstall") assert.equal(readFileSync(marker, "utf8"), "preserve this file")
      mkdirSync(app, { recursive: true })
      mkdirSync(menu, { recursive: true })
      for (const [source, installed] of payload) copyFileSync(source, installed)
      for (const path of shortcuts) writeFileSync(path, "inert shortcut")
      writeFileSync(uninstall, "inert uninstall")
      profile.Installed = true
      profile.Directory = app
      if (expectOptIn) {
        Object.assign(profile, {
          HasMarker: true,
          OwnedMarker: kind === null ? "created" : "added",
          Present: true,
          Kind: kind ?? "String",
          Digest: digest((raw ? raw + ";" : "") + app),
        })
      }
      faults.after(stage)
    },
    shortcut: (path: string) => {
      assert.ok(shortcuts.includes(path))
      const launcher = join(app, "OpenComms.vbs")
      return {
        TargetPath: path === shortcuts[1] ? uninstall : "C:\\Windows\\System32\\wscript.exe",
        Arguments: (faults.quote ? '"' + launcher + '"' : launcher) + " gui",
        WorkingDirectory: app,
      }
    },
    version: (path: string) => {
      assert.equal(path, join(app, "opencomms.exe"))
      calls.push("version")
      return "opencomms 1.6.0\n"
    },
    gui: async ({ executable }: { executable: string }) => {
      assert.equal(executable, join(app, "opencomms.exe"))
      calls.push("gui")
    },
    remove: (path: string, args: string[]) => {
      assert.equal(path, uninstall)
      assert.deepEqual(args, silent)
      calls.push("uninstall")
      for (const file of [...shortcuts, ...payload.values(), uninstall]) unlinkSync(file)
      profile.Installed = false
      profile.Directory = null
      if (expectOptIn) {
        Object.assign(profile, {
          HasMarker: false,
          OwnedMarker: null,
          Present: kind !== null,
          Kind: kind,
          Digest: kind ? digest(raw) : null,
        })
      }
      faults.after("uninstall")
    },
  }
  const run = (optIn = false): Promise<void> => {
    expectOptIn = optIn
    return smoke.checkInstallationCycle(root, files, adapter, optIn)
  }
  return { run, profile, faults, marker, project, calls, menu, app }
}

test("the live guard requires exact Windows consent and the probe requests unexpanded user PATH data", () => {
  for (const value of [undefined, "", "0", "yes", "true", 1])
    assert.throws(() => smoke.requireDisposableProfile("win32", value), /disposable Windows account/)
  assert.throws(() => smoke.requireDisposableProfile("linux", "1"), /on Windows/)
  assert.throws(() => smoke.requireDisposableProfile("win32", "1", ["--dry-run"]), /no arguments/)
  assert.equal(smoke.requireDisposableProfile("win32", "1"), false)
  assert.equal(smoke.requireDisposableProfile("win32", "1", [], "1"), true)
  for (const value of ["", "0", "true", "please", 1])
    assert.throws(() => smoke.requireDisposableProfile("win32", "1", [], value), /OPENCOMMS_TEST_INNO_PATH/)
  assert.match(smoke.profileProbe, /DoNotExpandEnvironmentNames/)
  assert.match(smoke.profileProbe, /GetValueKind\('Path'\)/)
  assert.doesNotMatch(smoke.profileProbe, /SetValue|Remove-Item|New-Item|DeleteValue/)
  assert.doesNotMatch(smoke.profileProbe.split("\n").at(-1), /\$raw/)
})

test("dry install, reinstall and removal at a spaced path preserve unrelated files and every opted-out PATH shape", async (t) => {
  for (const [kind, raw] of [
    [null, ""],
    ["String", ""],
    ["String", synthetic],
    ["ExpandString", synthetic],
  ] as const) {
    const f = fixture(t, kind, raw)
    await f.run()
    assert.deepEqual(f.calls, ["install", "version", "reinstall", "version", "gui", "uninstall"])
    assert.equal(readFileSync(f.marker, "utf8"), "preserve this file")
    assert.equal(JSON.parse(readFileSync(f.project, "utf8")).schema_version, 2)
  }
})

test("dry preflight refuses existing registrations, shortcuts and incomplete PATH checks", async (t) => {
  for (const kind of ["existing", "shortcut", "marker", "missing", "folder"]) {
    const f = fixture(t)
    if (kind === "existing") f.profile.Installed = true
    if (kind === "shortcut") mkdirSync(f.menu)
    if (kind === "marker") f.profile.HasMarker = true
    if (kind === "missing") f.profile.Digest = null
    if (kind === "folder") f.profile.Desktop = join(f.profile.Desktop, "missing")
    await assert.rejects(f.run(), /registration|shortcut|PATH/)
    assert.deepEqual(f.calls, [])
  }
})

test("dry checks refuse an unrelated reinstall registration or a stale key after removal", async (t) => {
  for (const stage of ["reinstall", "uninstall"] as const) {
    const f = fixture(t)
    f.faults.after = (phase) => {
      if (phase === stage) Object.assign(f.profile, { Installed: true, Directory: join(f.app, "unrelated") })
    }
    await assert.rejects(f.run(), /registration/)
    assert.equal(f.calls.at(-1), stage)
  }
})

test("each checkpoint rejects changed PATH contents, type, existence or markers without disclosing them", async (t) => {
  for (const stage of ["install", "reinstall", "uninstall"] as const) {
    const f = fixture(t)
    f.faults.after = (phase) => {
      if (stage !== phase) return
      if (stage === "install") f.profile.Digest = digest("different")
      if (stage === "reinstall") f.profile.Kind = "String"
      if (stage === "uninstall") Object.assign(f.profile, { Present: false, Kind: null, Digest: null })
    }
    await assert.rejects(f.run(), (error: Error) => {
      assert.match(error.message, /PATH changed/)
      for (const privateText of [synthetic, digest(synthetic), digest("different")])
        assert.ok(!error.message.includes(privateText))
      return true
    })
    assert.equal(f.calls.at(-1), stage)
  }
  const f = fixture(t)
  f.faults.after = () => {
    f.profile.HasMarker = true
  }
  await assert.rejects(f.run(), /PATH marker/)
  assert.deepEqual(f.calls, ["install"])
})

test("dry reinstall and uninstall detect lost sentinel or changed project, and reject unsafe shortcut and payload assumptions", async (t) => {
  for (const stage of ["reinstall", "uninstall"] as const) {
    for (const key of ["marker", "project"] as const) {
      const f = fixture(t)
      f.faults.after = (phase) => {
        if (phase === stage) writeFileSync(f[key], "changed")
      }
      await assert.rejects(f.run(), /unrelated/)
      assert.equal(f.calls.at(-1), stage)
    }
  }
  const quoted = fixture(t)
  quoted.faults.quote = false
  await assert.rejects(quoted.run(), /quote/)
  const bad = fixture(t)
  bad.faults.after = (step) => {
    if (step === "reinstall") writeFileSync(join(bad.app, "OpenComms.vbs"), "unexpected")
  }
  await assert.rejects(bad.run(), /payload differs after reinstall/)
  assert.equal(bad.calls.at(-1), "reinstall")
})

test("dry opted-in install and reinstall add exactly one owned segment and restore the original PATH on removal", async (t) => {
  for (const [kind, raw] of [
    [null, ""],
    ["String", ""],
    ["String", synthetic],
    ["ExpandString", synthetic],
  ] as const) {
    const f = fixture(t, kind, raw)
    await f.run(true)
    assert.deepEqual(f.calls, ["install", "version", "reinstall", "version", "gui", "uninstall"])
    assert.equal(f.profile.Kind, kind)
    assert.equal(f.profile.Digest, kind ? digest(raw) : null)
    assert.equal(f.profile.HasMarker, false)
  }
})

test("dry opt-in checks require a matching path, ownership marker, registry type and exact restoration", async (t) => {
  for (const fault of ["duplicate", "owner", "marker", "kind", "restored", "leftover", "incomplete"]) {
    const f = fixture(t)
    if (fault === "incomplete") f.profile.WithApp = ""
    f.faults.after = (stage) => {
      if (stage === "install" && fault === "owner") f.profile.OwnedMarker = "created"
      if (stage === "install" && fault === "marker") f.profile.HasMarker = false
      if (stage === "reinstall" && fault === "duplicate")
        f.profile.Digest = digest(synthetic + ";" + f.app + ";" + f.app)
      if (stage === "reinstall" && fault === "kind") f.profile.Kind = "String"
      if (stage === "uninstall" && fault === "restored") f.profile.Digest = digest("incorrect")
      if (stage === "uninstall" && fault === "leftover") f.profile.HasMarker = true
    }
    await assert.rejects(f.run(true), (error: Error) => {
      assert.match(error.message, /PATH/)
      for (const privateValue of [synthetic, digest(synthetic), f.app, digest("incorrect")])
        assert.ok(!error.message.includes(privateValue))
      return true
    })
    if (fault === "incomplete") assert.deepEqual(f.calls, [])
  }
})

test("PowerShell computes the exact UTF-16 PATH digest and marker using inert records", (t) => {
  if (process.platform !== "win32") return t.skip("Requires Windows PowerShell")
  const report = smoke.profileReport
  assert.equal(typeof report, "string")
  assert.doesNotMatch(report, /OpenSubKey|::CurrentUser|SetValue|GetFolderPath|CreateShortcut|Get-Item/i)
  const windows = process.env.SystemRoot!
  const app = "C:\\Test Folder\\New installation"
  // The report receives only synthetic members. No registry or user folders are opened.
  const probe = [
    "$ErrorActionPreference='Stop'",
    "function FakeKey($values,$type) {",
    "  $key=[pscustomobject]@{ Values=$values; Kind=$type }",
    "  $key | Add-Member -MemberType ScriptMethod -Name GetValueNames -Value { return @($this.Values.Keys) }",
    "  $key | Add-Member -MemberType ScriptMethod -Name GetValueKind -Value { return $this.Kind }",
    "  $key | Add-Member -MemberType ScriptMethod -Name GetValue -Value { return $this.Values[$args[0]] }",
    "  return $key",
    "}",
    "$app=$env:OPENCOMMS_SMOKE_APP; $installation=$null; $desktop='fixture'; $programs='fixture'",
    "foreach($case in @('absent','empty','expand','duplicate','foreign')) {",
    "$environment=$null; $markers=$null",
    "if ($case -eq 'empty') { $environment=FakeKey @{Path=''} 'String'; $markers=FakeKey @{CreatedPathByInstaller=$app} 'String' }",
    "if ($case -eq 'expand') { $environment=FakeKey @{Path=$env:OPENCOMMS_TEST_SYNTHETIC} 'ExpandString'; $markers=FakeKey @{AddedPathByInstaller=$app} 'String' }",
    "if ($case -eq 'duplicate') { $markers=FakeKey @{AddedPathByInstaller=$app;CreatedPathByInstaller=$app} 'String' }",
    "if ($case -eq 'foreign') { $markers=FakeKey @{CreatedPathByInstaller='wrong'} 'String' }",
    report,
    "}",
  ].join("\n")
  const example = synthetic + "C:\\café\\巡回"
  const result = execFileSync(
    join(windows, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", probe],
    {
      env: { SystemRoot: windows, OPENCOMMS_SMOKE_APP: app, OPENCOMMS_TEST_SYNTHETIC: example },
      windowsHide: true,
      timeout: 20000,
      encoding: "utf8",
    },
  )
  assert.ok(!result.includes("SYNTHETIC_TOOLS"))
  const rows = result
    .trim()
    .split(/\r?\n/)
    .map((row) => JSON.parse(row))
  assert.deepEqual(
    rows.map(({ Digest, WithApp, Kind, HasMarker, OwnedMarker }) => [Digest, WithApp, Kind, HasMarker, OwnedMarker]),
    [
      [null, digest(app), null, false, null],
      [digest(""), digest(app), "String", true, "created"],
      [digest(example), digest(example + ";" + app), "ExpandString", true, "added"],
      [null, digest(app), null, true, null],
      [null, digest(app), null, true, null],
    ],
  )
})
