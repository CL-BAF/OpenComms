/**
 * Settings are one user-wide document that several processes may change (OC21-A15: S5, R02, G02).
 *
 * Everything is synthetic: private temporary folders, a scripted provider, fixed marker strings and no network. Child
 * processes only run the settings module against those folders. No real settings, credentials or provider are used.
 */
import assert from "node:assert/strict"
import { spawn, type ChildProcess } from "node:child_process"
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { PassThrough } from "node:stream"
import { test, type TestContext } from "node:test"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import { RuntimeHost } from "../../../src/runtime/host.js"
import { runBridge, type BridgeDeps } from "../../../src/orchestrator/bridge.js"
import { handleRuntimeCommand } from "../../../src/runtime/operations.js"
import { NativeRuntime, RuntimeError } from "../../../src/runtime/runtime.js"
import {
  commitSettings,
  defaultSettings,
  loadSettings,
  readSettings,
  saveSettings,
  SETTINGS_LIMIT,
  settingsFile,
  SettingsError,
  settingsRevision,
  validSettings,
  validTemplate,
  type RuntimeSettings,
} from "../../../src/runtime/settings.js"
import { lastUser, ScriptedAdapter, type Script } from "./scripted-provider.js"

const MARKER = "SAMPLE-TEXT-ONLY-WHEN-READ-IS-ALLOWED"
const settle = (ms = 80) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() > until) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** A private folder holding the settings file (and nothing else yet). */
function folder(t: TestContext): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), "oc-settings-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return { dir, file: join(dir, "runtime-settings.json") }
}

const reason = (action: () => unknown): string | undefined => {
  try {
    action()
  } catch (error) {
    if (error instanceof SettingsError) return error.reason
    throw error
  }
  return undefined
}

const set = (patch: (s: RuntimeSettings) => void) => (fresh: RuntimeSettings) => {
  patch(fresh)
  return fresh
}

// ---------------------------------------------------------------------------------------------------------------
// Revisions, passive reads, no-op writes

test("a revision is opaque, absent for a missing file, and follows the stored document", (t) => {
  const { dir, file } = folder(t)
  const before = readdirSync(dir)
  assert.equal(settingsRevision(file), "absent")
  assert.deepEqual(readSettings(file), { settings: defaultSettings(), revision: "absent" })
  assert.deepEqual(readdirSync(dir), before, "reading created nothing")

  const first = commitSettings(
    file,
    set((s) => (s.runtime.max_agents = 9)),
  )
  assert.equal(first.changed, true)
  assert.match(first.revision, /^sr1_[0-9a-f]{64}$/, "opaque and not a bare content hash")
  assert.equal(settingsRevision(file), first.revision)
  assert.equal(readSettings(file).revision, first.revision)
  const second = commitSettings(
    file,
    set((s) => (s.runtime.max_agents = 10)),
  )
  assert.notEqual(second.revision, first.revision)
  assert.equal(loadSettings(file).runtime.max_agents, 10)
})

test("empty, unchanged and replayed-default writes never save or create anything", (t) => {
  const { dir, file } = folder(t)
  const nested = join(dir, "not-yet", "runtime-settings.json")
  // Nothing stored: a change that leaves the defaults creates neither the file nor its folder nor a lock.
  const empty = commitSettings(nested, (fresh) => fresh)
  assert.deepEqual({ changed: empty.changed, revision: empty.revision }, { changed: false, revision: "absent" })
  assert.equal(existsSync(join(dir, "not-yet")), false)
  const replay = commitSettings(nested, () => defaultSettings())
  assert.equal(replay.changed, false)
  assert.equal(existsSync(join(dir, "not-yet")), false)
  // A replayed default view cannot restore old values once the file exists: the revision "absent" is stale.
  commitSettings(
    file,
    set((s) => (s.runtime.max_agents = 7)),
  )
  assert.equal(
    reason(() => commitSettings(file, () => defaultSettings(), { expected: "absent" })),
    "conflict",
  )
  assert.equal(loadSettings(file).runtime.max_agents, 7)
  // An unchanged change leaves the file exactly as it was.
  const bytes = readFileSync(file)
  const mtime = statSync(file).mtimeMs
  const same = commitSettings(file, (fresh) => fresh)
  assert.equal(same.changed, false)
  assert.deepEqual(readFileSync(file), bytes)
  assert.equal(statSync(file).mtimeMs, mtime)
})

test("S5: a writer that read earlier cannot erase another writer's setting, and a stale replacement is refused", (t) => {
  const { file } = folder(t)
  // Both "hosts" read max_agents=8 from a clean config.
  const seenByA = readSettings(file)
  const seenByB = readSettings(file)
  commitSettings(
    file,
    set((s) => (s.runtime.max_agents = 10)),
  ) // A saves 10
  // B changes only max_message_hops, applied to what is stored now: A's 10 survives.
  commitSettings(
    file,
    set((s) => (s.runtime.max_message_hops = 7)),
  )
  const stored = loadSettings(file)
  assert.equal(stored.runtime.max_agents, 10)
  assert.equal(stored.runtime.max_message_hops, 7)
  // A full replacement made from B's stale view is refused with the current revision, and writes nothing.
  const before = readFileSync(file)
  let conflict: SettingsError | undefined
  try {
    commitSettings(file, () => seenByB.settings, { expected: seenByB.revision })
  } catch (error) {
    conflict = error as SettingsError
  }
  assert.equal(conflict?.reason, "conflict")
  assert.equal(conflict?.revision, settingsRevision(file), "the current revision comes back")
  assert.deepEqual(readFileSync(file), before)
  void seenByA
})

// ---------------------------------------------------------------------------------------------------------------
// Real writers

const settingsModule = pathToFileURL(join(import.meta.dirname, "..", "..", "..", "src", "runtime", "settings.js")).href

