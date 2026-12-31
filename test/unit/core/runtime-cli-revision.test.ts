/**
 * OC21-A15-C: `opencomms runtime` settings changes carry the reviewed settings revision.
 *
 * `runtime settings` prints the revision it read. `--expected-revision <rev>` (or `=<rev>`) makes a targeted change apply
 * only if the settings are still at that revision; a changed one is refused with the current revision, and nothing is
 * written. A malformed revision, a repeated flag (in either spelling, or both) and a missing value are refused before
 * anything is sent or written. Without the flag a targeted change behaves as it always has.
 *
 * Offline cases use a disposable config dir and no console (the direct path); connected cases fake the console through the
 * injected TestClient and check the requests it received. No live endpoint, provider or credential is involved.
 */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { runRuntimeCommand } from "../../../src/cli/runtime-cli.js"

const base = "http://127.0.0.1:4919"
const OLD = "sr1_" + "0".repeat(64)

type Captured = { url: string; method?: string; body?: string }
function client(envelope: unknown, status = 200) {
  const captured: Captured[] = []
  return {
    base,
    captured,
    fetch: async (url: string, init?: unknown) => {
      const request = (init ?? {}) as { method?: string; body?: string }
      captured.push({ url, method: request.method, body: request.body })
      return new Response(JSON.stringify(envelope), { status, headers: { "content-type": "application/json" } })
    },
  }
}
/** No console is listening: every request fails before it is sent, which sends a write to the direct (offline) path. */
function offline() {
  const captured: Captured[] = []
  return {
    base,
    captured,
    fetch: async (url: string, init?: unknown) => {
      const request = (init ?? {}) as { method?: string; body?: string }
      captured.push({ url, method: request.method, body: request.body })
      throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })
    },
  }
}

async function disposable<T>(fn: () => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "oc-revision-"))
  const previous = process.env["OPENCOMMS_CONFIG_DIR"]
  process.env["OPENCOMMS_CONFIG_DIR"] = join(root, "config")
  try {
    return await fn()
  } finally {
    if (previous === undefined) delete process.env["OPENCOMMS_CONFIG_DIR"]
    else process.env["OPENCOMMS_CONFIG_DIR"] = previous
    rmSync(root, { recursive: true, force: true })
  }
}

const run = (args: string[]) => runRuntimeCommand(args, undefined, offline())
const provider = (id: string, extra: string[] = []) => [
  "providers",
  "add",
  "--id",
  id,
  "--kind",
  "openai-compatible",
  "--url",
  "http://127.0.0.1:4919",
  "--model",
  "gpt-4o",
  ...extra,
]
async function read() {
  const out = await run(["settings"])
  assert.equal(out.code, 0)
  const parsed = JSON.parse(out.output) as {
    settings_revision: string
    providers: Array<{ id: string }>
    master: { provider: string | null; model: string | null }
  }
  return parsed
}
const refusedWithoutChange = async (args: string[], before: string, why: RegExp) => {
  const out = await run(args)
  assert.notEqual(out.code, 0, args.join(" "))
  assert.match(out.output, why, args.join(" "))
  assert.equal((await read()).settings_revision, before, args.join(" ") + ": nothing was written")
  return out
}

test("runtime price reads, sets, refuses a stale overwrite and removes a model in offline mode", async () => {
  await disposable(async () => {
    const c = offline()
    assert.equal((await runRuntimeCommand(provider("desk"), undefined, c)).code, 0)
    const run = (...args: string[]) =>
      runRuntimeCommand(["price", "desk", "sample:7b", ...args, "--json"], undefined, c)
    const read = await run()
    assert.equal(read.code, 0, read.output)
    const first = JSON.parse(read.output).data
    assert.equal(first.present, false)
    assert.equal(first.input_per_mtok, null)
    const add = await run("--input", "1.75", "--output=2e-3", "--expected-revision", first.settings_revision)
    assert.equal(add.code, 0, add.output)
    const stored = JSON.parse(add.output).data
    assert.deepEqual(stored, {
      provider: "desk",
      model: "sample:7b",
      present: true,
      input_per_mtok: 1.75,
      output_per_mtok: 0.002,
      settings_revision: stored.settings_revision,
    })
    assert.notEqual(stored.settings_revision, first.settings_revision)
    const stale = await run("--remove", "--expected-revision=" + first.settings_revision)
    assert.notEqual(stale.code, 0)
    assert.deepEqual(JSON.parse((await run()).output).data, stored)
    const remove = await run("--remove", "--expected-revision", stored.settings_revision)
    assert.equal(remove.code, 0, remove.output)
    assert.equal(JSON.parse(remove.output).data.present, false)
  })
})

