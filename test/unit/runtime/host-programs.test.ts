import assert from "node:assert/strict"
import { type ChildProcess, execFileSync } from "node:child_process"
import { channel } from "node:diagnostics_channel"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, delimiter, isAbsolute, join, relative, sep } from "node:path"
import { test, type TestContext } from "node:test"
import { WindowsDpapiBackend } from "../../../src/runtime/credentials.js"
import { createAgentCheckout } from "../../../src/core/local-checkout.js"
import { realWorkspace, WORKSPACE_TOOLS } from "../../../src/runtime/tools.js"

function fixture(t: TestContext) {
  const workspace = realWorkspace(mkdtempSync(join(tmpdir(), "oc-host-programs-")))
  const ctx = { agentId: "master", workspace, signal: new AbortController().signal }
  const tool = (name: string) => WORKSPACE_TOOLS.find((item) => item.name === name)!
  const children: ChildProcess[] = []
  const events = channel("child_process")
  const observe = (value: unknown) => children.push((value as { process: ChildProcess }).process)
  events.subscribe(observe)
  t.after(() => {
    events.unsubscribe(observe)
    rmSync(workspace, { force: true, recursive: true, maxRetries: 3 })
  })
  return { workspace, ctx, tool, children }
}

test("native status and diff launch a pinned Git outside the checkout and never fall back to cwd", async (t) => {
  const { workspace, ctx, tool, children } = fixture(t)
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", workspace, ...args], { windowsHide: true, stdio: "pipe" })
  git("init", "-q")
  writeFileSync(join(workspace, "example.txt"), "first\n")
  git("add", "example.txt")
  writeFileSync(join(workspace, "example.txt"), "second\n")
  const bin = join(workspace, "tools")
  mkdirSync(bin)
  const before = process.env.PATH
  const status = await tool("git_status").run({}, ctx)
  const diff = await tool("git_diff").run({ path: "example.txt" }, ctx)
  assert.match(status.content, /example\.txt/)
  assert.match(diff.content, /\+second/)
  assert.ok(children.length >= 2)
  for (const child of children) {
    assert.equal(isAbsolute(child.spawnfile), true, child.spawnfile)
    assert.equal(child.spawnfile, realpathSync.native(child.spawnfile))
    assert.match(basename(child.spawnfile), /^git(?:\.exe)?$/i)
    assert.ok(
      relative(workspace, child.spawnfile).startsWith(".." + sep) || isAbsolute(relative(workspace, child.spawnfile)),
    )
  }
  children.length = 0
  try {
    process.env.PATH = [".", bin, "", "tools"].join(delimiter)
    const refused = await tool("git_status").run({}, ctx)
    assert.equal(refused.is_error, true)
    assert.equal(children.length, 0, "do not ask the OS to resolve a bare command")
  } finally {
    if (before === undefined) delete process.env.PATH
    else process.env.PATH = before
  }
})

test("native worktrees use the same verified Git and remain usable for status and diff", async (t) => {
  const { workspace, ctx, children, tool } = fixture(t)
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-C",
        workspace,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@localhost",
        "-c",
        "commit.gpgSign=false",
        "-c",
        "core.hooksPath=" + join(workspace, "no-hooks"),
        ...args,
      ],
      { windowsHide: true, stdio: "pipe" },
    )
  git("init", "-q")
  writeFileSync(join(workspace, "example.txt"), "first\n")
  git("add", "example.txt")
  git("commit", "-qm", "fixture")
  const id = "agt_" + "1".repeat(20)
  assert.throws(() => createAgentCheckout(workspace, id + "/x", "native"))
  assert.throws(() => createAgentCheckout(workspace, id, "managed"))
  const cwd = process.cwd()
  const before = process.env.PATH
  try {
    process.chdir(workspace)
    process.env.PATH = [".", "", workspace].join(delimiter)
    assert.throws(() => createAgentCheckout(workspace, id, "native"), /absolute PATH/)
  } finally {
    process.chdir(cwd)
    if (before === undefined) delete process.env.PATH
    else process.env.PATH = before
  }
  const isolated = createAgentCheckout(workspace, id, "native")
  assert.equal(isolated, join(workspace, ".opencomms", "runtime", "worktrees", id))
  assert.throws(() => createAgentCheckout(workspace, id, "native"), /already exists/)
  writeFileSync(join(isolated, "example.txt"), "worktree only\n")
  const isolatedContext = { ...ctx, workspace: isolated }
  assert.match((await tool("git_status").run({}, isolatedContext)).content, /example\.txt/)
  assert.match((await tool("git_diff").run({}, isolatedContext)).content, /\+worktree only/)
  assert.doesNotMatch((await tool("git_diff").run({}, ctx)).content, /worktree only/)
  assert.ok(children.length >= 3)
  for (const child of children) assert.ok(isAbsolute(child.spawnfile))
})

test("native shell starts a fixed system program", async (t) => {
  const { ctx, tool, children } = fixture(t)
  const result = await tool("run_command").run(
    { command: process.platform === "win32" ? "Write-Output 'fixture'" : "printf 'fixture'" },
    ctx,
  )
  assert.match(result.content, /exit code 0[\s\S]+fixture/)
  assert.equal(children.length, 1)
  const program = children[0]!.spawnfile
  if (process.platform === "win32") {
    assert.equal(
      program,
      realpathSync.native(join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")),
    )
  } else assert.equal(program, "/bin/sh")
})

test(
  "DPAPI uses the system PowerShell even when called from an unrelated project",
  { skip: process.platform !== "win32" },
  async (t) => {
    const { workspace, children } = fixture(t)
    const backend = new WindowsDpapiBackend(join(workspace, "private"))
    const cwd = process.cwd()
    try {
      process.chdir(workspace)
      await backend.set("fixture", "synthetic-local-value")
      assert.equal(await backend.get("fixture"), "synthetic-local-value")
      await backend.delete("fixture")
    } finally {
      process.chdir(cwd)
    }
    const pinned = realpathSync.native(
      join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    )
    assert.equal(children.length, 2)
    for (const child of children) assert.equal(child.spawnfile, pinned)
  },
)
