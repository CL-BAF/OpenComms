import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { realWorkspace, WORKSPACE_TOOLS } from "../../../src/runtime/tools.js"

function commandFixture(t: TestContext) {
  const workspace = realWorkspace(mkdtempSync(join(tmpdir(), "oc-command [worker] ")))
  t.after(() => rmSync(workspace, { force: true, recursive: true, maxRetries: 5 }))
  const control = new AbortController()
  const tool = WORKSPACE_TOOLS.find((t) => t.name === "run_command")!
  const ctx = { agentId: "worker", workspace, signal: control.signal }
  const windows = process.platform === "win32"
  const quote = (v: string) => "'" + v.replaceAll("'", windows ? "''" : "'\\''") + "'"
  const entry = join(workspace, "child.cjs")
  const ready = join(workspace, "ready.txt")
  const late = join(workspace, "late.txt")
  const command = (windows ? "& " : "") + quote(process.execPath) + " " + quote(entry)
  const run = (timeout_ms = 15000, cmd = command) => tool.run({ command: cmd, timeout_ms }, ctx)
  return { run, control, workspace, entry, ready, late, windows }
}

test("a cancelled command never starts even if its signal was already aborted", async (t) => {
  const { run, entry, control, ready } = commandFixture(t)
  writeFileSync(entry, "require('node:fs').writeFileSync(__dirname+'/ready.txt','started')")
  control.abort()
  const result = await run()
  assert.equal(result.is_error, true)
  assert.match(result.content, /cancelled/)
  assert.equal(existsSync(ready), false)
})

test("a normal command preserves its literal working directory, output and failure status", async (t) => {
  const { run, workspace, entry, ready, windows } = commandFixture(t)
  writeFileSync(
    entry,
    "require('node:fs').writeFileSync(__dirname+'/ready.txt',process.cwd());console.log('worker output')",
  )
  const ok = await run()
  assert.ok(!ok.is_error, ok.content)
  assert.match(ok.content, /worker output/)
  assert.equal(readFileSync(ready, "utf8"), workspace)
  const fail = await run(15000, windows ? "Write-Output 'failure sample'; exit 7" : "echo 'failure sample'; exit 7")
  assert.equal(fail.is_error, true)
  assert.match(fail.content, /exit code 7[\s\S]+failure sample/)
})

test("a failed native program is an error without an explicit shell exit", async (t) => {
  const { run, entry, windows } = commandFixture(t)
  writeFileSync(entry, "console.log('failed check'); process.exitCode = 9")
  const result = await run()
  assert.equal(result.is_error, true, result.content)
  assert.match(result.content, windows ? /^exit code 1\r?\nfailed check/ : /^exit code 9\r?\nfailed check/)
})

test(
  "PowerShell runs the approved command in the same single-threaded apartment as powershell.exe",
  { skip: process.platform !== "win32" },
  async (t) => {
    const { run } = commandFixture(t)
    const result = await run(15000, "[Threading.Thread]::CurrentThread.GetApartmentState()")
    assert.ok(!result.is_error, result.content)
    assert.match(result.content, /^exit code 0\r?\nSTA\s*$/)
  },
)

test(
  "PowerShell uses the final pipeline status even with a trailing comment",
  { skip: process.platform !== "win32" },
  async (t) => {
    const { run } = commandFixture(t)
    const fail = await run(
      15000,
      "Write-Output 'checking'\nGet-Item -LiteralPath ./absent -ErrorAction SilentlyContinue # end",
    )
    assert.equal(fail.is_error, true, fail.content)
    assert.match(fail.content, /^exit code 1\r?\nchecking/)
    const recovered = await run(15000, "cmd.exe /d /c exit 9\nWrite-Output 'recovered'")
    assert.ok(!recovered.is_error, recovered.content)
    assert.match(recovered.content, /^exit code 0\r?\nrecovered/)
  },
)

test(
  "PowerShell reports failures on return and preserves cleanup, scope and explicit exit",
  { skip: process.platform !== "win32" },
  async (t) => {
    const { run } = commandFixture(t)
    const fail = "cmd.exe /d /c exit 6"
    const cases: [string, number][] = [
      [fail + "; return", 1],
      ["if ($true) { " + fail + "; return }; 'unreachable'", 1],
      [fail + "; if (-not $?) { return }", 1],
      [fail + "; if ($LASTEXITCODE) { return }", 1],
      ["return " + fail, 1],
      ["return (" + fail + ")", 1],
      ["Write-Error 'test' -ErrorAction SilentlyContinue; return", 1],
      ["param($n=1) switch ($n) { 1 { " + fail + "; return } }", 1],
      ["end { " + fail + "; return }", 1],
      ["try { " + fail + "; return } finally { 'done' }", 0],
      ["1/0; 'recovered'", 0],
      ["begin { " + fail + "; return } end { }", 1],
      ["if ($null -ne $command -or $null -ne $workspace -or $null -ne $last) { exit 12 }", 0],
      ["function LocalCheck { " + fail + "; return }; LocalCheck", 0],
      [fail + "; exit 7", 7],
      [fail + "; exit 0", 0],
    ]
    const failures: string[] = []
    for (const [script, code] of cases) {
      const result = await run(15000, script)
      if (!result.content.startsWith("exit code " + code + "\n") || !!result.is_error !== (code !== 0))
        failures.push(script + " -> " + result.content)
    }
    assert.deepEqual(failures, [])
  },
)

test(
  "PowerShell preserves named blocks and still sees the last failure",
  { skip: process.platform !== "win32" },
  async (t) => {
    const { run } = commandFixture(t)
    const ok = await run(15000, "begin { 'first' } process { exit 8 } end { 'last' } # comment with }")
    assert.ok(!ok.is_error, ok.content)
    assert.match(ok.content, /^exit code 0[\s\S]+first[\s\S]+last/)
    const fail = await run(15000, "end { cmd.exe /d /c exit 6 }")
    assert.equal(fail.is_error, true, fail.content)
  },
)

for (const reason of ["cancel", "timeout"]) {
  test("a " + reason + " ends the owned child before its deferred write and releases output pipes", async (t) => {
    const { run, control, entry, ready, late } = commandFixture(t)
    const timeout = reason === "cancel" ? 15000 : 3500
    // A nested process with ordinary inherited output. It writes only to the disposable workspace.
    writeFileSync(
      entry,
      `const fs=require("node:fs")
   fs.writeFileSync(__dirname+"/ready.txt",String(Date.now()))
   setTimeout(()=>fs.writeFileSync(__dirname+"/late.txt","late"),${reason === "cancel" ? 1700 : 4300})`,
    )
    const start = Date.now()
    const pending = run(timeout)
    const end = start + 10000
    while (!existsSync(ready) && Date.now() < end) await delay(15)
    if (!existsSync(ready)) {
      control.abort()
      assert.fail("The test command did not start. " + (await pending).content)
    }
    const seen = Date.now()
    if (reason === "cancel") control.abort()
    const result = await pending
    const elapsed = Date.now() - (reason === "cancel" ? seen : start + timeout)
    assert.equal(result.is_error, true)
    assert.match(result.content, reason === "cancel" ? /cancelled/ : /timeout/)
    await delay(Math.max(0, (reason === "cancel" ? seen + 2050 : seen + 4650) - Date.now()))
    assert.equal(existsSync(late), false, "the child kept running after the shell ended")
    assert.ok(elapsed < 1400, "the output pipes stayed open for " + elapsed + "ms")
  })
}