test("runtime price refuses incomplete, ambiguous and underflowing changes before contacting a console", async () => {
  const c = client({ ok: true, data: {} })
  for (const row of [
    [],
    ["desk"],
    ["desk", " bad"],
    ["desk", "__proto__"],
    ["desk", "weather", "--expected-revision", OLD],
    ["desk", "weather", "--remove"],
    ["desk", "weather", "--input", "1", "--output", "2"],
    ...[
      ["--remove", "--output", "0"],
      ["--remove", "--remove"],
      ["--input", "2"],
      ["--output", "1"],
      ["--input", "1", "--out", "2"],
      ["--input", "0", "--output", "1e-400"],
      ["--input", "0x10", "--output", "12"],
      ["--input", "1", "--output", "100001"],
    ].map((v) => ["desk", "weather", ...v, "--expected-revision", OLD]),
  ]) {
    const out = await runRuntimeCommand(["price", ...row, "--json"], undefined, c)
    assert.equal(out.code, 2, out.output)
    assert.equal(JSON.parse(out.output).ok, false)
  }
  assert.equal(c.captured.length, 0)
})

test("runtime price checks the exact provider and both rates without echoing unrelated values", async () => {
  const p = {
    id: "desk",
    pricing: { sample: { input_per_mtok: 0, output_per_mtok: 0 } },
    headers: { "X-Example": "marker-hidden" },
  }
  for (const providers of [
    [p],
    [p, p],
    [{ ...p, id: "wrong" }],
    [{ ...p, pricing: { sample: { input_per_mtok: 1, output_per_mtok: 0 } } }],
    [],
  ]) {
    const c = client({ ok: true, data: { settings_revision: "sr1_" + "1".repeat(64), settings: { providers } } })
    const reply = await runRuntimeCommand(
      ["price", "desk", "sample", "--input", "0", "--output", "0", "--expected-revision", OLD],
      undefined,
      c,
    )
    assert.equal(c.captured.length, 1)
    assert.deepEqual(JSON.parse(c.captured[0]!.body!).model_pricing, {
      provider: "desk",
      model: "sample",
      input_per_mtok: 0,
      output_per_mtok: 0,
    })
    assert.doesNotMatch(reply.output, /marker-hidden/)
    if (providers.length === 1 && providers[0] === p) {
      assert.equal(reply.code, 0, reply.output)
      assert.match(reply.output, /Free/)
    } else {
      assert.equal(reply.code, 3, reply.output)
      assert.match(reply.output, /unconfirmed/)
    }
  }
})

test("runtime context works offline, changes only fallback size and refuses stale reviews", async () => {
  await disposable(async () => {
    const c = offline()
    const run = (...args: string[]) => runRuntimeCommand(["context", ...args], undefined, c)
    const first = await run("--json")
    assert.equal(first.code, 0, first.output)
    assert.deepEqual(JSON.parse(first.output).data, { context_window: 32768, settings_revision: "absent" })
    const same = await run("32768", "--expected-revision=absent", "--json")
    assert.equal(same.code, 0, same.output)
    assert.deepEqual(JSON.parse(same.output).data, JSON.parse(first.output).data)
    const before = JSON.parse((await runRuntimeCommand(["settings", "--json"], undefined, c)).output)
    const written = await run("65536", "--expected-revision=absent")
    assert.equal(written.code, 0, written.output)
    assert.match(written.output, /65536 tokens/)
    assert.match(written.output, /sr1_[0-9a-f]{64}/)
    const stale = await run("8192", "--expected-revision", "absent")
    assert.notEqual(stale.code, 0)
    assert.match(stale.output, /settings changed/i)
    const after = JSON.parse((await runRuntimeCommand(["settings", "--json"], undefined, c)).output)
    assert.deepEqual(after, {
      ...before,
      settings_revision: after.settings_revision,
      defaults: { ...before.defaults, context_window: 65536 },
    })
    assert.ok(written.output.includes(after.settings_revision))
  })
})

