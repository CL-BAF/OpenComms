/** Operator command paths use only local Node and disposable projects. */
import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { runCli } from "../../../src/cli/main.js"
import { wizardCommand, WIZARD_RECEIPT, WIZARD_PS1 } from "../../../src/cli/wizard.js"
import { StateStore } from "../../../src/core/store.js"
import { createChannel, joinChannel } from "../../../src/core/engine.js"
import { registerProjectMember } from "../../../src/integrations/member-registration.js"
import { getInstalledVersion } from "../../../src/integrations/versioning.js"
import { VERSION } from "../../../src/version.js"

const main = fileURLToPath(new URL("../../../src/cli/main.js", import.meta.url))
function fixture(t: TestContext) {
  const temp = realpathSync.native(tmpdir())
  const dir = mkdtempSync(join(temp, "oc-cli review-"))
  t.after(() => {
    const root = realpathSync.native(dir)
    assert.equal(dirname(root), temp)
    assert.ok(basename(root).startsWith("oc-cli review-"))
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  })
  const store = new StateStore(dir)
  const state = store.load()
  const row = { worktree: dir, project_id: "p", role_prompt: "fixture", channel: "room" }
  assert.ok(createChannel(state, { ...row, session_id: "sender", role: "Lead" }).ok)
  assert.ok(
    joinChannel(state, {
      ...row,
      host: "claude-code",
      session_id: "reader",
      role: "Reader",
      surface: "mcp",
      delivery_mode: "pull",
    }).ok,
  )
  store.save(state)
  const before = readFileSync(store.file)
  const cli = (...args: string[]) => {
    const call = spawnSync(process.execPath, [main, ...args], {
      cwd: dir,
      env: { ...process.env, OPENCOMMS_NO_WIZARD: "1" },
      timeout: 15_000,
      encoding: "utf8",
    })
    assert.ifError(call.error)
    assert.notEqual(call.status, null, call.stderr)
    return { code: call.status, output: call.stdout + call.stderr }
  }
  const assertUnchanged = () => {
    assert.deepEqual(readFileSync(store.file), before)
    for (const file of [
      ".codex/config.toml",
      ".gemini/settings.json",
      ".mcp.json",
      ".opencomms/pins/reader.json",
      ".opencomms/pins/other.json",
      ".opencomms/opencomms-mcp.mjs",
      ".opencomms/integration.json",
    ])
      assert.equal(existsSync(join(dir, file)), false, file + " changed on rejected command")
  }
  return { dir, store, cli, before, assertUnchanged }
}

for (const [name, args] of [
  ["absent deletion target project", ["session", "delete", "room", "--confirm", "--project"]],
  ["blank deletion target project", ["session", "delete", "room", "--confirm", "--project", ""]],
  ["missing registration project", ["install-member", "--id", "reader", "--project"]],
  ["repeated IDs", ["install-member", "--id", "reader", "--id", "other"]],
  ["conflicting aliases", ["install-member", "--name", "other", "--id", "reader"]],
  ["unrecognised installer option", ["install", "codex", "--dry-run"]],
  ["missing target project", ["install", "gemini-cli", "--project"]],
] as const) {
  test("operator CLI rejects " + name + " before any project mutation", (t) => {
    const { cli, assertUnchanged } = fixture(t)
    const result = cli(...args)
    assert.notEqual(result.code, 0, result.output)
    assertUnchanged()
  })
}

test("duplicate project flags never silently select the first project for deletion", (t) => {
  const first = fixture(t)
  const second = fixture(t)
  const result = first.cli("session", "delete", "room", "--confirm", "--project", first.dir, "--project", second.dir)
  assert.notEqual(result.code, 0, result.output)
  first.assertUnchanged()
  second.assertUnchanged()
})

for (const args of [["fresh"], ["--channel", "fresh"]]) {
  test("session create " + args.join(" ") + " creates only an empty channel in the chosen project", (t) => {
    const original = fixture(t)
    const selected = fixture(t)
    const result = original.cli("session", "create", ...args, "--project", selected.dir)
    assert.equal(result.code, 0, result.output)
    original.assertUnchanged()
    const channels = selected.store.load().channels
    assert.deepEqual(Object.keys(channels).sort(), ["fresh", "room"])
    assert.deepEqual(channels.fresh?.members, [])
    assert.equal(channels.fresh?.worktree, selected.dir)
    assert.equal(channels.room?.members.length, 2)
    assert.equal(existsSync(join(selected.dir, ".opencomms/pins")), false)
  })
}

