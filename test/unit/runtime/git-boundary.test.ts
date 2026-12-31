import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { inspectCheckout, createAgentCheckout } from "../../../src/core/local-checkout.js"
import { realWorkspace, WORKSPACE_TOOLS } from "../../../src/runtime/tools.js"

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "oc-git-boundary-"))
  t.after(() => rmSync(home, { force: true, recursive: true, maxRetries: 4 }))
  const inside = join(home, "checkout")
  const outside = join(home, "separate")
  mkdirSync(inside)
  mkdirSync(outside)
  const workspace = realWorkspace(inside)
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-C",
        workspace,
        "-c",
        "core.autocrlf=false",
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
      { windowsHide: true, stdio: "pipe", encoding: "utf8" },
    )
  git("init", "-q")
  mkdirSync(join(workspace, "Docs"))
  writeFileSync(join(workspace, "Docs", "a.txt"), "first\n")
  writeFileSync(join(workspace, "public.txt"), "public\n")
  writeFileSync(join(workspace, ".gitattributes"), "*.txt filter=fixture\n")
  git("add", "--", "Docs/a.txt", "public.txt", ".gitattributes")
  git("commit", "-qm", "fixture")
  writeFileSync(join(workspace, "public.txt"), "permitted change\n")
  writeFileSync(join(outside, "a.txt"), "other synthetic file\n")
  writeFileSync(join(outside, "foreign.txt"), "synthetic-only\n")
  const ctx = { agentId: "master", workspace, signal: new AbortController().signal }
  const run = (tool: "git_status" | "git_diff", args: Record<string, unknown> = {}) =>
    WORKSPACE_TOOLS.find((t) => t.name === tool)!.run(args, ctx)
  return { home, workspace, outside, git, run }
}

for (const link of ["directory", "file"]) {
  test("broad native Git operations refuse a linked " + link + " and a permitted file keeps working", async (t) => {
    const { home, workspace, outside, git, run } = fixture(t)
    git("config", "status.showUntrackedFiles", "all")
    if (link === "directory") {
      renameSync(join(workspace, "Docs"), join(home, "saved"))
      symlinkSync(outside, join(workspace, "Docs"), process.platform === "win32" ? "junction" : "dir")
    } else {
      renameSync(join(workspace, "Docs", "a.txt"), join(home, "saved.txt"))
      linkSync(join(outside, "a.txt"), join(workspace, "Docs", "a.txt"))
    }
    for (const result of [await run("git_status"), await run("git_diff"), await run("git_diff", { staged: true })]) {
      assert.doesNotMatch(result.content, /foreign\.txt|other synthetic file|synthetic-only/)
      assert.equal(result.is_error, true)
      assert.match(result.content, /link/i)
    }
    const visible = await run("git_diff", { path: "public.txt" })
    assert.match(visible.content, /\+permitted change/)
    assert.doesNotMatch(visible.content, /foreign\.txt|other synthetic file|synthetic-only/)
    if (link === "file") {
      const folder = await run("git_diff", { path: "Docs" })
      assert.equal(folder.is_error, true)
      assert.doesNotMatch(folder.content, /other synthetic file/)
    }
  })
}

test("native Git reads and worktree creation neutralize mandatory repository filters", async (t) => {
  const { git, workspace, run } = fixture(t)
  git("config", "filter.fixture.required", "true")
  // A required but absent driver prevents an ordinary checkout. No helper is installed.
  for (const kind of ["clean", "process", "smudge"])
    git("config", "filter.fixture." + kind, "oc-missing-helper-for-test")
  const repo = await inspectCheckout(workspace, Date.now() + 5000)
  assert.equal(repo.disabledFilters, 1)
  const count = Number(repo.env.GIT_CONFIG_COUNT)
  assert.ok(count >= 4 && count <= 6)
  for (let i = 4; i < count; i++) assert.match(repo.env["GIT_CONFIG_KEY_" + i]!, /^core\.(autocrlf|eol)$/)
  for (let i = 0; i < 4; i++) {
    const key = repo.env["GIT_CONFIG_KEY_" + i]!
    assert.match(key, /^filter\.fixture\.(clean|process|smudge|required)$/)
    assert.equal(repo.env["GIT_CONFIG_VALUE_" + i], key.endsWith(".required") ? "false" : "")
  }
  assert.match((await run("git_status")).content, /public\.txt/)
  for (const args of [{}, { path: "public.txt" }])
    assert.match((await run("git_diff", args)).content, /\+permitted change/)
  const id = "agt_" + "2".repeat(20)
  assert.equal(createAgentCheckout(workspace, id, "native"), join(workspace, ".opencomms", "runtime", "worktrees", id))
})