test("runtime context validates the whole request before contacting a console", async () => {
  const c = client({ ok: true, data: {} })
  for (const args of [
    ["--expected-revision", OLD],
    ["2048"],
    ["2048", "--expected-revision", OLD, "--expected-revision", OLD],
    ["2048", "--expected-revision=wrong"],
    ["2048", "--expected-revision", OLD, "--typo"],
    ...["", "1023", "1e6", "-1024", "1024.0", "10000001", "xyz"].map((n) => [n, "--expected-revision", OLD]),
  ]) {
    const res = await runRuntimeCommand(["context", ...args, "--json"], undefined, c)
    assert.equal(res.code, 2, res.output)
    assert.equal(JSON.parse(res.output).ok, false)
  }
  assert.equal(c.captured.length, 0)
})

test("runtime context confirms both the saved value and revision and withholds unrelated provider settings", async () => {
  const revision = "sr1_" + "1".repeat(64)
  for (const value of [1024, 10_000_000, undefined, "1024"]) {
    const c = client({
      ok: true,
      data: {
        settings_revision: revision,
        settings: { defaults: { context_window: value }, providers: [{ other: "hidden marker" }] },
      },
    })
    const res = await runRuntimeCommand(["context", "1024", "--expected-revision", OLD, "--json"], undefined, c)
    assert.equal(c.captured.length, 1)
    const body = JSON.parse(c.captured[0]!.body!)
    assert.equal(body.expected_revision, OLD)
    assert.deepEqual(body.defaults, { context_window: 1024 })
    assert.equal(body.settings, undefined)
    assert.doesNotMatch(res.output, /hidden marker/)
    const payload = JSON.parse(res.output)
    if (value === 1024) {
      assert.equal(res.code, 0, res.output)
      assert.deepEqual(payload.data, { context_window: 1024, settings_revision: revision })
    } else {
      assert.equal(res.code, 3)
      assert.equal(payload.code, "outcome_uncertain")
    }
  }
})

test("the settings read prints the revision, additively, and a first change from it works once", async () => {
  await disposable(async () => {
    const first = await read()
    assert.equal(first.settings_revision, "absent")
    assert.ok(Array.isArray(first.providers), "every settings key is still where it was")
    const added = await run(provider("p1", ["--expected-revision", first.settings_revision]))
    assert.equal(added.code, 0, added.output)
    assert.match(added.output, /Settings revision: sr1_[0-9a-f]{64}/, "the new revision is printed with the result")
    const second = await read()
    assert.match(second.settings_revision, /^sr1_[0-9a-f]{64}$/)
    // The very revision that was just read works on the first edit and conflicts on the next stale one.
    const master = await run([
      "master",
      "--provider",
      "p1",
      "--model",
      "m1",
      "--expected-revision",
      second.settings_revision,
    ])
    assert.equal(master.code, 0, master.output)
    const third = await read()
    assert.notEqual(third.settings_revision, second.settings_revision)
    assert.equal(third.master.model, "m1")
  })
})

test("a changed revision is refused in every spelling, offline, and leaves the stored settings as they were", async () => {
  await disposable(async () => {
    assert.equal((await run(provider("p1"))).code, 0, "no flag: a targeted change behaves as before")
    const one = await read()
    assert.equal((await run(["master", "--provider", "p1", "--model", "m1"])).code, 0)
    const two = await read()
    assert.notEqual(one.settings_revision, two.settings_revision)
    const stale = /changed.*Nothing was changed|Nothing was changed/s
    // master: the older revision, in each spelling.
    await refusedWithoutChange(
      ["master", "--provider", "p1", "--model", "m2", "--expected-revision", one.settings_revision],
      two.settings_revision,
      stale,
    )
    await refusedWithoutChange(
      [`--expected-revision=${one.settings_revision}`, "master", "--provider", "p1", "--model", "m2"],
      two.settings_revision,
      stale,
    )
    await refusedWithoutChange(
      ["master", "--model", "m2", "--provider", "p1", "--expected-revision", "absent"],
      two.settings_revision,
      stale,
    )
    assert.equal((await read()).master.model, "m1")
    // providers add and remove.
    await refusedWithoutChange(
      provider("p2", ["--expected-revision", one.settings_revision]),
      two.settings_revision,
      stale,
    )
    await refusedWithoutChange(
      provider("p2", [`--expected-revision=${one.settings_revision}`]),
      two.settings_revision,
      stale,
    )
    assert.equal((await run(provider("p2", ["--expected-revision", two.settings_revision]))).code, 0)
    const three = await read()
    assert.ok(three.providers.some((p) => p.id === "p2"))
    await refusedWithoutChange(
      ["providers", "remove", "p2", "--expected-revision", two.settings_revision],
      three.settings_revision,
      stale,
    )
    await refusedWithoutChange(
      ["providers", "remove", `--expected-revision=${two.settings_revision}`, "p2"],
      three.settings_revision,
      stale,
    )
    assert.ok(
      (await read()).providers.some((p) => p.id === "p2"),
      "the provider is still there",
    )
    // The current revision removes it, in either spelling and position of the word.
    assert.equal((await run(["providers", "remove", "p2", `--expected-revision=${three.settings_revision}`])).code, 0)
    const four = await read()
    assert.ok(!four.providers.some((p) => p.id === "p2"))
    assert.equal((await run(provider("p3"))).code, 0, "without a flag it still works")
  })
})

