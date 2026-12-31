import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { PermissionManager } from "../../../src/runtime/permissions.js"
import { realWorkspace, workspacePath, WORKSPACE_TOOLS } from "../../../src/runtime/tools.js"

function project(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "oc-file-policy-"))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const workspace = realWorkspace(root)
  mkdirSync(join(root, "Private"))
  writeFileSync(join(root, "Private", "report.txt"), "private fixture")
  writeFileSync(join(root, "public.txt"), "public fixture")
  const state = join(workspace, ".opencomms", "runtime")
  const manager = new PermissionManager(state)
  const agent = {
    id: "master",
    name: "Coordinator",
    profile: "standard" as const,
    execution_mode: "autonomous" as const,
  }
  const ctx = { agentId: agent.id, workspace, signal: new AbortController().signal }
  const tool = (name: string) => WORKSPACE_TOOLS.find((t) => t.name === name)!
  const check = (name: string, path: string) =>
    manager.check(agent, name, tool(name).category, tool(name).describe({ path }, ctx))
  return { root, state, manager, agent, workspace, ctx, tool, check }
}

test("a reviewed target is checked on the opened file before truncation, including equal-length replacements", async (t) => {
  const { workspace, ctx, tool } = project(t)
  const path = "public.txt",
    full = join(workspace, path)
  const args = { path, content: "attempt", old_text: "fixture", new_text: "change" }
  const prior = tool("write_file").describe(args, ctx).fileTarget!
  const edit = tool("edit_file").describe(args, ctx).fileTarget!
  renameSync(full, join(workspace, "prior.txt"))
  writeFileSync(full, "recent fixture")
  await assert.rejects(tool("write_file").run(args, { ...ctx, fileTarget: prior }), /changed/)
  await assert.rejects(tool("edit_file").run(args, { ...ctx, fileTarget: edit }), /changed/)
  assert.equal(readFileSync(full, "utf8"), "recent fixture")
  const created = { path: "new.txt", content: "attempt" }
  const target = tool("write_file").describe(created, ctx).fileTarget!
  writeFileSync(join(workspace, created.path), "concurrent")
  await assert.rejects(tool("write_file").run(created, { ...ctx, fileTarget: target }), /EEXIST/)
  assert.equal(readFileSync(join(workspace, created.path), "utf8"), "concurrent")
})

test("new file policies accept a canonical workspace path or prefix and reject ambiguous rules before saving", (t) => {
  const { manager, workspace, check } = project(t)
  for (const scope of [
    "Private\\report.txt",
    "private\\*",
    "./Private/report.txt",
    join(workspace, "Private", "report.txt"),
    "/Private/report.txt",
    "Private/",
    "Private/../x",
    "../x",
    "x//z",
    "d:/x",
    "PRIVAT~1.TXT",
    "*.txt",
  ]) {
    assert.throws(() => manager.addRule({ agent: "*", tool: "*", scope, effect: "deny" }), /workspace-relative/, scope)
  }
  assert.equal(manager.view().rules.length, 0)
  manager.addRule({ agent: "*", tool: "*", scope: "Private/*", effect: "deny" })
  assert.equal(check("read_file", "./Private/report.txt").effect, "deny")
  assert.equal(check("read_file", "public.txt").effect, "allow")
  assert.equal(check("write_file", "Private/new.txt").effect, "deny")
  assert.doesNotThrow(() => manager.addRule({ agent: "*", tool: "run_command", scope: "./script", effect: "deny" }))
})

test("restrictive file policy covers case and Unicode aliases without widening a standing allow", (t) => {
  const { manager, agent, check } = project(t)
  const rule = (scope: string, effect: "ask" | "allow" | "deny") =>
    manager.addRule({ agent: "*", tool: "*", scope, effect })
  const ask = rule("private/REPORT.txt", "ask")
  assert.equal(check("read_file", "Private/report.txt").effect, "ask")
  manager.revoke(ask.id)
  rule("private/REPORT.txt", "allow")
  assert.equal(check("write_file", "Private/report.txt").effect, "ask")
  rule("private/report.txt", "deny")
  assert.equal(check("read_file", "Private/report.txt").effect, "deny")
  rule("données/*", "deny")
  const file = "donne\u0301es/report.txt"
  assert.equal(
    manager.check(agent, "read_file", "read", { operation: "read_file", scope: file, summary: "", resources: [file] })
      .effect,
    "deny",
  )
})