/** Eight child processes, a start barrier, bounded waits, and no survivors. */
async function eightWriters(
  t: TestContext,
  file: string,
  mode: "disjoint" | "same-revision",
  expected?: string,
): Promise<Array<{ ok: boolean; reason?: string }>> {
  const script = `
    import { commitSettings } from ${JSON.stringify(settingsModule)}
    const [file, index, mode, expected] = process.argv.slice(1)
    const fields = [
      (s) => (s.runtime.max_agents = 11),
      (s) => (s.runtime.max_concurrent_turns = 5),
      (s) => (s.runtime.max_deploy_depth = 3),
      (s) => (s.runtime.max_message_hops = 17),
      (s) => (s.runtime.max_messages_per_turn = 13),
      (s) => (s.defaults.context_window = 50000),
      (s) => (s.master.model = "model-eight"),
      (s) => (s.ui.show_reasoning = true),
    ]
    const change = mode === "disjoint"
      ? (s) => { fields[Number(index)](s); return s }
      : (s) => { s.runtime.max_agents = 20 + Number(index); return s }
    process.stdout.write("ready\\n")
    await new Promise((resolve) => process.stdin.once("data", resolve))
    let out
    for (let i = 0; i < 400; i++) {
      try {
        const done = commitSettings(file, change, expected ? { expected } : {})
        out = { ok: true, changed: done.changed }
        break
      } catch (error) {
        const reason = error && error.reason
        if (reason === "busy") continue // nothing was written: the same change is simply asked again
        out = { ok: false, reason: reason ?? String(error).slice(0, 80) }
        break
      }
    }
    process.stdout.write(JSON.stringify(out) + "\\n", () => process.exit(0))
  `
  const children: ChildProcess[] = []
  t.after(() => {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
  })
  const lines = Array.from({ length: 8 }, () => "")
  const errors = Array.from({ length: 8 }, () => "")
  const closed: Promise<void>[] = []
  for (let i = 0; i < 8; i++) {
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", script, file, String(i), mode, expected ?? ""],
      {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    )
    children.push(child)
    child.stdout!.on("data", (chunk: Buffer) => (lines[i] += chunk.toString()))
    child.stderr!.on("data", (chunk: Buffer) => (errors[i] += chunk.toString().slice(0, 300)))
    child.stdin!.on("error", () => undefined)
    closed.push(new Promise((resolve) => child.once("close", () => resolve())))
  }
  const until = async (check: () => boolean, what: string, ms: number) => {
    const deadline = Date.now() + ms
    while (!check()) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what} | ${errors.join(" | ")}`)
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }
  await until(() => lines.every((text) => text.includes("ready")), "every writer to be ready", 30_000)
  for (const child of children) child.stdin!.write("go\n")
  await until(() => lines.every((text) => text.includes('"ok"')), "every writer to answer", 60_000)
  await Promise.race([
    Promise.all(closed),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("a writer did not exit")), 15_000).unref()),
  ])
  return lines.map((text) => JSON.parse(text.trim().split("\n").at(-1)!) as { ok: boolean; reason?: string })
}

test("eight independent writers each change a different field: every update survives", async (t) => {
  const { file } = folder(t)
  const answers = await eightWriters(t, file, "disjoint")
  assert.ok(
    answers.every((answer) => answer.ok),
    JSON.stringify(answers),
  )
  const stored = loadSettings(file)
  assert.equal(stored.runtime.max_agents, 11)
  assert.equal(stored.runtime.max_concurrent_turns, 5)
  assert.equal(stored.runtime.max_deploy_depth, 3)
  assert.equal(stored.runtime.max_message_hops, 17)
  assert.equal(stored.runtime.max_messages_per_turn, 13)
  assert.equal(stored.defaults.context_window, 50000)
  assert.equal(stored.master.model, "model-eight")
  assert.equal(stored.ui.show_reasoning, true)
})

test("eight writers holding one revision: exactly one applies and seven are refused as stale", async (t) => {
  const { file } = folder(t)
  commitSettings(
    file,
    set((s) => (s.runtime.max_agents = 6)),
  )
  const expected = settingsRevision(file)
  const answers = await eightWriters(t, file, "same-revision", expected)
  assert.equal(answers.filter((answer) => answer.ok).length, 1, JSON.stringify(answers))
  assert.equal(
    answers.filter((answer) => !answer.ok && answer.reason === "conflict").length,
    7,
    JSON.stringify(answers),
  )
  assert.ok(loadSettings(file).runtime.max_agents >= 20, "the one winner's value is what is stored")
})

test("a busy lock is reported at once when asked not to wait, and nothing is written", async (t) => {
  const { dir, file } = folder(t)
  commitSettings(
    file,
    set((s) => (s.runtime.max_agents = 5)),
  )
  const lockModule = pathToFileURL(join(import.meta.dirname, "..", "..", "..", "src", "core", "project-lock.js")).href
  const holder = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { withProjectLockSync } from ${JSON.stringify(lockModule)}
       withProjectLockSync(process.argv[1], () => { process.stdout.write("held\\n"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2500) })`,
      dir,
    ],
    { stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
  )
  const closed = new Promise<void>((resolve) => holder.once("close", () => resolve()))
  t.after(() => {
    if (holder.exitCode === null && holder.signalCode === null) holder.kill("SIGKILL")
  })
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("the lock holder did not start")), 15_000)
    holder.stdout!.once("data", () => {
      clearTimeout(timer)
      resolve()
    })
  })
  const before = readFileSync(file)
  const started = Date.now()
  assert.equal(
    reason(() =>
      commitSettings(
        file,
        set((s) => (s.runtime.max_agents = 6)),
        { wait: false },
      ),
    ),
    "busy",
  )
  assert.ok(Date.now() - started < 1000, `a busy lock cost ${Date.now() - started} ms of waiting`)
  assert.deepEqual(readFileSync(file), before, "nothing was written")
  holder.kill("SIGKILL")
  await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 10_000).unref())])
  // With the holder gone the same change applies.
  const mutex = (await import("node:fs")).readdirSync(dir)
  void mutex
  const retried = (() => {
    for (let i = 0; i < 400; i++) {
      try {
        return commitSettings(
          file,
          set((s) => (s.runtime.max_agents = 6)),
        )
      } catch (error) {
        if (!(error instanceof SettingsError && error.reason === "busy")) throw error
      }
    }
    throw new Error("the lock never cleared")
  })()
  assert.equal(retried.settings.runtime.max_agents, 6)
})

// ---------------------------------------------------------------------------------------------------------------
// Size, damage and links

/** Settings whose pretty JSON is exactly `target` bytes, made of one disabled server with many long arguments. */
function sized(target: number, filler = "a"): RuntimeSettings {
  const base = defaultSettings()
  base.mcp_servers = [{ id: "inert", command: "x", args: [], env: {}, enabled: false }]
  const argument = (n: number) => filler.repeat(n)
  const measure = (args: string[]) => {
    const doc = structuredClone(base)
    doc.mcp_servers[0]!.args = args
    return { doc, size: Buffer.byteLength(JSON.stringify(validSettings(doc), null, 2) + "\n") }
  }
  // Fill whole arguments, then one last argument whose length lands exactly on the target.
  const args: string[] = []
  for (;;) {
    const next = measure([...args, argument(4000)])
    if (next.size >= target || args.length > 2000) break
    args.push(argument(4000))
  }
  const { size } = measure([...args, ""])
  const bytesPer = Buffer.byteLength(filler)
  const missing = target - size
  assert.ok(missing >= 0 && missing % bytesPer === 0, "the filler divides the gap")
  return measure([...args, argument(missing / bytesPer)]).doc
}

