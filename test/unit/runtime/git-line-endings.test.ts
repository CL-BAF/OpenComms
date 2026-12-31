import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { createAgentCheckout, inspectCheckout, queryCheckout, workspaceGit } from "../../../src/core/local-checkout.js"

function checkout(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "oc-line-endings-"))
  const workspace = join(home, "repo")
  const xdg = join(home, "settings")
  const saved = process.env
  process.env = { ...saved, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: xdg }
  t.after(() => {
    process.env = saved
    rmSync(home, { recursive: true, force: true, maxRetries: 4 })
  })
  for (const key of Object.keys(process.env)) if (/^GIT_/i.test(key)) delete process.env[key]
  process.env.GIT_CONFIG_NOSYSTEM = "1"
  mkdirSync(workspace)
  mkdirSync(join(xdg, "git"), { recursive: true })
  const global = (body: string) => writeFileSync(join(home, ".gitconfig"), body)
  global("[core]\n  autocrlf = true\n")
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-C",
        workspace,
        "-c",
        "core.hooksPath=" + join(home, "no-hooks"),
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=local@fixture.invalid",
        "-c",
        "commit.gpgSign=false",
        ...args,
      ],
      { encoding: "utf8", stdio: "pipe", windowsHide: true },
    )
  git("init", "-q")
  const lines = Array.from({ length: 40 }, (_, n) => "line " + n + "\r\n").join("")
  const file = join(workspace, "sample.txt")
  writeFileSync(file, lines)
  writeFileSync(join(workspace, ".gitattributes"), "marked.txt text\n")
  writeFileSync(join(workspace, "marked.txt"), "marked\n")
  git("add", "--", "sample.txt", "marked.txt", ".gitattributes")
  git("commit", "-qm", "fixture")
  // Force Git to compare bytes instead of taking its unchanged-stat shortcut.
  utimesSync(file, 910000000, 910000000)
  return { workspace, global, xdg, file, lines, git, home }
}

const changed = (diff: string) => diff.split("\n").filter((line) => /^[+-](?![+-])/.test(line))

test("CRLF status, native patches and managed counts agree with ordinary Git", async (t) => {
  const { workspace, file, lines, git } = checkout(t)
  const index = join(workspace, ".git", "index")
  const original = readFileSync(index)
  assert.doesNotMatch(await workspaceGit(workspace, "status"), /sample\.txt/)
  assert.equal(await workspaceGit(workspace, "unstaged"), "")
  assert.deepEqual(readFileSync(index), original)
  assert.equal(git("status", "--porcelain"), "")
  writeFileSync(file, lines.replace("line 14", "changed"))
  const expected = ["-line 14", "+changed"]
  assert.deepEqual(changed(git("diff")), expected)
  assert.deepEqual(changed(await workspaceGit(workspace, "unstaged")), expected)
  assert.deepEqual(changed(await workspaceGit(workspace, "unstaged", "sample.txt", true)), expected)
  const repo = await inspectCheckout(workspace, Date.now() + 10000)
  assert.equal(await queryCheckout(repo, { kind: "unstaged" }, Date.now() + 10000), "1\t1\tsample.txt\0")
  const worktree = createAgentCheckout(workspace, "agt_" + "4".repeat(24), "managed")
  assert.equal(readFileSync(join(worktree, "sample.txt"), "utf8"), lines)
  assert.equal(await workspaceGit(worktree, "unstaged"), "")
})

test("local and per-worktree Git settings override inherited line endings independently", async (t) => {
  const { workspace, git, global, xdg } = checkout(t)
  writeFileSync(join(xdg, "git", "config"), "[core]\n  autocrlf = false\n  eol = crlf\n")
  global("[core]\n  autocrlf = true\n")
  assert.equal(await workspaceGit(workspace, "unstaged"), "")
  git("config", "core.autocrlf", "false")
  assert.equal(changed(await workspaceGit(workspace, "unstaged")).length, 80)
  const first = createAgentCheckout(workspace, "agt_" + "1".repeat(20), "native")
  assert.equal(readFileSync(join(first, "marked.txt"), "utf8"), "marked\r\n")
  git("config", "core.eol", "lf")
  const second = createAgentCheckout(workspace, "agt_" + "2".repeat(20), "native")
  assert.equal(readFileSync(join(second, "marked.txt"), "utf8"), "marked\n")
  git("config", "extensions.worktreeConfig", "true")
  git("config", "--worktree", "core.autocrlf", "input")
  assert.equal(await workspaceGit(workspace, "unstaged"), "")
  git("config", "--worktree", "core.autocrlf", "false")
  assert.equal(changed(await workspaceGit(workspace, "unstaged")).length, 80)
})

test("only fixed line-ending values reach Git operations, with no includes or inherited commands", async (t) => {
  const { workspace, global, home } = checkout(t)
  writeFileSync(join(home, "extra"), "[core]\n  autocrlf = false\n")
  global(
    "[core]\n  autocrlf=off\n  autocrlf=YES\n  eol=lf\n  fsmonitor=oc-unavailable-helper\n" +
      '[include]\n  path=extra\n[filter "unused"]\n  required=true\n',
  )
  Object.assign(process.env, {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.autocrlf",
    GIT_CONFIG_VALUE_0: "false",
  })
  const repo = await inspectCheckout(workspace, Date.now() + 10000)
  assert.equal(repo.env.GIT_CONFIG_GLOBAL, "/dev/null")
  assert.equal(repo.env.GIT_CONFIG_NOSYSTEM, "1")
  assert.equal(repo.disabledFilters, 0)
  assert.equal(repo.env.HOME, undefined)
  assert.doesNotMatch(JSON.stringify(repo.env), /unavailable-helper|unused/)
  assert.equal(await workspaceGit(workspace, "unstaged"), "")
  global('[core]\n  autocrlf="true\\nother"\n  eol="lf\\nother"\n')
  assert.equal(changed(await workspaceGit(workspace, "unstaged")).length, 80)
})

test("workspace and redirected user config cannot supply host line endings", async (t) => {
  const { workspace, home, global } = checkout(t)
  global("[core]\n  autocrlf = false\n")
  writeFileSync(join(workspace, ".gitconfig"), "[core]\n  autocrlf = true\n")
  process.env.HOME = workspace
  process.env.USERPROFILE = workspace
  assert.equal(changed(await workspaceGit(workspace, "unstaged")).length, 80)
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.GIT_CONFIG_GLOBAL = join(workspace, ".gitconfig")
  assert.equal(changed(await workspaceGit(workspace, "unstaged")).length, 80)
})