test("legacy deny rules use portable separators and ambiguous saved allows never grant access", (t) => {
  const { manager, state, agent, ctx, tool } = project(t)
  manager.addRule({ agent: "*", tool: "*", scope: "Private/*", effect: "deny" })
  const file = join(state, "permissions.json")
  const doc = JSON.parse(readFileSync(file, "utf8"))
  for (const old of [
    "Private\\report.txt",
    "private\\*",
    "./private/report.txt",
    "/Private/report.txt",
    "D:\\old\\Private\\report.txt",
  ]) {
    doc.rules[0].scope = old
    writeFileSync(file, JSON.stringify(doc))
    const pm = new PermissionManager(state)
    const args = { path: "Private/report.txt" }
    const desc = tool("read_file").describe(args, ctx)
    assert.equal(pm.check(agent, "read_file", "read", desc).effect, "deny", old)
  }
  doc.rules[0].scope = "Private\\*"
  doc.rules[0].effect = "allow"
  writeFileSync(file, JSON.stringify(doc))
  const pm = new PermissionManager(state)
  assert.equal(
    pm.check(agent, "write_file", "write", tool("write_file").describe({ path: "Private/report.txt" }, ctx)).effect,
    "ask",
  )
})

test("file paths bind to the on-disk workspace name and reject ambiguous links", (t) => {
  const { workspace, check, manager } = project(t)
  const file = join(workspace, "Private", "report.txt")
  const hard = join(workspace, "second.txt")
  linkSync(file, hard)
  assert.throws(() => workspacePath(workspace, "second.txt"), /link/i)
  assert.throws(() => workspacePath(workspace, "Private/report.txt", true), /link/i)
  rmSync(hard)
  symlinkSync(join(workspace, "Private"), join(workspace, "alias"), process.platform === "win32" ? "junction" : "dir")
  assert.throws(() => workspacePath(workspace, "alias/report.txt"), /link/i)
  assert.throws(() => workspacePath(workspace, "alias/new.txt", true), /link/i)
  assert.equal(workspacePath(workspace, "Private/sub/../report.txt").rel, "Private/report.txt")
  manager.addRule({ agent: "*", tool: "*", scope: "Private/report.txt", effect: "deny" })
  assert.equal(check("read_file", file).effect, "deny")
  if (process.platform === "win32") {
    assert.equal(workspacePath(workspace, "private/REPORT.TXT").rel, "Private/report.txt")
    for (const target of ["Private/report.txt.", "Private/report.txt ", "Private/report.txt:other", "NUL.txt"])
      assert.throws(() => workspacePath(workspace, target))
  }
})

test("a parent review cannot satisfy a separate ask rule for a descendant", (t) => {
  const { manager, agent, check } = project(t)
  const supervised = { ...agent, execution_mode: "supervised" as const }
  const included = (child: string) => manager.includesChild(supervised, "search_files", ".", child)
  assert.equal(included("Private/report.txt"), true)
  manager.addRule({ agent: "another", tool: "*", scope: "public.txt", effect: "deny" })
  assert.equal(check("git_status", ".").effect, "allow")
  manager.addRule({ agent: "*", tool: "*", scope: "private/report.txt", effect: "ask" })
  assert.equal(included("Private/report.txt"), false)
  assert.equal(included("public.txt"), true)
  assert.equal(check("git_diff", ".").effect, "deny")
  assert.equal(check("git_diff", "Private").effect, "deny")
  assert.equal(check("git_diff", "Private/report.txt").effect, "ask")
  assert.equal(check("git_diff", "public.txt").effect, "allow")
  manager.addRule({ agent: "*", tool: "search_files", scope: "*", effect: "ask" })
  assert.equal(included("public.txt"), true)
  assert.equal(included("Private/report.txt"), false)
})

test("only a folder approval covering every matching Ask permits a child, in either rule order", (t) => {
  for (const parent of [".", "Private"])
    for (const tool of ["list_directory", "search_files"])
      for (const reverse of [false, true]) {
        const { manager, agent } = project(t)
        const broad = { agent: "*", tool: "*", effect: "ask" as const, scope: parent === "." ? "*" : "Private/*" }
        const narrow = { agent: agent.id, tool, effect: "ask" as const, scope: "private/REPORT.txt" }
        const rules = reverse ? [narrow, broad] : [broad, narrow]
        for (const rule of rules) manager.addRule(rule)
        const included = (child: string) => manager.includesChild(agent, tool, parent, child)
        assert.equal(included("Private/report.txt"), false, [parent, tool, reverse].join(" "))
        assert.equal(included("Private/ordinary.txt"), true)
        assert.equal(manager.includesChild({ ...agent, id: "someone_else" }, tool, parent, "Private/report.txt"), true)
        assert.equal(
          manager.includesChild(
            agent,
            tool === "list_directory" ? "search_files" : "list_directory",
            parent,
            "Private/report.txt",
          ),
          true,
        )
      }
})