test("the stored document is limited to 4 MiB including formatting, and refused before anything is replaced", (t) => {
  const { file } = folder(t)
  const small = commitSettings(
    file,
    set((s) => (s.runtime.max_agents = 9)),
  )
  const untouched = readFileSync(file)
  const size = (settings: RuntimeSettings) => Buffer.byteLength(JSON.stringify(validSettings(settings), null, 2) + "\n")
  // Over by one byte: refused as invalid, and the stored file is exactly as it was.
  const over = sized(SETTINGS_LIMIT + 1)
  assert.equal(size(over), SETTINGS_LIMIT + 1)
  assert.equal(
    reason(() => commitSettings(file, () => over)),
    "invalid",
  )
  assert.deepEqual(readFileSync(file), untouched)
  assert.equal(loadSettings(file).runtime.max_agents, 9, "still readable afterwards")
  // Exactly at the limit and just under: accepted, and read back.
  for (const target of [SETTINGS_LIMIT - 1, SETTINGS_LIMIT]) {
    const doc = sized(target)
    assert.equal(size(doc), target)
    const done = commitSettings(file, () => doc)
    assert.equal(done.changed, true)
    assert.equal(statSync(file).size, target)
    assert.equal(loadSettings(file).mcp_servers[0]!.args.length, doc.mcp_servers[0]!.args.length)
  }
  // Multibyte text is counted in bytes, not characters: a document of "é" over the limit by one byte is refused.
  const wide = sized(SETTINGS_LIMIT + 2, "é")
  assert.equal(size(wide), SETTINGS_LIMIT + 2)
  assert.equal(
    reason(() => commitSettings(file, () => wide)),
    "invalid",
  )
  const fits = sized(SETTINGS_LIMIT - 2, "é")
  assert.equal(commitSettings(file, () => fits).changed, true)
  // A legitimate update that shrinks it still works afterwards.
  const shrunk = commitSettings(
    file,
    set((s) => (s.mcp_servers = [])),
  )
  assert.equal(shrunk.changed, true)
  assert.equal(loadSettings(file).mcp_servers.length, 0)
  void small
})

test("a settings file that is not JSON is refused as corrupt and is not replaced", (t) => {
  const { file } = folder(t)
  writeFileSync(file, "{ not json")
  assert.equal(
    reason(() => readSettings(file)),
    "corrupt",
  )
  assert.equal(
    reason(() =>
      commitSettings(
        file,
        set((s) => (s.runtime.max_agents = 3)),
      ),
    ),
    "corrupt",
  )
  assert.equal(readFileSync(file, "utf8"), "{ not json", "the damaged original was not replaced")
})

test("a settings file of an unsupported schema is refused as corrupt", (t) => {
  const { file } = folder(t)
  writeFileSync(file, JSON.stringify({ schema_version: 99 }))
  assert.equal(
    reason(() => readSettings(file)),
    "corrupt",
  )
  assert.equal(
    reason(() =>
      commitSettings(
        file,
        set((s) => (s.runtime.max_agents = 3)),
      ),
    ),
    "corrupt",
  )
})

test("a settings file over the limit on disk is refused without being read, and kept", (t) => {
  const { file } = folder(t)
  writeFileSync(file, " ".repeat(SETTINGS_LIMIT + 1))
  assert.equal(
    reason(() => readSettings(file)),
    "corrupt",
  )
  assert.equal(
    reason(() => settingsRevision(file)),
    "corrupt",
  )
  assert.equal(
    reason(() =>
      commitSettings(
        file,
        set((s) => (s.runtime.max_agents = 3)),
      ),
    ),
    "corrupt",
  )
  assert.equal(statSync(file).size, SETTINGS_LIMIT + 1)
})

test("a directory where the settings file belongs is refused", (t) => {
  const { file } = folder(t)
  mkdirSync(file)
  assert.equal(
    reason(() => readSettings(file)),
    "corrupt",
  )
})

test("a second name for the settings file (a hard link) is ambiguous: read and write are refused and both names keep their bytes", (t) => {
  const { dir, file } = folder(t)
  // A non-default value, so the file really exists (storing the defaults over nothing creates nothing).
  commitSettings(
    file,
    set((s) => (s.runtime.max_agents = 17)),
  )
  assert.ok(existsSync(file), "the source file exists")
  const other = join(dir, "other-name.json")
  try {
    linkSync(file, other)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "EPERM" || code === "ENOTSUP" || code === "EXDEV" || code === "ENOSYS" || code === "EACCES")
      return t.skip(`hard links are not supported in this environment (${code})`)
    throw error
  }
  assert.equal(statSync(file).nlink, 2, "two names for one file")
  const bytes = readFileSync(file)
  assert.equal(
    reason(() => readSettings(file)),
    "corrupt",
  )
  assert.equal(
    reason(() => settingsRevision(file)),
    "corrupt",
  )
  assert.equal(
    reason(() =>
      commitSettings(
        file,
        set((s) => (s.runtime.max_agents = 3)),
      ),
    ),
    "corrupt",
  )
  assert.deepEqual(readFileSync(file), bytes)
  assert.deepEqual(readFileSync(other), bytes)
})

// ---------------------------------------------------------------------------------------------------------------
// Masks, merges and revisions through the operator operations

function configured(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "oc-settings-ops-"))
  const previous = process.env["OPENCOMMS_CONFIG_DIR"]
  process.env["OPENCOMMS_CONFIG_DIR"] = root
  t.after(() => {
    if (previous === undefined) delete process.env["OPENCOMMS_CONFIG_DIR"]
    else process.env["OPENCOMMS_CONFIG_DIR"] = previous
    rmSync(root, { recursive: true, force: true })
  })
  const host = new RuntimeHost({ deps: {} })
  const file = join(root, "runtime-settings.json")
  const send = (args: Record<string, unknown>) => handleRuntimeCommand(host, "runtime_settings", args)
  const state = async () => (await handleRuntimeCommand(host, "runtime_state", {})).data as Record<string, unknown>
  const providers = () => (JSON.parse(readFileSync(file, "utf8")) as RuntimeSettings).providers
  return { host, file, send, state, providers }
}

const provider = (headers?: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  id: "fake",
  kind: "openai-compatible",
  base_url: "http://127.0.0.1:9/v1",
  credential: { source: "none" },
  default_model: "scripted-model",
  ...(headers ? { headers } : {}),
  ...extra,
})

