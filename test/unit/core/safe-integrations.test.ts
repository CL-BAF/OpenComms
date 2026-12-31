/** Local installer regressions. Every write and simulated host file belongs to the temporary fixture. */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { test, type TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import { buildDesktopBundle } from "../../../src/adapters/claude-desktop/package.js"
import {
  opencodeInstallReport,
  OPENCODE_PLUGIN_REL,
  pluginBundleOptions,
  stripJsoncComments,
} from "../../../src/cli/install-opencode.js"
import { chatgptAdapter } from "../../../src/integrations/adapters/chatgpt.js"
import { claudeDesktopAdapter } from "../../../src/integrations/adapters/claude-desktop.js"
import { opencodeAdapter } from "../../../src/integrations/adapters/opencode.js"
import {
  applyProjectChanges,
  prepareOwnedFiles,
  projectFile,
  readProjectFile,
  removeProjectFile,
  writeProjectFile,
} from "../../../src/integrations/owned-files.js"

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "oc-safe-"))
  const projectDir = join(root, "test project")
  mkdirSync(projectDir)
  t.after(() => {
    assert.equal(dirname(root), resolve(tmpdir()))
    assert.ok(lstatSync(root).isDirectory())
    rmSync(root, { recursive: true, force: true })
  })
  return { root, ctx: { projectDir, currentVersion: "1.6.0" }, projectDir }
}

test("project file helpers reject path escapes, non-regular files, invalid UTF-8 and changed expectations", (t) => {
  const { projectDir } = fixture(t)
  for (const path of [
    "",
    ".",
    "..",
    "x/../../y",
    "..\\outside",
    "/absolute",
    "\\\\host\\share",
    "C:\\data",
    "data:stream",
    "dir/CON",
    "dir/nul.log",
    "name. ",
    "file\0name",
  ]) {
    assert.throws(() => projectFile(projectDir, path), /Unsafe/)
  }
  const folder = join(projectDir, "folder")
  mkdirSync(folder)
  assert.throws(() => writeProjectFile(projectDir, "folder", "x"))
  writeFileSync(join(projectDir, "bytes"), new Uint8Array([0xff, 0x80]))
  assert.throws(() => writeProjectFile(projectDir, "bytes", "replacement"))
  assert.equal(writeProjectFile(projectDir, "folder/settings", "first", null), true)
  assert.equal(writeProjectFile(projectDir, "folder/settings", "first", "first"), false)
  assert.throws(() => writeProjectFile(projectDir, "folder/settings", "new", null), /changed/)
  assert.throws(() => removeProjectFile(projectDir, "folder/settings", "old"), /changed/)
  assert.equal(readProjectFile(projectDir, "folder/settings"), "first")
  assert.deepEqual(readdirSync(folder), ["settings"])
})

test("a late write failure rolls back earlier changes and preserves the original settings", (t) => {
  const { projectDir } = fixture(t)
  writeProjectFile(projectDir, "settings", "original")
  assert.throws(() =>
    applyProjectChanges(projectDir, [
      { path: "settings", before: "original", after: "replacement" },
      { path: "collision", before: null, after: "ordinary file" },
      { path: "collision/child", before: null, after: "unreachable" },
    ]),
  )
  assert.equal(readProjectFile(projectDir, "settings"), "original")
  assert.deepEqual(readdirSync(projectDir), ["settings"])
})

test("owned package sources are read once per plan and all resolve before publishing any writes", (t) => {
  const { projectDir } = fixture(t)
  let reads = 0
  const prepare = () =>
    prepareOwnedFiles(projectDir, "test-adapter", {
      "files/program": () => "release " + ++reads,
      "files/setup": "guide",
    })
  const pending = prepare()
  assert.deepEqual(pending.missing, ["files/program", "files/setup"])
  assert.equal(reads, 0)
  const initial = pending.installChanges()
  assert.equal(reads, 1)
  assert.deepEqual(initial, pending.installChanges())
  assert.deepEqual(pending.install(), ["files/program", "files/setup"])
  assert.equal(reads, 1)
  const upgrade = prepare()
  assert.equal(reads, 2)
  assert.deepEqual(upgrade.outdated, ["files/program"])
  assert.deepEqual(upgrade.install(), ["files/program"])
  assert.equal(reads, 2)
  assert.equal(readProjectFile(projectDir, "files/program"), "release 2")
})

test("a missing packaged asset blocks the whole install before changing the project", (t) => {
  const { projectDir } = fixture(t)
  const pending = prepareOwnedFiles(projectDir, "test-adapter", {
    "files/program": () => "program",
    "files/setup": () => {
      throw new Error("Unavailable asset")
    },
  })
  const extra = [{ path: "settings", before: null, after: "enabled" }]
  assert.throws(() => pending.install(extra), /Unavailable asset/)
  assert.throws(() => pending.uninstall(extra), /Unavailable asset/)
  assert.deepEqual(readdirSync(projectDir), [])
})