test("a session search grant includes other Ask paths for that tool and agent but never overrides a denial", async (t) => {
  for (const choice of ["once", "scope", "session"] as const) {
    const { manager, agent, ctx, tool } = project(t)
    const name = "search_files"
    const search = tool(name)
    const args = { path: "Private", pattern: "fixture" }
    const descriptor = search.describe(args, ctx)
    for (const scope of ["*", "Private/report.txt"]) manager.addRule({ agent: "*", tool: "*", scope, effect: "ask" })
    const pending = manager.request(agent, name, "read", descriptor, args, "check scope")
    assert.equal(manager.decide(pending.request.id, choice), null)
    assert.equal((await pending.decision).allowed, true)
    const run = () =>
      search.run(args, {
        ...ctx,
        includeChild: (child) => manager.includesChild(agent, name, descriptor.scope, child),
      })
    assert.equal((await run()).content.includes("private fixture"), choice === "session")
    const outside = search.describe({ ...args, path: "public.txt" }, ctx)
    assert.equal(manager.check(agent, name, "read", outside).effect, choice === "session" ? "allow" : "ask")
    assert.equal(manager.check({ ...agent, id: "other" }, name, "read", outside).effect, "ask")
    assert.equal(manager.check(agent, "read_file", "read", outside).effect, "ask")
    manager.addRule({ agent: "*", tool: name, scope: "Private/report.txt", effect: "deny" })
    assert.doesNotMatch((await run()).content, /private fixture/)
  }
})

test("a prior explicit allow keeps its precedence for a child, but never defeats a denial", (t) => {
  const { manager, agent } = project(t)
  const applies = { agent: agent.id, tool: "search_files", scope: "Private/report.txt" }
  manager.addRule({ ...applies, effect: "allow" })
  manager.addRule({ ...applies, scope: "*", effect: "ask" })
  manager.addRule({ ...applies, effect: "ask" })
  const included = () => manager.includesChild(agent, applies.tool, ".", applies.scope)
  assert.equal(included(), true)
  manager.addRule({ ...applies, effect: "deny" })
  assert.equal(included(), false)
})

test("an existing file can replace a tracked directory without disclosing its prior contents", async (t) => {
  const { workspace, manager, check, tool, ctx } = project(t)
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", workspace, "-c", "core.autocrlf=false", ...args], { stdio: "pipe", windowsHide: true })
  git("init", "-q")
  const name = "entry[1]"
  const file = join(workspace, name)
  mkdirSync(file)
  mkdirSync(join(file, "nested"))
  writeFileSync(join(file, "secret.txt"), "restricted history")
  writeFileSync(join(file, "nested", "secret.txt"), "restricted deep history")
  writeFileSync(join(workspace, "entry1"), "restricted sibling")
  git("add", "-A")
  rmSync(join(file, "secret.txt"))
  rmSync(join(file, "nested", "secret.txt"))
  rmSync(file, { recursive: true })
  writeFileSync(file, "current public content")
  writeFileSync(join(workspace, "entry1"), "changed sibling")
  manager.addRule({ agent: "*", tool: "*", scope: "secret.txt", effect: "deny" })
  assert.equal(check("git_diff", name).effect, "allow")
  const diff = await tool("git_diff").run({ path: name }, ctx)
  assert.doesNotMatch(diff.content, /restricted|secret|sibling/)
  assert.ok(!diff.is_error, diff.content)
  git("add", "-A")
  const staged = await tool("git_diff").run({ path: name, staged: true }, ctx)
  assert.doesNotMatch(staged.content, /restricted|secret|sibling/)
  assert.match(staged.content, /current public content/)
  const nested = await tool("git_diff").run({ path: "Private/report.txt", staged: true }, ctx)
  assert.match(nested.content, /private fixture/)
  assert.doesNotMatch(nested.content, /restricted|secret|sibling|current public/)
})

test("retained migration backups and current state stay outside file tools at every depth", async (t) => {
  const { workspace, ctx, tool } = project(t)
  for (const folder of [".opencode-comms", "Private/.OpenCode-Comms", ".opencomms", "Private/.OpenComms"]) {
    mkdirSync(join(workspace, folder), { recursive: true })
    const path = folder + "/internal.txt"
    writeFileSync(join(workspace, path), "migration-marker")
    for (const name of ["read_file", "write_file", "edit_file", "search_files", "list_directory", "git_diff"]) {
      assert.throws(() => tool(name).describe({ path, content: "new" }, ctx), /OpenComms state/, name)
    }
  }
  const list = await tool("list_directory").run({ recursive: true }, ctx)
  assert.match(list.content, /public\.txt/)
  assert.doesNotMatch(list.content, /internal|comms/i)
  const matches = await tool("search_files").run({ pattern: "migration-marker|public fixture" }, ctx)
  assert.match(matches.content, /public fixture/)
  assert.doesNotMatch(matches.content, /migration-marker|internal\.txt/)
})