test("skip ignored dependency trees only if Git confirms they have no tracked files", async (t) => {
  const { workspace, home, git, run, outside } = fixture(t)
  mkdirSync(join(workspace, "node_modules"))
  writeFileSync(join(workspace, ".gitignore"), "node_modules/\n")
  const folder = join(workspace, "node_modules", "package")
  symlinkSync(outside, folder, process.platform === "win32" ? "junction" : "dir")
  for (const answer of [await run("git_status"), await run("git_diff")]) {
    assert.ok(!answer.is_error, answer.content)
    assert.match(answer.content, /public\.txt/)
    assert.doesNotMatch(answer.content, /other synthetic file|foreign\.txt|synthetic-only/)
  }
  renameSync(folder, join(home, "old-link"))
  mkdirSync(folder)
  writeFileSync(join(folder, "a.txt"), "tracked\n")
  git("add", "-f", "--", "node_modules/package/a.txt")
  renameSync(folder, join(home, "saved-package"))
  symlinkSync(outside, folder, process.platform === "win32" ? "junction" : "dir")
  for (const answer of [await run("git_status"), await run("git_diff")]) {
    assert.equal(answer.is_error, true)
    assert.match(answer.content, /link/i)
    assert.doesNotMatch(answer.content, /other synthetic file|foreign\.txt|synthetic-only/)
  }
})

test("broad Git reads handle ignored linked build outputs throughout a monorepo", async (t) => {
  const { workspace, outside, run, git } = fixture(t)
  writeFileSync(join(workspace, ".gitignore"), "node_modules/\n.next/\noutput [ac]/\noutput-a/\n")
  const dependency = (relative: string) => {
    const folder = join(workspace, relative)
    mkdirSync(folder, { recursive: true })
    symlinkSync(outside, join(folder, "package"), process.platform === "win32" ? "junction" : "dir")
  }
  const check = async () => {
    const result = await run("git_status")
    assert.ok(!result.is_error, result.content)
    assert.match(result.content, /public\.txt/)
    assert.doesNotMatch(result.content, /package|foreign\.txt|synthetic-only|node_modules|other synthetic file/)
  }
  for (let i = 0; i < 17; i++) dependency("app-" + i + "/node_modules")
  await check()
  dependency("web client/node_modules")
  await check()
  dependency(".next")
  dependency("output-a")
  for (let i = 17; i < 145; i++) dependency("app-" + i + "/node_modules")
  await check()
  assert.match((await run("git_diff")).content, /permitted change/)
  // A single tracked path inside an ignored tree prevents elision of that tree.
  const tracked = "app-138/node_modules/keep.txt"
  writeFileSync(join(workspace, tracked), "tracked\n")
  // Tracking a normal folder in the same batch does not expose a neighbour.
  const separate = "app-100/sub/node_modules"
  mkdirSync(join(workspace, separate), { recursive: true })
  writeFileSync(join(workspace, separate, "normal.txt"), "only tracked here\n")
  git("add", "-f", "--", separate + "/normal.txt")
  const ok = await run("git_status")
  assert.ok(!ok.is_error, ok.content)
  assert.match(ok.content, /normal\.txt/)
  git("add", "-f", "--", tracked)
  for (const result of [await run("git_status"), await run("git_diff")]) {
    assert.equal(result.is_error, true)
    assert.match(result.content, /link/i)
    assert.doesNotMatch(result.content, /other synthetic file|foreign\.txt|synthetic-only/)
  }
})

test("an ignored name cannot hide a different, visible directory with a link", async (t) => {
  const { workspace, outside, run } = fixture(t)
  writeFileSync(join(workspace, ".gitignore"), "generated*/\n!generated-visible/\n")
  for (const name of ["generated", "generated-visible"]) {
    mkdirSync(join(workspace, name))
    symlinkSync(outside, join(workspace, name, "ref"), process.platform === "win32" ? "junction" : "dir")
  }
  const result = await run("git_status")
  assert.equal(result.is_error, true)
  assert.match(result.content, /link/i)
  assert.doesNotMatch(result.content, /other synthetic file|foreign\.txt|synthetic-only/)
})

test("ignored folders still check the index after an accented case-only parent rename", async (t) => {
  const { workspace, outside, home, git, run } = fixture(t)
  const original = join(workspace, "École")
  const renamed = join(workspace, "école")
  mkdirSync(join(original, "build", "item"), { recursive: true })
  writeFileSync(join(workspace, ".gitignore"), "build/\n")
  writeFileSync(join(original, "build", "item", "a.txt"), "tracked\n")
  git("add", "-f", "--", "École/build/item/a.txt")
  renameSync(join(original, "build", "item"), join(home, "old"))
  if (existsSync(renamed)) {
    renameSync(original, join(workspace, "temporary"))
    renameSync(join(workspace, "temporary"), renamed)
  }
  const parent = existsSync(renamed) ? renamed : original
  symlinkSync(outside, join(parent, "build", "item"), process.platform === "win32" ? "junction" : "dir")
  for (const result of [await run("git_status"), await run("git_diff")]) {
    assert.equal(result.is_error, true)
    assert.match(result.content, /link/i)
    assert.doesNotMatch(result.content, /other synthetic file|foreign\.txt|synthetic-only/)
  }
})