test("ownership records support verified upgrades, interrupted repairs and user edits", (t) => {
  const { projectDir } = fixture(t)
  const plan = (value: string) =>
    prepareOwnedFiles(projectDir, "test-adapter", { "files/program": value, "files/setup": "guide" })
  assert.deepEqual(plan("first").install(), ["files/program", "files/setup"])
  const pending = plan("second")
  assert.deepEqual(pending.outdated, ["files/program"])
  writeProjectFile(projectDir, "files/program", "local changes")
  assert.throws(() => pending.install(), /changed/)
  assert.throws(() => plan("second").uninstall(), /edited/)
  assert.equal(readProjectFile(projectDir, "files/setup"), "guide")
  writeProjectFile(projectDir, "files/program", "first")
  assert.deepEqual(plan("second").install(), ["files/program"])
  assert.deepEqual(plan("second").install(), [])
  writeProjectFile(
    projectDir,
    ".opencomms/owned-files/test-adapter.json",
    '{"schema":1,"owner":"test-adapter","files":{"../other":"invalid"}}',
  )
  assert.throws(() => plan("third"), /Invalid ownership/)
  assert.equal(readProjectFile(projectDir, "files/program"), "second")
})

test("provider operations refuse symlinked directories and preserve linked targets", async (t) => {
  for (const [adapter, relativePath] of [
    [opencodeAdapter, ".opencode"],
    [claudeDesktopAdapter, "opencomms-claude-desktop"],
    [chatgptAdapter, "opencomms-chatgpt"],
    [opencodeAdapter, ".opencomms"],
    [claudeDesktopAdapter, ".opencomms"],
    [chatgptAdapter, ".opencomms"],
  ] as const) {
    const { root, ctx, projectDir } = fixture(t)
    const target = join(root, "sibling")
    mkdirSync(target)
    writeFileSync(join(target, "keep"), "untouched")
    symlinkSync(target, join(projectDir, relativePath), process.platform === "win32" ? "junction" : "dir")
    assert.equal((await adapter.detect(ctx)).status, "broken")
    for (const action of [adapter.install, adapter.repair, adapter.uninstall!]) {
      assert.equal((await action(ctx)).ok, false)
    }
    if (adapter === claudeDesktopAdapter) {
      assert.equal(buildDesktopBundle({ projectDir, outDir: join(projectDir, relativePath, "export") }).ok, false)
    }
    assert.deepEqual(readdirSync(target), ["keep"])
    assert.equal(readFileSync(join(target, "keep"), "utf8"), "untouched")
  }
})

test("a hardlinked config is preserved and blocks both installer and repair", async (t) => {
  const { projectDir, root, ctx } = fixture(t)
  const target = join(root, "settings")
  writeFileSync(target, "{}")
  linkSync(target, join(projectDir, "opencode.json"))
  assert.equal((await opencodeAdapter.install(ctx)).ok, false)
  assert.equal((await opencodeAdapter.repair(ctx)).ok, false)
  assert.equal(readFileSync(target, "utf8"), "{}")
  assert.deepEqual(readdirSync(projectDir), ["opencode.json"])
})

test("OpenCode validates every config before installing any files", async (t) => {
  for (const input of [
    "{",
    "null",
    "[]",
    "42",
    '{"plugin":{}}',
    '{"plugin":null}',
    '{"plugin":["p",3]}',
    '{"plugin":[,]}',
    '{"plugin":["a",,]}',
    '{"plugin":[],"plu\\u0067in":[]}',
    '{"plugin":[] /* missing close }',
    '{"plugins":["./v2"]}',
    '{"plugin":[["tuple",42]]}',
  ]) {
    const { projectDir, ctx } = fixture(t)
    const path = join(projectDir, "opencode.jsonc")
    writeFileSync(path, input)
    assert.equal((await opencodeAdapter.install(ctx)).ok, false, input)
    assert.equal((await opencodeAdapter.repair(ctx)).ok, false, input)
    assert.deepEqual(readdirSync(projectDir), ["opencode.jsonc"])
    assert.equal(readFileSync(path, "utf8"), input)
  }
})