test("a repeated, mixed, malformed or missing revision is refused before anything is sent or written", async () => {
  await disposable(async () => {
    assert.equal((await run(provider("p1"))).code, 0)
    const now = (await read()).settings_revision
    const bad: Array<[string, string[]]> = [
      ["a repeated flag", ["--expected-revision", now, "--expected-revision", "absent"]],
      ["current then stale", ["--expected-revision", "absent", "--expected-revision", now]],
      ["both spellings", ["--expected-revision", now, `--expected-revision=${now}`]],
      ["both equals", [`--expected-revision=${now}`, `--expected-revision=${now}`]],
      ["a number", ["--expected-revision", "0"]],
      ["a short digest", ["--expected-revision", "sr1_abc"]],
      ["an upper-case digest", ["--expected-revision", now.toUpperCase()]],
      ["no value", ["--expected-revision"]],
      ["no value after equals", ["--expected-revision="]],
      ["a flag as the value", ["--expected-revision", "--json"]],
    ]
    for (const [name, flags] of bad) {
      for (const args of [
        ["master", "--provider", "p1", "--model", "mx", ...flags],
        provider("p9", flags),
        ["providers", "remove", "p1", ...flags],
      ]) {
        const connected = client({ ok: true, message: "Settings saved.", data: {} })
        const out = await runRuntimeCommand(args, undefined, connected)
        assert.equal(out.code, 2, `${name}: ${args.join(" ")}`)
        assert.match(out.output, /expected-revision/, name)
        assert.equal(connected.captured.length, 0, `${name}: nothing was sent`)
        assert.equal((await read()).settings_revision, now, `${name}: nothing was written`)
      }
    }
  })
})

test("connected: the reviewed revision is sent with the change, and a conflict names the current one without a second request", async () => {
  const current = "sr1_" + "c".repeat(64)
  const saved = client({
    ok: true,
    message: "Settings saved.",
    data: { settings: { master: { provider: "p", model: "m" } }, settings_revision: current },
  })
  const done = await runRuntimeCommand(
    ["master", "--provider", "p", "--model", "m", "--expected-revision", OLD],
    undefined,
    saved,
  )
  assert.equal(done.code, 0, done.output)
  assert.match(done.output, new RegExp(`Settings revision: ${current}`))
  assert.equal(saved.captured.length, 1)
  assert.equal(JSON.parse(saved.captured[0]!.body as string).expected_revision, OLD)
  for (const args of [
    ["master", "--provider", "p", "--model", "m", `--expected-revision=${OLD}`],
    provider("px", ["--expected-revision", OLD]),
    ["providers", "remove", "px", `--expected-revision=${OLD}`],
  ]) {
    const conflict = client({
      ok: false,
      message: "The settings changed.",
      data: { settings_reason: "conflict", settings_revision: current },
    })
    const out = await runRuntimeCommand(args, undefined, conflict)
    assert.notEqual(out.code, 0, args.join(" "))
    assert.match(out.output, new RegExp(`since revision ${OLD}`), args.join(" "))
    assert.match(out.output, new RegExp(`now ${current}`), args.join(" "))
    assert.match(out.output, /Nothing was changed/, args.join(" "))
    assert.equal(conflict.captured.length, 1, "one request, never repeated")
    assert.equal(JSON.parse(conflict.captured[0]!.body as string).expected_revision, OLD)
  }
  // Without the flag no condition is sent at all.
  const plain = client({ ok: true, message: "Settings saved.", data: {} })
  await runRuntimeCommand(["master", "--provider", "p", "--model", "m"], undefined, plain)
  assert.ok(!("expected_revision" in JSON.parse(plain.captured[0]!.body as string)))
})