for (const args of [
  ["--as", "Builder"],
  ["--prompt", "fixture"],
]) {
  test("session create refuses to choose an existing host's identity with " + args[0], (t) => {
    const project = fixture(t)
    const result = project.cli("session", "create", "--channel", "fresh", ...args, "--project", project.dir)
    assert.notEqual(result.code, 0, result.output)
    assert.match(result.output, /install-member/)
    assert.match(result.output, /existing (?:host )?session/i)
    project.assertUnchanged()
  })
}

test(
  "Windows wizard retains the previous executable when the receipt cannot be replaced",
  {
    skip: process.platform !== "win32",
  },
  (t) => {
    // -TestCore only copies text fixtures and skips PATH, shortcuts, registry writes and the GUI.
    const { dir, assertUnchanged } = fixture(t)
    const install = join(dir, "synthetic wizard")
    const source = join(dir, "input.txt")
    const receipt = join(install, WIZARD_RECEIPT)
    const target = join(install, "opencomms.exe")
    const prepare = (lock: boolean) => {
      const guard = lock
        ? "$guard=[IO.File]::Open($env:OC_TEST_RECEIPT,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read); "
        : ""
      const child = spawnSync(
        join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          guard + wizardCommand("install") + " -TestCore; if (!$?) { exit 1 }",
        ],
        {
          cwd: dir,
          input: "",
          encoding: "utf8",
          timeout: 20_000,
          windowsHide: true,
          env: {
            ...process.env,
            OC_TEST_RECEIPT: receipt,
            OPENCOMMS_WIZARD_DIR: install,
            OPENCOMMS_WIZARD_LOG: join(dir, "fixture.log"),
            OPENCOMMS_WIZARD_EXE: source,
            OPENCOMMS_WIZARD_PARENT: "0",
          },
        },
      )
      assert.ifError(child.error)
      assert.equal(child.status, lock ? 1 : 0, child.stderr)
    }
    writeFileSync(source, "first fixture")
    prepare(false)
    const before = readFileSync(receipt)
    writeFileSync(source, "second fixture")
    prepare(true)
    assert.deepEqual(readFileSync(receipt), before)
    assert.equal(readFileSync(target, "utf8"), "first fixture")
    prepare(false)
    assert.equal(readFileSync(target, "utf8"), "second fixture")
    assertUnchanged()
  },
)