test("provider addresses must be usable before either kind of write, including a new credential", async (t) => {
  const { send, file, state } = configured(t)
  const base_url = "http://example.test/v1"
  assert.equal((await send({ provider: provider(undefined, { base_url }) })).ok, true)
  const before = readFileSync(file)
  const view = (await state()) as { settings: RuntimeSettings; settings_revision: string }
  for (const extra of [
    { base_url, credential: { source: "env", name: "SAMPLE" } },
    { base_url: "https://user:sample-pass@example.test/v1" },
    { base_url: "https://example.test/v1?anything=sample-pass" },
    { base_url: "http://127.0.0.1:9/v1#sample-pass" },
  ]) {
    const change = provider(undefined, extra)
    for (const args of [
      { provider: change },
      { settings: { ...view.settings, providers: [change] }, expected_revision: view.settings_revision },
    ]) {
      const response = await send(args)
      assert.equal(response.ok, false)
      assert.match(response.message, /base_url/)
      assert.doesNotMatch(JSON.stringify(response), /sample-pass/)
      assert.deepEqual(readFileSync(file), before)
    }
  }
  assert.equal(
    (await send({ provider: provider(undefined, { credential: { source: "env", name: "SAMPLE" } }) })).ok,
    true,
  )
})

test("legacy URL recovery hides the entire address, preserves unrelated edits and never moves it to a new identity", async (t) => {
  const { send, file, state, providers } = configured(t)
  const unsafe = "https://sample-pass@local.example.test/hidden-segment?query=sample-pass"
  const original = provider({ "X-Route": "hidden-header" }, { base_url: unsafe })
  writeFileSync(file, JSON.stringify({ ...defaultSettings(), providers: [original] }))
  const view = (await state()) as { settings: RuntimeSettings; settings_revision: string }
  assert.doesNotMatch(JSON.stringify(view), /sample-pass|hidden-segment|hidden-header/)
  const shown = view.settings.providers[0]!
  assert.match(shown.base_url, /hidden/i)
  const bad = await send({ provider: { ...shown, id: "other", headers: {} } })
  assert.equal(bad.ok, false)
  assert.equal(
    (await send({ provider: { ...shown, credential: { source: "env", name: "KEY" }, headers: {} } })).ok,
    false,
  )
  view.settings.runtime.max_agents = 11
  const roundtrip = await send({ settings: view.settings, expected_revision: view.settings_revision })
  assert.equal(roundtrip.ok, true, roundtrip.message)
  assert.doesNotMatch(JSON.stringify(roundtrip), /sample-pass|hidden-segment|hidden-header/)
  assert.equal(readSettings(file).settings.runtime.max_agents, 11)
  assert.deepEqual(providers(), [original])
  assert.equal((await send({ runtime: { max_agents: 12 } })).ok, true)
  assert.deepEqual(providers(), [original])
  assert.equal((await send({ provider: provider() })).ok, true)
  assert.deepEqual(providers(), [provider()])
  assert.doesNotMatch(readFileSync(file, "utf8"), /sample-pass|hidden-segment|hidden-header/)
})

test("provider headers: omitted names are kept, a name set to null is removed, masks keep only under the same identity", async (t) => {
  const { send, file, state, providers } = configured(t)
  assert.equal((await send({ provider: provider({ "X-Fixture": "one", "X-Second": "two" }) })).ok, true)
  assert.deepEqual(providers()[0]!.headers, { "X-Fixture": "one", "X-Second": "two" })
  // The view never shows a value, only that one is set.
  const view = (await state()) as { settings: RuntimeSettings; settings_revision: string }
  assert.deepEqual(view.settings.providers[0]!.headers, { "X-Fixture": "[set]", "X-Second": "[set]" })
  assert.match(view.settings_revision, /^sr1_[0-9a-f]{64}$/)

  // Updating one header leaves the other.
  assert.equal((await send({ provider: provider({ "X-Second": "changed" }) })).ok, true)
  assert.deepEqual(providers()[0]!.headers, { "X-Fixture": "one", "X-Second": "changed" })
  // A mask means "keep the stored value" under the same identity.
  assert.equal((await send({ provider: provider({ "X-Fixture": "[set]", "X-Second": "again" }) })).ok, true)
  assert.deepEqual(providers()[0]!.headers, { "X-Fixture": "one", "X-Second": "again" })
  // An empty map changes nothing; omitting headers changes nothing.
  const before = readFileSync(file)
  const empty = await send({ provider: provider({}) })
  assert.equal(empty.ok, true)
  assert.equal((empty.data as { settings_revision: string }).settings_revision, settingsRevision(file))
  assert.deepEqual(readFileSync(file), before, "an empty header map is no change")
  assert.equal((await send({ provider: provider() })).ok, true)
  assert.deepEqual(providers()[0]!.headers, { "X-Fixture": "one", "X-Second": "again" })
  // An explicit null removes just that name; a single null is accepted.
  assert.equal((await send({ provider: provider({ "X-Second": null }) })).ok, true)
  assert.deepEqual(providers()[0]!.headers, { "X-Fixture": "one" })
  // Pricing and other omitted fields survive a targeted update too.
  assert.equal((await send({ provider: provider(undefined, { timeout_ms: 5000 }) })).ok, true)
  assert.equal((await send({ provider: provider({ "X-Fixture": "[set]" }) })).ok, true)
  assert.equal(providers()[0]!.timeout_ms, 5000, "an omitted field was kept")

  // A changed identity carries nothing: the stored header is not reused toward another endpoint or credential.
  const stored = readFileSync(file)
  for (const moved of [
    provider({ "X-Fixture": "[set]" }, { base_url: "http://127.0.0.1:9/v1/v2" }),
    provider({ "X-Fixture": "[set]" }, { credential: { source: "env", name: "OTHER_NAME" } }),
    provider({ "X-Fixture": "[set]" }, { kind: "anthropic" }),
    { ...provider({ "X-Fixture": "[set]" }), id: "second" },
    provider({ "X-Renamed": "[set]" }),
  ])
    assert.equal((await send({ provider: moved })).ok, false, JSON.stringify(moved))
  assert.deepEqual(readFileSync(file), stored, "refused changes wrote nothing")
  // Omitting the headers while the identity changes drops them rather than moving them.
  assert.equal((await send({ provider: provider(undefined, { base_url: "http://127.0.0.1:9/v1/v2" }) })).ok, true)
  assert.equal(providers()[0]!.headers, undefined)
  // The mask is never stored.
  assert.equal(readFileSync(file, "utf8").includes("[set]"), false)
  // Headers can be cleared in one go with null.
  assert.equal(
    (await send({ provider: provider({ "X-Fixture": "one" }, { base_url: "http://127.0.0.1:9/v1/v2" }) })).ok,
    true,
  )
  assert.equal(
    (await send({ provider: { ...provider(undefined, { base_url: "http://127.0.0.1:9/v1/v2" }), headers: null } })).ok,
    true,
  )
  assert.equal(providers()[0]!.headers, undefined)
})

