import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { test } from "node:test"
import { gunzipSync } from "node:zlib"
import { wizardCommand, WIZARD_PS1, WIZARD_RECEIPT } from "../../../src/cli/wizard.js"

test("Windows setup passes only embedded code to PowerShell and stays within the command line limit", () => {
  for (const mode of ["install", "uninstall", "prompt"] as const) {
    const command = wizardCommand(mode)
    assert.ok(command.length < 30000)
    assert.doesNotMatch(command, /ExecutionPolicy|Invoke-Expression|cmd\.exe/i)
    const compressed = command.match(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/)?.[1]
    assert.ok(compressed)
    assert.equal(gunzipSync(Buffer.from(compressed, "base64")).toString(), WIZARD_PS1)
    if (mode === "install") assert.match(command, /-IconBytes/)
    else assert.match(command, /-Uninstall -ParentId/)
    assert.equal(command.includes("-Prompt"), mode === "prompt")
  }
  assert.doesNotMatch(WIZARD_PS1, /-Recurse|Remove-Item|RemoveDirectory/i)
  assert.match(WIZARD_PS1, /New-Card \$form 24/)
  assert.match(WIZARD_PS1, /New-Label \$card ""/)
  assert.match(WIZARD_PS1, /uninstall-self --prompt/)
})

test(
  "wizard file operations verify ownership, reject junctions and preserve unrelated files",
  { skip: process.platform !== "win32" },
  (t) => {
    const temp = realpathSync(tmpdir())
    const root = mkdtempSync(join(temp, "opencomms-safe-wizard-"))
    t.after(() => {
      assert.equal(dirname(realpathSync(root)), temp)
      assert.ok(basename(root).startsWith("opencomms-safe-wizard-"))
      rmSync(root, { recursive: true, force: true })
    })
    const source = join(root, "source.exe")
    const log = join(root, "wizard.log")
    const folder = join(root, "Demo & Test's [brackets]")
    const exe = join(folder, "opencomms.exe")
    const receipt = join(folder, WIZARD_RECEIPT)
    const sentinel = join(folder, "notes.txt")
    const windowsRoot = process.env.SystemRoot
    assert.ok(windowsRoot)
    // TestCore never accesses PATH, shortcuts, the registry or WinForms. The
    // synthetic .exe is plain text and is only ever copied or hashed.
    function run(mode: "install" | "uninstall", dir: string, success: boolean) {
      const child = spawnSync(
        join(windowsRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
        ["-NoProfile", "-NonInteractive", "-Command", wizardCommand(mode) + " -TestCore; if (!$?) { exit 1 }"],
        {
          cwd: root,
          input: Buffer.from([1, 2, 3]).toString("base64"),
          encoding: "utf8",
          windowsHide: true,
          timeout: 20_000,
          env: {
            ...process.env,
            OPENCOMMS_WIZARD_DIR: dir,
            OPENCOMMS_WIZARD_LOG: log,
            OPENCOMMS_WIZARD_EXE: source,
            OPENCOMMS_WIZARD_PARENT: "0",
          },
        },
      )
      assert.ifError(child.error)
      assert.equal(child.status, success ? 0 : 1, child.stderr + child.stdout)
      return child.stderr
    }
    mkdirSync(folder)
    writeFileSync(source, "fixture version 1")
    writeFileSync(sentinel, "preserve this")
    writeFileSync(exe, "foreign binary")
    assert.match(run("uninstall", folder, false), /Missing wizard receipt/)
    assert.match(run("install", folder, false), /Untracked or modified/)
    assert.equal(readFileSync(exe, "utf8"), "foreign binary")
    rmSync(exe)
    run("install", folder, true)
    assert.equal(readFileSync(exe, "utf8"), "fixture version 1")
    assert.deepEqual(readFileSync(join(folder, "icon.ico")), Buffer.from([1, 2, 3]))
    assert.equal(JSON.parse(readFileSync(receipt, "utf8")).addedPath, false)
    writeFileSync(source, "fixture version 2")
    run("install", folder, true)
    assert.equal(readFileSync(exe, "utf8"), "fixture version 2")
    const link = join(root, "alias")
    symlinkSync(folder, link, "junction")
    assert.match(run("uninstall", link, false), /Refusing a linked location/)
    const original = readFileSync(receipt, "utf8")
    const bad = JSON.parse(original)
    bad.hashes["notes.txt"] = bad.hashes.exe
    writeFileSync(receipt, JSON.stringify(bad))
    assert.match(run("uninstall", folder, false), /Invalid file ownership/)
    writeFileSync(receipt, original)
    writeFileSync(exe, "replaced by user")
    assert.match(run("uninstall", folder, false), /Untracked or modified/)
    assert.equal(readFileSync(exe, "utf8"), "replaced by user")
    writeFileSync(exe, "fixture version 2")
    run("uninstall", folder, true)
    for (const path of [exe, receipt, join(folder, "icon.ico"), join(folder, "OpenComms.vbs")])
      assert.ok(!existsSync(path))
    assert.equal(readFileSync(sentinel, "utf8"), "preserve this")
    assert.equal(readFileSync(source, "utf8"), "fixture version 2")
  },
)