for (const fault of ["shortcut", "edited", "path"] as const) {
  test(
    "Windows wizard compensates fixture failure (" + fault + ") without changing unrelated files",
    {
      skip: process.platform !== "win32",
    },
    (t) => {
      const { dir, assertUnchanged } = fixture(t)
      const install = join(dir, "fixture wizard")
      const source = join(dir, "fixture.txt")
      writeFileSync(source, "text only")
      // Exercise the real transaction handlers with all machine integrations replaced.
      // No shortcut, PATH, WinForms, registry or user-directory API can run here.
      const functions = WIZARD_PS1.split('Write-InstallLog "Wizard started.')[0]!
        .replace(
          /trap \{[\s\S]*?(?=function Get-DefaultInstallDir)/,
          "trap { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }\n",
        )
        .replace(/function Get-StartMenuDir[\s\S]*?(?=function Add-ToUserPath)/, "")
        .replace(/function New-Shortcut[\s\S]*?(?=# Refuse path aliases)/, "")
        .replace(/\$launcher = @'[\s\S]*?'@/, '$launcher = "inert fixture"')
      assert.match(functions, /function Invoke-InstallCore/)
      assert.ok(!/Registry\]|WScript\.Shell|GetFolderPath|Add-Type|ComObject/.test(functions))
      const mocks = String.raw`
function Get-StartMenuDir { Join-Path $InstallDir "menu" }
function Get-DesktopDir { Join-Path $InstallDir "desktop" }
function Get-UserPathRaw { return $script:fakePath }
function Set-UserPath([string]$inputPath) {
  $script:fakePath = $inputPath
  [IO.File]::WriteAllText((Join-Path $InstallDir "path.fixture"), $inputPath)
  if ($inputPath -ne "original") { throw "fixture failure while publishing PATH" }
}
function New-Shortcut([string]$file, [string]$exe, [string]$arguments) {
  if ($arguments -eq "uninstall-self --prompt" -and $env:OC_TEST_FAULT -ne "path") {
    if ($env:OC_TEST_FAULT -eq "edited") {
      [IO.File]::WriteAllText((Join-Path (Get-StartMenuDir) "OpenComms.lnk"), "operator edit")
    }
    throw "fixture failure while staging shortcut"
  }
  [IO.File]::WriteAllText($file, "simulated link")
}
$script:fakePath = "original"
Invoke-InstallCore $SourceExe $InstallDir $true $true $true
`
      const child = spawnSync(
        join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "& ([ScriptBlock]::Create([Console]::In.ReadToEnd())) -TestCore; if (!$?) { exit 1 }",
        ],
        {
          cwd: dir,
          input: functions + mocks,
          encoding: "utf8",
          timeout: 20_000,
          windowsHide: true,
          env: {
            ...process.env,
            OC_TEST_FAULT: fault,
            OPENCOMMS_WIZARD_DIR: install,
            OPENCOMMS_WIZARD_LOG: join(dir, "fixture.log"),
            OPENCOMMS_WIZARD_EXE: source,
          },
        },
      )
      assert.ifError(child.error)
      assert.equal(child.status, 1, child.stderr)
      assert.match(child.stderr, /fixture failure/)
      for (const path of [
        "opencomms.exe",
        "OpenComms.vbs",
        "desktop/OpenComms.lnk",
        "menu/OpenComms Uninstall.lnk",
        WIZARD_RECEIPT,
      ])
        assert.equal(existsSync(join(install, path)), false, path)
      const shortcut = join(install, "menu/OpenComms.lnk")
      if (fault === "edited") {
        assert.equal(readFileSync(shortcut, "utf8"), "operator edit")
        assert.match(child.stderr, /Rollback incomplete/)
      } else assert.equal(existsSync(shortcut), false)
      if (fault === "path") assert.equal(readFileSync(join(install, "path.fixture"), "utf8"), "original")
      assertUnchanged()
    },
  )
}

test("the executable Codex installer honours marker schemas and publishes the current version", (t) => {
  const { cli, dir } = fixture(t)
  const file = join(dir, ".opencomms/integration.json")
  const unknown = '{"schema_version":97,"integrations":{}}'
  writeFileSync(file, unknown)
  const refused = cli("install", "codex", "--project", dir)
  assert.notEqual(refused.code, 0, refused.output)
  assert.equal(readFileSync(file, "utf8"), unknown)
  assert.equal(existsSync(join(dir, ".codex/config.toml")), false)
  assert.equal(existsSync(join(dir, ".opencomms/opencomms-mcp.mjs")), false)
  const ready = fixture(t)
  const installed = ready.cli("install", "codex", "--project", ready.dir)
  assert.equal(installed.code, 0, installed.output)
  assert.equal(getInstalledVersion(ready.dir, "codex"), VERSION)
})

for (const host of ["claude-code", "codex"] as const) {
  test("sync " + host + " installation cannot bypass an active project writer", async (t) => {
    const { dir, store, assertUnchanged } = fixture(t)
    let ready!: () => void
    let resume!: () => void
    const acquired = new Promise<void>((resolve) => {
      ready = resolve
    })
    const pending = new Promise<void>((resolve) => {
      resume = resolve
    })
    const active = store.withLock(async () => {
      ready()
      await pending
    })
    try {
      await Promise.race([acquired, active])
      const result = runCli(["install", host, "--project", dir])
      assert.notEqual(result.code, 0, result.output)
      assertUnchanged()
    } finally {
      resume()
      await active
    }
  })
}

for (const changed of [false, true]) {
  test(
    "registration compensates failed state writes" + (changed ? " while preserving concurrent MCP edits" : ""),
    (t) => {
      const { store, dir, before, cli } = fixture(t)
      const install = cli("install", "claude-code", "--project", dir)
      assert.equal(install.code, 0, install.output)
      const file = join(dir, ".mcp.json")
      const original = readFileSync(file, "utf8")
      const edit = '{"mcpServers":{"other":{"command":"preserve"}}}'
      const save = t.mock.method(StateStore.prototype, "save", () => {
        if (changed) writeFileSync(file, edit)
        throw new Error("fixture state I/O interrupted")
      })
      const result = registerProjectMember(dir, {
        host: "claude-code",
        memberId: "reader",
        nativeSessionId: "fixture-session",
      })
      assert.equal(save.mock.callCount(), 1)
      assert.equal(result.ok, false)
      assert.equal(readFileSync(file, "utf8"), changed ? edit : original)
      assert.deepEqual(readFileSync(store.file), before)
      assert.equal(existsSync(join(dir, ".opencomms/pins/reader.json")), false, "uncommitted pin survived failure")
      if (changed && !result.ok) assert.match(result.reason, /mcp\.json/)
    },
  )
}