test("a full replacement needs the revision it was read at; a round-tripped view keeps stored values; stale ones are refused", async (t) => {
  const { send, file, state, providers } = configured(t)
  assert.equal((await send({ provider: provider({ "X-Fixture": "one" }) })).ok, true)
  const first = (await state()) as { settings: RuntimeSettings; settings_revision: string }
  // Without a revision a replacement is not applied, however it was made.
  const refused = await send({ settings: first.settings })
  assert.equal(refused.ok, false)
  assert.match(refused.message, /expected_revision/)
  // With it, the masked view comes back and the stored header survives.
  const done = await send({ settings: first.settings, expected_revision: first.settings_revision })
  assert.equal(done.ok, true)
  assert.equal(
    (done.data as { settings_revision: string }).settings_revision,
    first.settings_revision,
    "nothing changed",
  )
  assert.deepEqual(providers()[0]!.headers, { "X-Fixture": "one" })
  // The same view with a header value for a changed endpoint is refused: nothing is carried over.
  const moved = structuredClone(first.settings)
  moved.providers[0]!.base_url = "http://127.0.0.1:9/elsewhere"
  const before = readFileSync(file)
  assert.equal((await send({ settings: moved, expected_revision: first.settings_revision })).ok, false)
  assert.deepEqual(readFileSync(file), before)
  // Another writer changes something; the old view's replacement is now stale and says which revision is current.
  assert.equal((await send({ runtime: { max_agents: 12 } })).ok, true)
  const stale = await send({ settings: first.settings, expected_revision: first.settings_revision })
  assert.equal(stale.ok, false)
  const data = stale.data as { settings_reason: string; settings_revision: string }
  assert.equal(data.settings_reason, "conflict")
  assert.equal(data.settings_revision, settingsRevision(file))
  assert.equal(loadSettings(file).runtime.max_agents, 12, "the newer value was not erased")
  // A named revision is enforced on a targeted change too, and a malformed one is refused.
  assert.equal((await send({ runtime: { max_agents: 13 }, expected_revision: first.settings_revision })).ok, false)
  assert.equal((await send({ runtime: { max_agents: 13 }, expected_revision: "nonsense" })).ok, false)
  assert.equal(loadSettings(file).runtime.max_agents, 12)
  assert.equal((await send({ runtime: { max_agents: 13 }, expected_revision: settingsRevision(file) })).ok, true)
})

test("targeted changes apply to fresh fields only: other fields and nested limits are kept, and legacy removals still work", async (t) => {
  const { send, file } = configured(t)
  assert.equal((await send({ master: { limits: { max_tokens: 5000, max_tool_calls: 7 } } })).ok, true)
  assert.equal((await send({ master: { limits: { max_tool_calls: 9 } } })).ok, true)
  const master = loadSettings(file).master.limits
  assert.deepEqual([master.max_tokens, master.max_tool_calls], [5000, 9], "an omitted limit keeps its stored value")
  assert.equal((await send({ provider: provider() })).ok, true)
  assert.equal(
    (await send({ template: { id: "custom", name: "C", role: "R", instructions: "Do it.", tools: ["read_file"] } })).ok,
    true,
  )
  // Existing unversioned removals are explicit changes to fresh fields.
  assert.equal((await send({ remove_template: "custom" })).ok, true)
  assert.equal(
    loadSettings(file).templates.some((t) => t.id === "custom"),
    false,
  )
  assert.equal((await send({ remove_provider: "fake" })).ok, true)
  assert.equal(loadSettings(file).providers.length, 0)
  // An unchanged request says so and writes nothing.
  const before = readFileSync(file)
  const none = await send({ runtime: { max_agents: loadSettings(file).runtime.max_agents } })
  assert.equal(none.ok, true)
  assert.match(none.message, /unchanged/)
  assert.deepEqual(readFileSync(file), before)
  // A damaged stored file is reported, not replaced.
  writeFileSync(file, "{ nope")
  const corrupt = await send({ runtime: { max_agents: 3 } })
  assert.equal(corrupt.ok, false)
  assert.equal((corrupt.data as { settings_reason: string }).settings_reason, "corrupt")
  assert.equal(readFileSync(file, "utf8"), "{ nope")
})

// ---------------------------------------------------------------------------------------------------------------
// The runtime follows the stored settings, and refuses to act on authority it cannot confirm

function project(): { dir: string; remove: () => void } {
  const root = mkdtempSync(join(tmpdir(), "oc-settings-run-"))
  const dir = join(root, "project")
  mkdirSync(dir)
  writeFileSync(join(dir, "sample.txt"), MARKER)
  return { dir, remove: () => rmSync(root, { recursive: true, force: true }) }
}

const BASE_URL = "http://127.0.0.1:9/v1"
const OTHER_URL = "http://127.0.0.1:9/v1/v2"

/** A runtime that follows a real settings file, with a scripted provider and a record of every endpoint it was given. */
function follow(t: TestContext, script: Script, profile: "supervised" | "trusted" = "supervised") {
  const root = mkdtempSync(join(tmpdir(), "oc-settings-cfg-"))
  const previous = process.env["OPENCOMMS_CONFIG_DIR"]
  process.env["OPENCOMMS_CONFIG_DIR"] = root
  const file = join(root, "runtime-settings.json")
  const initial = defaultSettings()
  initial.providers = [
    {
      id: "fake",
      kind: "openai-compatible",
      base_url: BASE_URL,
      credential: { source: "none" },
      default_model: "scripted-model",
    },
  ]
  initial.master.provider = "fake"
  initial.master.model = "scripted-model"
  initial.defaults.permission_profile = profile
  saveSettings(validSettings(initial), file)
  const adapter = new ScriptedAdapter(script)
  const endpoints: string[] = []
  const work = project()
  const runtime = new NativeRuntime({
    projectDir: work.dir,
    credentials: new CredentialStore(new MemoryBackend(), {}),
    adapterFor: (config) => {
      endpoints.push(config.base_url)
      return adapter
    },
  })
  t.after(async () => {
    // The runtime is closed first, while its folder still exists, and only then is everything removed.
    await runtime.close().catch(() => undefined)
    work.remove()
    if (previous === undefined) delete process.env["OPENCOMMS_CONFIG_DIR"]
    else process.env["OPENCOMMS_CONFIG_DIR"] = previous
    rmSync(root, { recursive: true, force: true })
  })
  // "Another process": changes go straight to the stored file, the way a second console would make them.
  const elsewhere = (patch: (s: RuntimeSettings) => void) => commitSettings(file, set(patch))
  return { runtime, adapter, endpoints, file, elsewhere }
}