test("a profile inside the workspace stays private across file tools and staged Git changes", async (t) => {
  const { workspace, ctx, tool } = project(t)
  const previous = process.env.OPENCOMMS_CONFIG_DIR
  t.after(() => {
    if (previous === undefined) delete process.env.OPENCOMMS_CONFIG_DIR
    else process.env.OPENCOMMS_CONFIG_DIR = previous
  })
  const base = "Private/local [profile]"
  const profile = join(workspace, base)
  process.env.OPENCOMMS_CONFIG_DIR = profile
  const path = base + "/network/account.txt"
  assert.throws(() => workspacePath(workspace, path, true), /OpenComms state/)
  mkdirSync(join(profile, "network"), { recursive: true })
  writeFileSync(join(workspace, path), "staged profile marker")
  writeFileSync(join(workspace, base + ".md"), "public guide")
  assert.throws(() => workspacePath(profile, "network/account.txt"), /OpenComms state/)
  for (const name of ["read_file", "write_file", "edit_file", "search_files", "list_directory", "git_diff"]) {
    assert.throws(() => tool(name).describe({ path, content: "new" }, ctx), /OpenComms state/, name)
  }
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", workspace, "-c", "core.autocrlf=false", ...args], { stdio: "pipe", windowsHide: true })
  git("init", "-q")
  git("add", "-f", "Private", "public.txt")
  writeFileSync(join(workspace, path), "changed profile marker")
  writeFileSync(join(workspace, base + ".md"), "changed public guide")
  for (const [name, params] of [
    ["list_directory", { recursive: true }],
    ["search_files", { pattern: "marker|guide" }],
    ["git_status", {}],
    ["git_diff", { staged: true }],
    ["git_diff", { path: "Private" }],
  ] as const) {
    const result = await tool(name).run(params, ctx)
    assert.ok(!result.is_error, name + " " + result.content)
    assert.doesNotMatch(result.content, /account|marker|network|profile\]\//, name)
    assert.match(result.content, /local \[profile\]\.md/, name)
  }
  const alias = join(workspace, "alias")
  symlinkSync(profile, alias, process.platform === "win32" ? "junction" : "dir")
  process.env.OPENCOMMS_CONFIG_DIR = alias
  assert.throws(() => workspacePath(workspace, path), /OpenComms state/)
  const matches = await tool("search_files").run({ pattern: "marker|guide" }, ctx)
  assert.doesNotMatch(matches.content, /account|marker/)
  assert.match(matches.content, /public guide/)
})

test("Git summaries stay inside the selected workspace and exclude OpenComms data, including staged changes", async (t) => {
  const { workspace, ctx, tool } = project(t)
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", workspace, "-c", "core.autocrlf=false", ...args], { stdio: "pipe", windowsHide: true })
  git("init", "-q")
  for (const folder of [".opencode-comms", "Private/.OpenCode-Comms", ".opencomms", "Private/.OpenComms"]) {
    mkdirSync(join(workspace, folder), { recursive: true })
    const internal = join(workspace, folder, "internal.txt")
    writeFileSync(internal, "private staged marker")
    git("add", "-f", folder + "/internal.txt", "public.txt")
    writeFileSync(internal, "private unstaged marker")
  }
  writeFileSync(join(workspace, "public.txt"), "public unstaged marker")
  for (const staged of [false, true]) {
    const diff = await tool("git_diff").run({ staged }, ctx)
    assert.doesNotMatch(diff.content, /internal\.txt|private/)
    assert.match(diff.content, /public\.txt/)
  }
  const status = await tool("git_status").run({}, ctx)
  assert.doesNotMatch(status.content, /\.opencomms|internal\.txt/)
  assert.match(status.content, /public\.txt/)
})

test("Windows native names are resolved before the file policy check", { skip: process.platform !== "win32" }, (t) => {
  const { workspace, check, manager } = project(t)
  const name = "long project filename.txt"
  const full = join(workspace, name)
  writeFileSync(full, "fictional")
  manager.addRule({ agent: "*", tool: "*", scope: name, effect: "deny" })
  const short = execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$file=(New-Object -ComObject Scripting.FileSystemObject).GetFile($env:OC_TEST_FILE); [Console]::Write($file.ShortName)",
    ],
    { cwd: workspace, env: { ...process.env, OC_TEST_FILE: full }, windowsHide: true, encoding: "utf8" },
  ).trim()
  if (!short || short === name) return t.skip("no alternate name on this volume")
  assert.equal(workspacePath(workspace, short).rel, name)
  assert.equal(check("read_file", short).effect, "deny")
})