test("OpenCode leaves custom plugin, helpers and registration intact even when content mentions OpenComms", async (t) => {
  const { projectDir, ctx } = fixture(t)
  const folder = join(projectDir, ".opencode/plugins")
  mkdirSync(folder, { recursive: true })
  const files = ["plugin.js", "engine.js", "store.js", "types.js"]
  for (const file of files) writeFileSync(join(folder, file), "// opencomms is not the owner")
  const config = JSON.stringify({ plugin: [OPENCODE_PLUGIN_REL, "other"] })
  writeFileSync(join(projectDir, "opencode.json"), config)
  for (const action of [
    opencodeAdapter.install,
    opencodeAdapter.update,
    opencodeAdapter.repair,
    opencodeAdapter.uninstall!,
  ]) {
    assert.equal((await action(ctx)).ok, false)
  }
  for (const file of files) assert.equal(readFileSync(join(folder, file), "utf8"), "// opencomms is not the owner")
  assert.equal(readProjectFile(projectDir, "opencode.json"), config)
})

test("JSONC round trips preserve comments, URLs, nested tuples, trailing commas and number precision", async (t) => {
  const { projectDir, ctx } = fixture(t)
  const file = "opencode.jsonc"
  const source = [
    "\uFEFF{",
    "  // operator comment",
    '  "$schema": "https://opencode.ai/config.json",',
    '  "nested": { "plugin": ["untouched"], "n": 100000000000000003, },',
    '  "plu\\u0067in": [/* retained */ ["user", {"url":"https://x/"}], "other",],',
    "} // end",
  ].join("\r\n")
  writeProjectFile(projectDir, file, source)
  const first = await opencodeAdapter.install(ctx)
  assert.equal(first.ok, true, first.warnings.join(" "))
  const after = readProjectFile(projectDir, file)!
  assert.equal(after.replace(`"${OPENCODE_PLUGIN_REL}",`, ""), source)
  assert.equal((await opencodeAdapter.verify(ctx)).ok, true)
  assert.deepEqual((await opencodeAdapter.install(ctx)).changedFiles, [])
  assert.equal((await opencodeAdapter.uninstall!(ctx)).ok, true)
  assert.equal(readProjectFile(projectDir, file), source)
})

test("OpenCode restores the original config shape and never deletes operator additions", async (t) => {
  for (const original of [
    null,
    "{}",
    '{"pluginsNested":{"plugin":"nested"}}',
    '{"plugin":"user-plugin"}',
    '{"plugin": []}',
    '{"plugin": ["unchanged", ["other",{"settings":1}]]}',
  ]) {
    const { projectDir, ctx } = fixture(t)
    if (original !== null) writeProjectFile(projectDir, "opencode.json", original)
    assert.equal((await opencodeAdapter.install(ctx)).ok, true)
    assert.equal((await opencodeAdapter.update(ctx)).ok, true)
    assert.equal((await opencodeAdapter.uninstall!(ctx)).ok, true)
    assert.equal(readProjectFile(projectDir, "opencode.json"), original)
  }
  const { projectDir, ctx } = fixture(t)
  await opencodeAdapter.install(ctx)
  writeProjectFile(projectDir, "opencode.json", JSON.stringify({ plugin: OPENCODE_PLUGIN_REL, unrelated: ["keep"] }))
  assert.equal((await opencodeAdapter.uninstall!(ctx)).ok, true)
  assert.deepEqual(JSON.parse(readProjectFile(projectDir, "opencode.json")!), { unrelated: ["keep"] })
})

test("OpenCode refuses duplicate or oversized settings without copying plugin bytes", async (t) => {
  const { projectDir, ctx } = fixture(t)
  for (const raw of [
    JSON.stringify({ plugin: [OPENCODE_PLUGIN_REL, OPENCODE_PLUGIN_REL] }),
    JSON.stringify({ settings: "0".repeat(4 * 1024 * 1024) }),
    JSON.stringify({ settings: Array.from({ length: 50010 }, () => 0) }),
  ]) {
    writeProjectFile(projectDir, "opencode.json", raw)
    assert.equal((await opencodeAdapter.install(ctx)).ok, false)
    assert.equal(readProjectFile(projectDir, "opencode.json"), raw)
    assert.deepEqual(readdirSync(projectDir), ["opencode.json"])
  }
})

test("OpenCode handles nested plugin text, config collisions and missing SEA assets safely", async (t) => {
  const { projectDir, ctx } = fixture(t)
  const source = '{"nested":{"plugin":"preserve"},"text":"/* quoted */",/*keep*/"nums":[1,2]}'
  writeProjectFile(projectDir, "opencode.jsonc", source)
  const noBundle = opencodeInstallReport({ ...pluginBundleOptions(), sea: true, targetProject: projectDir })
  assert.equal(noBundle.ok, false)
  assert.match(noBundle.lines.join(" "), /embedded/)
  assert.equal((await opencodeAdapter.install(ctx)).ok, true)
  const updated = JSON.parse(stripJsoncComments(readProjectFile(projectDir, "opencode.jsonc")!))
  assert.deepEqual(updated.plugin, [OPENCODE_PLUGIN_REL])
  assert.equal(updated.nested.plugin, "preserve")
  assert.equal(updated.text, "/* quoted */")
  writeProjectFile(projectDir, "opencode.json", "{}")
  assert.equal((await opencodeAdapter.uninstall!(ctx)).ok, false)
  assert.ok(existsSync(join(projectDir, OPENCODE_PLUGIN_REL)))
})