const reader: Script = (request) => {
  if (request.messages.at(-1)?.role === "tool") return { text: "Done." }
  if (lastUser(request).includes("read the sample"))
    return { calls: [{ name: "read_file", args: { path: "sample.txt" } }] }
  return { text: "Noted." }
}

const read = (runtime: NativeRuntime) => JSON.stringify(runtime.transcript("master")).includes(MARKER)

test("custom template limits inherit the worker step count across validation, saving and deployment", (t) => {
  const { runtime, file, elsewhere } = follow(t, reader)
  const base = { id: "custom", name: "Custom", role: "Editor", instructions: "Check the last edit." }
  const template = validTemplate(base)
  const partial = validTemplate({ ...base, id: "partial", limits: { max_tool_calls: 4 } })
  const explicit = validTemplate({ ...base, id: "explicit", limits: { max_steps_per_turn: 2 } })
  elsewhere((settings) => {
    settings.defaults.worker_limits.max_steps_per_turn = 5
    settings.templates = [template, partial, explicit]
  })
  runtime.start()
  const assigned = runtime.deploy("master", { name: "Writer", template: "partial", limits: { max_steps_per_turn: 50 } })
  assert.equal(assigned.limits.max_steps_per_turn, 5)
  assert.equal(assigned.limits.max_tool_calls, 4)
  assert.equal(runtime.deploy("user", { name: "Reader", template: "custom" }).limits.max_steps_per_turn, 5)
  assert.equal(runtime.deploy("user", { name: "Author", template: "explicit" }).limits.max_steps_per_turn, 2)
  assert.deepEqual(
    loadSettings(file).templates.map((entry) => entry.limits),
    [{}, { max_tool_calls: 4 }, { max_steps_per_turn: 2 }],
  )
  assert.deepEqual(validTemplate(template), template)
  assert.deepEqual(validTemplate({ ...base, limits: { max_steps_per_turn: null } }).limits, {})
  assert.throws(() => validTemplate({ ...base, limits: { max_steps_per_turn: 0 } }), /max_steps_per_turn/)
})

test("a worker cannot inherit a provider or model removed from the settings of a live master", (t) => {
  const { runtime, elsewhere } = follow(t, reader)
  runtime.start()
  const spec = { name: "Worker", template: "general" }
  elsewhere((settings) => {
    settings.master.provider = null
    settings.master.model = null
  })
  assert.throws(() => runtime.deploy("user", spec), /No provider/)
  elsewhere((settings) => {
    settings.master.provider = "fake"
    delete settings.providers[0]!.default_model
  })
  assert.throws(() => runtime.deploy("user", spec), /Choose a model/)
  assert.equal((runtime.snapshot().agents as unknown[]).length, 1)
  const explicit = runtime.deploy("user", { ...spec, provider: "fake", model: "chosen" })
  assert.equal(explicit.model, "chosen")
})

test("operator and master deployment require readable current settings even with the runtime already open", async (t) => {
  const { runtime, file, elsewhere } = follow(t, reader)
  runtime.start()
  const rev = settingsRevision(file)
  const bytes = readFileSync(file)
  const workers = () => (runtime.snapshot().agents as unknown[]).length
  const spec = { name: "Worker", template: "general" }
  const before = workers()
  writeFileSync(file, "{ damaged")
  for (const actor of ["master", "user"]) {
    assert.throws(() => runtime.previewDeploy(actor, spec), /Cannot verify/)
    assert.throws(() => runtime.deploy(actor, { ...spec, isolated: true }), /Cannot verify/)
  }
  assert.equal(workers(), before)
  assert.equal(readFileSync(file, "utf8"), "{ damaged")
  writeFileSync(file, bytes)
  elsewhere((s) => {
    s.runtime.max_agents = 6
  })
  assert.throws(() => runtime.deploy("user", spec, rev), /review the deployment again/)
  assert.equal(workers(), before)
  runtime.deploy("user", spec, settingsRevision(file))
  assert.equal(workers(), before + 1)
})

test("a tool revoked in another process during an approval cannot be run, with or without a state query first", async (t) => {
  for (const query of [false, true]) {
    const { runtime, adapter, elsewhere } = follow(t, reader)
    const pending = () => runtime.permissions.pendingRequests()
    runtime.start()
    runtime.chat("please read the sample")
    await waitFor(() => pending().length === 1, "the supervised read to be asked")
    const id = pending()[0]!.id
    // Another process revokes every master tool (an exact, empty list).
    elsewhere((s) => {
      s.master.tools = []
      s.master.tools_mode = "listed"
    })
    if (query) runtime.snapshot() // a state query adopts the change first
    assert.throws(() => runtime.decidePermission(id, "once", {}), RuntimeError, `decision refused (query ${query})`)
    await settle()
    assert.equal(read(runtime), false, `the file was not read (query ${query})`)
    assert.equal(runtime.permissions.view().grants.length, 0)
    assert.equal(adapter.requests.length >= 1, true)
  }
})

test("an approval is bound to the provider it was asked under: a changed endpoint voids it, an unrelated change does not", async (t) => {
  // A changed endpoint, with or without a state query before the decision.
  for (const query of [false, true]) {
    const { runtime, adapter, endpoints, elsewhere } = follow(t, reader)
    const pending = () => runtime.permissions.pendingRequests()
    runtime.start()
    runtime.chat("please read the sample")
    await waitFor(() => pending().length === 1, "the supervised read to be asked")
    const id = pending()[0]!.id
    const requests = adapter.requests.length
    elsewhere((s) => (s.providers[0]!.base_url = OTHER_URL))
    if (query) runtime.snapshot()
    assert.throws(() => runtime.decidePermission(id, "once", {}), RuntimeError)
    await settle(150)
    assert.equal(read(runtime), false, `nothing was read (query ${query})`)
    assert.equal(adapter.requests.length, requests, `nothing more was sent (query ${query})`)
    assert.ok(!endpoints.includes(OTHER_URL), `the changed endpoint received nothing (query ${query})`)
  }
  // Credential, header, kind and model changes are the same.
  const changes: Array<[string, (s: RuntimeSettings) => void]> = [
    ["credential", (s) => (s.providers[0]!.credential = { source: "env", name: "SOME_NAME" })],
    ["header", (s) => (s.providers[0]!.headers = { "X-Fixture": "x" })],
    ["kind", (s) => (s.providers[0]!.kind = "anthropic")],
    ["model", (s) => (s.master.model = "another-model")],
  ]
  for (const [label, change] of changes) {
    const { runtime, elsewhere } = follow(t, reader)
    runtime.start()
    runtime.chat("please read the sample")
    await waitFor(() => runtime.permissions.pendingRequests().length === 1, `the read to be asked (${label})`)
    const id = runtime.permissions.pendingRequests()[0]!.id
    elsewhere(change)
    assert.throws(() => runtime.decidePermission(id, "once", {}), RuntimeError, label)
    await settle()
    assert.equal(read(runtime), false, label)
  }
  // Unrelated changes (a limit, an interface choice, pricing, a timeout) leave the approval valid.
  const { runtime, elsewhere, endpoints } = follow(t, reader)
  runtime.start()
  runtime.chat("please read the sample")
  await waitFor(() => runtime.permissions.pendingRequests().length === 1, "the read to be asked")
  elsewhere((s) => {
    s.runtime.max_agents = 12
    s.ui.show_reasoning = true
    s.providers[0]!.timeout_ms = 9000
    s.providers[0]!.pricing = { "scripted-model": { input_per_mtok: 1, output_per_mtok: 2 } }
  })
  runtime.decidePermission(runtime.permissions.pendingRequests()[0]!.id, "once", {})
  await waitFor(() => read(runtime), "the allowed read")
  assert.equal(JSON.stringify(runtime.transcript("master")).split(MARKER).length - 1, 1, "read exactly once")
  assert.ok(endpoints.every((url) => url === BASE_URL))
})