test("cancelled Git operations withhold results", async (t) => {
  const { workspace } = fixture(t)
  const controller = new AbortController()
  controller.abort()
  const result = await WORKSPACE_TOOLS.find((t) => t.name === "git_status")!.run(
    {},
    { agentId: "master", workspace, signal: controller.signal },
  )
  assert.equal(result.is_error, true)
  assert.doesNotMatch(result.content, /public\.txt/)
})

test("a case-only directory rename selects only the current file in the Git index", async (t) => {
  const { git, workspace, run } = fixture(t)
  const lower = join(workspace, "docs")
  if (!existsSync(lower)) {
    // On a case-sensitive volume these are separate actual files.
    mkdirSync(lower)
    writeFileSync(join(lower, "a.txt"), "local before\n")
    git("add", "docs/a.txt")
    writeFileSync(join(workspace, "Docs", "a.txt"), "different case content\n")
    writeFileSync(join(lower, "a.txt"), "local after\n")
    for (const staged of [false, true]) {
      const diff = await run("git_diff", { path: "docs/a.txt", staged })
      assert.match(diff.content, staged ? /local before/ : /local after/)
      assert.doesNotMatch(diff.content, /different case content|Docs\/a\.txt/)
    }
    return
  }
  writeFileSync(join(workspace, "Docs", "a.txt"), "staged contents\n")
  git("add", "Docs/a.txt")
  renameSync(join(workspace, "Docs"), join(workspace, "middle"))
  renameSync(join(workspace, "middle"), lower)
  writeFileSync(join(lower, "a.txt"), "edited contents\n")
  for (const staged of [false, true]) {
    const broad = await run("git_diff", { staged })
    const value = staged ? /\+staged contents/ : /\+edited contents/
    assert.match(broad.content, value)
    const diff = await run("git_diff", { path: "docs/a.txt", staged })
    assert.equal(!!diff.is_error, false, diff.content)
    assert.match(diff.content, value)
    assert.doesNotMatch(diff.content, /permitted change|public\.txt/)
  }
})

test("accented case-only renames select one literal file for staged and working tree patches", async (t) => {
  const { git, workspace, run } = fixture(t)
  const before = join(workspace, "Équipe [1]")
  const after = join(workspace, "équipe [1]")
  const other = join(workspace, "Équipe 1")
  mkdirSync(before)
  mkdirSync(other)
  const name = "À lire.txt"
  writeFileSync(join(before, name), "initial\n")
  writeFileSync(join(other, name), "unrelated\n")
  git("add", "--all")
  git("commit", "-qm", "accented names")
  writeFileSync(join(before, name), "staged accent\n")
  writeFileSync(join(other, name), "other folder\n")
  git("add", "--all")
  if (!existsSync(after)) {
    mkdirSync(after)
    writeFileSync(join(after, "à lire.txt"), "staged accent\n")
    git("add", "--all")
    writeFileSync(join(before, name), "other case\n")
  } else {
    renameSync(before, join(workspace, "middle"))
    renameSync(join(workspace, "middle"), after)
    renameSync(join(after, name), join(after, "intermediate"))
    renameSync(join(after, "intermediate"), join(after, "à lire.txt"))
  }
  writeFileSync(join(after, "à lire.txt"), "edited accent\n")
  writeFileSync(join(other, name), "other edit\n")
  for (const staged of [false, true]) {
    const expected = staged ? /\+staged accent/ : /\+edited accent/
    const broad = await run("git_diff", { staged })
    assert.match(broad.content, expected)
    const narrow = await run("git_diff", { path: "équipe [1]/à lire.txt", staged })
    assert.ok(!narrow.is_error, narrow.content)
    assert.match(narrow.content, expected)
    assert.doesNotMatch(narrow.content, /other folder|other edit|unrelated|other case|public\.txt/)
  }
})

test("Git reads retain deleted paths and clean literal directory diffs", async (t) => {
  const { home, workspace, run } = fixture(t)
  renameSync(join(workspace, "Docs", "a.txt"), join(home, "deleted"))
  for (const args of [{}, { path: "Docs" }, { path: "Docs/a.txt" }]) {
    const diff = await run("git_diff", args)
    assert.match(diff.content, /-first/)
  }
})