test("edited generated files prevent overwrites and accidental partial uninstall", async (t) => {
  for (const [adapter, file] of [
    [chatgptAdapter, "opencomms-chatgpt/mcp-streamable-server.mjs"],
    [claudeDesktopAdapter, "opencomms-claude-desktop/server/main.mjs"],
    [opencodeAdapter, OPENCODE_PLUGIN_REL],
  ] as const) {
    const { projectDir, ctx } = fixture(t)
    assert.equal((await adapter.install(ctx)).ok, true)
    writeProjectFile(projectDir, file, "// opencomms custom operator code")
    assert.equal((await adapter.detect(ctx)).status, "broken")
    for (const action of [adapter.install, adapter.update, adapter.repair, adapter.uninstall!]) {
      const report = await action(ctx)
      assert.equal(report.ok, false)
      assert.deepEqual(report.changedFiles, [])
      assert.equal(readProjectFile(projectDir, file), "// opencomms custom operator code")
    }
  }
})

test("uninstall only removes generated files while preserving private deployment and bundle files", async (t) => {
  for (const [adapter, file] of [
    [chatgptAdapter, "opencomms-chatgpt/oauth/issuer.conf"],
    [claudeDesktopAdapter, "opencomms-claude-desktop/server/user.txt"],
  ] as const) {
    const { projectDir, ctx } = fixture(t)
    assert.equal((await adapter.install(ctx)).ok, true)
    writeProjectFile(projectDir, file, "fixture-private")
    const result = await adapter.uninstall!(ctx)
    assert.equal(result.ok, true, result.warnings.join(" "))
    assert.match(result.warnings.join(" "), /preserved/)
    assert.equal(result.changedFiles.length, 2)
    assert.equal(readProjectFile(projectDir, file), "fixture-private")
    assert.equal((await adapter.detect(ctx)).status, "absent")
    assert.deepEqual((await adapter.uninstall!(ctx)).changedFiles, [])
  }
})

test("source installer delegates to the compiled installer in its own checkout", (t) => {
  const { root, projectDir } = fixture(t)
  const source = join(root, "source")
  const compiled = fileURLToPath(new URL("../../../src/", import.meta.url))
  mkdirSync(source)
  writeProjectFile(source, "package.json", '{"name":"opencomms","type":"module"}')
  writeProjectFile(source, "dist/plugin.bundled.js", "// packaged fixture")
  writeProjectFile(
    source,
    "dist/adapter-checksums.json",
    JSON.stringify({
      "opencode-plugin-bundle": createHash("sha256").update("// packaged fixture").digest("hex"),
    }),
  )
  const script = join(source, "install.mjs")
  copyFileSync(resolve(compiled, "../../install.mjs"), script)
  for (const relative of [
    "cli/install-opencode.js",
    "cli/adapter-resources.js",
    "cli/paths.js",
    "core/atomic-file.js",
    "core/json-document.js",
    "version-constants.js",
    "integrations/owned-files.js",
  ]) {
    const dest = join(source, "dist", relative)
    mkdirSync(dirname(dest), { recursive: true })
    copyFileSync(join(compiled, relative), dest)
  }
  const run = () =>
    spawnSync(process.execPath, [script, projectDir], { cwd: projectDir, timeout: 5000, encoding: "utf8" })
  writeProjectFile(projectDir, "opencode.jsonc", "{broken")
  assert.equal(run().status, 1)
  assert.deepEqual(readdirSync(projectDir), ["opencode.jsonc"])
  writeProjectFile(projectDir, "opencode.jsonc", "{/*must survive*/}")
  writeProjectFile(projectDir, ".opencode/plugins/store.js", "custom")
  const installed = run()
  assert.equal(installed.status, 0, installed.stderr)
  assert.equal(readProjectFile(projectDir, OPENCODE_PLUGIN_REL), "// packaged fixture")
  assert.equal(readProjectFile(projectDir, ".opencode/plugins/store.js"), "custom")
  assert.ok(readProjectFile(projectDir, "opencode.jsonc")!.includes("/*must survive*/"))
})