test("a turn that was bound to one provider sends nothing more after the provider changes", async (t) => {
  let elsewhereChange: (() => void) | undefined
  const script: Script = (request, call) => {
    if (call === 1) elsewhereChange?.() // the endpoint changes while the first answer is being produced
    return reader(request, call)
  }
  const { runtime, adapter, endpoints, elsewhere } = follow(t, script, "trusted")
  elsewhereChange = () => elsewhere((s) => (s.providers[0]!.base_url = OTHER_URL))
  runtime.start()
  runtime.chat("please read the sample")
  await waitFor(() => adapter.requests.length >= 1, "the first request")
  await settle(250)
  assert.equal(adapter.requests.length, 1, "no second request, so no earlier context went to the new endpoint")
  assert.ok(!endpoints.includes(OTHER_URL))
  assert.equal(read(runtime), false, "the tool did not run under the new provider")
  // A message alone is not an authorization any more: the stored conversation was built for the old endpoint, so it stays
  // held (nothing is sent) until the operator reviews it, and then resumes the agent.
  runtime.chat("hello again")
  await settle(250)
  assert.equal(adapter.requests.length, 1, "a message alone sends nothing to the new endpoint")
  assert.ok(!endpoints.includes(OTHER_URL))
  const held = (runtime.snapshot()["master"] as { context_review?: { review: string } }).context_review
  assert.ok(held, "the master's context waits for review")
  runtime.reviewContext("master", "continue", held.review)
  await settle(150)
  assert.equal(adapter.requests.length, 1, "the review itself starts nothing")
  runtime.setPaused("user", "master", false)
  await waitFor(() => adapter.requests.length >= 2, "a request after the review and a resume")
  assert.ok(endpoints.includes(OTHER_URL), "the resumed turn uses the new endpoint")
})

test("unreadable or damaged settings fail closed, and the approval is usable again once they are readable", async (t) => {
  const { runtime, adapter, file } = follow(t, reader)
  runtime.start()
  runtime.chat("please read the sample")
  await waitFor(() => runtime.permissions.pendingRequests().length === 1, "the read to be asked")
  const id = runtime.permissions.pendingRequests()[0]!.id
  const good = readFileSync(file)
  writeFileSync(file, "{ damaged")
  const unavailable = runtime.snapshot()
  assert.match(String(unavailable.settings_unavailable), /cannot be read/)
  assert.equal(unavailable.settings, undefined)
  assert.equal(unavailable.settings_revision, undefined)
  assert.ok(unavailable.permissions, "current work remains inspectable")
  assert.throws(
    () => runtime.decidePermission(id, "once", {}),
    RuntimeError,
    "no decision on authority that cannot be read",
  )
  await settle()
  assert.equal(read(runtime), false)
  assert.equal(readFileSync(file, "utf8"), "{ damaged", "the damaged file was not replaced")
  const requests = adapter.requests.length
  // Once the same settings are readable again, nothing changed, and the pending request can be decided.
  writeFileSync(file, good)
  const restored = runtime.snapshot()
  assert.equal(restored.settings_unavailable, undefined)
  assert.equal(restored.settings_revision, settingsRevision(file))
  runtime.decidePermission(id, "once", {})
  await waitFor(() => read(runtime), "the read after the settings came back")
  assert.equal(JSON.stringify(runtime.transcript("master")).split(MARKER).length - 1, 1)
  assert.ok(adapter.requests.length >= requests)
})

test("a runtime follows another process's settings, and restarting it reads the same revision", async (t) => {
  const { runtime, elsewhere, file } = follow(t, () => ({ text: "Noted." }))
  const first = runtime.currentRevision()
  assert.equal(first, settingsRevision(file))
  elsewhere((s) => (s.runtime.max_agents = 14))
  assert.equal(runtime.currentSettings().runtime.max_agents, 14, "adopted on the next read")
  assert.notEqual(runtime.currentRevision(), first)
  assert.equal(runtime.currentRevision(), settingsRevision(file))
  // A change made through this runtime is applied to the fresh stored settings, not to its earlier copy.
  elsewhere((s) => (s.runtime.max_message_hops = 21))
  runtime.changeSettings(set((s) => (s.runtime.max_concurrent_turns = 4)))
  const stored = loadSettings(file)
  assert.deepEqual(
    [stored.runtime.max_agents, stored.runtime.max_message_hops, stored.runtime.max_concurrent_turns],
    [14, 21, 4],
    "no writer's change was lost",
  )
  await runtime.close()
  // After a restart (a new host on the same file) the settings and revision are the stored ones.
  const second = project()
  const again = new NativeRuntime({
    projectDir: second.dir,
    credentials: new CredentialStore(new MemoryBackend(), {}),
    adapterFor: () => new ScriptedAdapter(() => ({ text: "Noted." })),
  })
  t.after(async () => {
    await again.close().catch(() => undefined)
    second.remove()
  })
  assert.equal(again.currentRevision(), settingsRevision(file))
  assert.equal(again.currentSettings().runtime.max_agents, 14)
})

// ---------------------------------------------------------------------------------------------------------------
// Contention and the serialized stdio bridge

const lockModule = pathToFileURL(join(import.meta.dirname, "..", "..", "..", "src", "core", "project-lock.js")).href

/** A private child that holds the settings lock of `dir` for `ms`, so another process really is in the way. */
async function holdLock(t: TestContext, dir: string, ms: number) {
  const holder = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { withProjectLockSync } from ${JSON.stringify(lockModule)}
       withProjectLockSync(process.argv[1], () => { process.stdout.write("held\\n"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.argv[2])) })`,
      dir,
      String(ms),
    ],
    { stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
  )
  const closed = new Promise<void>((resolve) => holder.once("close", () => resolve()))
  t.after(async () => {
    if (holder.exitCode === null && holder.signalCode === null) holder.kill("SIGKILL")
    await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 10_000).unref())])
  })
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("the lock holder did not start")), 15_000)
    holder.stdout!.once("data", () => {
      clearTimeout(timer)
      resolve()
    })
  })
  return { closed, release: () => holder.kill("SIGKILL") }
}

/** The real serialized loop over in-memory pipes, with only the runtime operations behind it. */
async function serialBridge(t: TestContext) {
  const host = new RuntimeHost({ deps: {} })
  const input = new PassThrough()
  const replies: Array<{
    body: { id?: string; ok: boolean; message?: string; data?: Record<string, unknown> }
    at: number
  }> = []
  let wake: Array<() => void> = []
  let announced: () => void = () => undefined
  const greeting = new Promise<void>((resolve) => (announced = resolve))
  let first = true
  const deps = {
    handshakeTimeoutMs: 60_000,
    error: () => undefined,
    write: async (line: string) => {
      if (first) {
        first = false
        announced()
        return
      }
      replies.push({ body: JSON.parse(line), at: performance.now() })
      for (const resume of wake.splice(0)) resume()
    },
    runtime: (cmd: string, args: Record<string, unknown>) => handleRuntimeCommand(host, cmd, args),
  } as unknown as BridgeDeps
  const done = runBridge(deps, input)
  t.after(async () => {
    input.end()
    await Promise.race([done, new Promise((resolve) => setTimeout(resolve, 10_000).unref())])
  })
  await greeting
  input.write(JSON.stringify({ hello_ok: true }) + "\n")
  await settle(5)
  let counter = 0
  return {
    send(cmd: string, args: Record<string, unknown> = {}) {
      const id = `req-${++counter}`
      const started = performance.now()
      input.write(JSON.stringify({ id, cmd, args }) + "\n")
      const reply = (async () => {
        for (;;) {
          const found = replies.find(({ body }) => body.id === id)
          if (found) return { ...found.body, ms: found.at - started }
          await new Promise<void>((resolve) => wake.push(resolve))
        }
      })()
      return reply
    },
  }
}

test("a settings change on the serialized bridge never holds an emergency stop behind a busy lock", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "oc-settings-bridge-"))
  const previous = process.env["OPENCOMMS_CONFIG_DIR"]
  process.env["OPENCOMMS_CONFIG_DIR"] = root
  t.after(() => {
    if (previous === undefined) delete process.env["OPENCOMMS_CONFIG_DIR"]
    else process.env["OPENCOMMS_CONFIG_DIR"] = previous
    rmSync(root, { recursive: true, force: true })
  })
  const file = settingsFile()
  commitSettings(
    file,
    set((s) => (s.runtime.max_agents = 5)),
  )
  const before = readFileSync(file)
  const bridge = await serialBridge(t)
  // No contention: the baseline for a settings reply on the bridge.
  const quiet = await bridge.send("runtime_settings", { runtime: { max_agents: 5 } })
  assert.equal(quiet.ok, true)
  // Another process holds the lock for far longer than the limit below.
  const holder = await holdLock(t, root, 2500)
  const change = bridge.send("runtime_settings", { runtime: { max_agents: 6 } })
  await settle(35)
  const stop = bridge.send("runtime_control", { action: "emergency_stop" })
  const [changed, stopped] = await Promise.all([change, stop])
  assert.equal(changed.ok, false, "the change was not applied")
  assert.equal(changed.data?.["settings_reason"], "busy", "answered as busy: a definite non-commit")
  assert.ok(changed.ms < 250, `the busy answer took ${changed.ms.toFixed(0)} ms`)
  assert.ok(stopped.ms < 250, `the stop was answered after ${stopped.ms.toFixed(0)} ms behind a busy lock`)
  assert.deepEqual(readFileSync(file), before, "nothing was written")
  // After the lock is free there is no deferred effect: the refused change does not appear later.
  holder.release()
  await Promise.race([holder.closed, settle(10_000)])
  await settle(400)
  assert.equal(loadSettings(file).runtime.max_agents, 5, "no change was applied afterwards, silently or otherwise")
})

test("other callers wait for a busy settings lock for a bounded time, and a change applies exactly once", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "oc-settings-wait-"))
  const previous = process.env["OPENCOMMS_CONFIG_DIR"]
  process.env["OPENCOMMS_CONFIG_DIR"] = root
  t.after(() => {
    if (previous === undefined) delete process.env["OPENCOMMS_CONFIG_DIR"]
    else process.env["OPENCOMMS_CONFIG_DIR"] = previous
    rmSync(root, { recursive: true, force: true })
  })
  const file = settingsFile()
  commitSettings(
    file,
    set((s) => (s.runtime.max_agents = 5)),
  )
  const host = new RuntimeHost({ deps: {} })
  // A short hold: the caller waits it out, between turns of the event loop, and the change applies once.
  await holdLock(t, root, 600)
  let ticks = 0
  const timer = setInterval(() => ticks++, 20)
  const started = Date.now()
  const done = await handleRuntimeCommand(host, "runtime_settings", { runtime: { max_agents: 7 } })
  clearInterval(timer)
  assert.equal(done.ok, true, JSON.stringify(done))
  assert.ok(Date.now() - started >= 300, "it waited for the other process")
  assert.ok(ticks >= 8, `the event loop kept turning while it waited (${ticks} turns)`)
  assert.equal(loadSettings(file).runtime.max_agents, 7)
  // A long hold: the wait is bounded by elapsed time, ends as busy, and nothing is written or applied later.
  const longHold = await holdLock(t, root, 6000)
  const before = readFileSync(file)
  const began = Date.now()
  const refused = await handleRuntimeCommand(host, "runtime_settings", { runtime: { max_agents: 9 } })
  const waited = Date.now() - began
  assert.equal(refused.ok, false)
  assert.equal((refused.data as { settings_reason: string }).settings_reason, "busy")
  assert.ok(waited >= 2500 && waited < 4500, `waited ${waited} ms`)
  assert.deepEqual(readFileSync(file), before)
  longHold.release()
  await Promise.race([longHold.closed, settle(10_000)])
  await settle(300)
  assert.equal(loadSettings(file).runtime.max_agents, 7, "no deferred effect after the wait ended")
})
