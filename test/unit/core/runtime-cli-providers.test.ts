/**
 * Checking a provider from the shell with no console open. The provider is a local stand-in that records every request, the
 * settings are a disposable profile, and the console port is a real one, so "no console" is a connection that was really refused.
 */
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { createServer, type RequestListener } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { runRuntimeCommand } from "../../../src/cli/runtime-cli.js"
import { exposeConsoleKey } from "../../../src/gui/access.js"
import { startGuiServer } from "../../../src/gui/server.js"
import type { CredentialRef } from "../../../src/runtime/providers/types.js"
import { PROVIDER_PRESETS } from "../../../src/runtime/provider-presets.js"
import { defaultSettings, readSettings, saveSettings, settingsFile } from "../../../src/runtime/settings.js"

const KEY_VARIABLE = "OPENCOMMS_TEST_PROVIDER_KEY"

async function listen(t: TestContext, handler: RequestListener) {
  const server = createServer(handler).listen(0, "127.0.0.1")
  await new Promise((resolve) => server.once("listening", resolve))
  const close = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
  t.after(close)
  return { port: (server.address() as AddressInfo).port, close }
}

async function shell(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "oc-cli-providers-")))
  const project = join(root, "project")
  mkdirSync(project)
  const names = ["OPENCOMMS_CONFIG_DIR", "OPENCOMMS_ORCH_API_PORT", KEY_VARIABLE]
  const saved = names.map((name) => [name, process.env[name]] as const)
  t.after(() => {
    for (const [name, value] of saved)
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    rmSync(root, { recursive: true, force: true, maxRetries: 4 })
  })
  process.env.OPENCOMMS_CONFIG_DIR = join(root, "config")
  delete process.env[KEY_VARIABLE]
  // A port that was free a moment ago: nothing answers on it.
  const unused = await listen(t, () => undefined)
  await unused.close()
  const usePort = (port: number) => (process.env.OPENCOMMS_ORCH_API_PORT = String(port))
  usePort(unused.port)

  const asked: Array<{ request: string; key: string | undefined }> = []
  let reply: RequestListener = (_request, response) =>
    response
      .setHeader("content-type", "application/json")
      .end(JSON.stringify({ object: "list", data: [{ id: "small", max_model_len: 8192 }, { id: "large" }] }))
  const provider = await listen(t, (request, response) => {
    asked.push({ request: `${request.method} ${request.url}`, key: request.headers.authorization })
    reply(request, response)
  })
  const save = (credential: CredentialRef = { source: "none" }) => {
    const settings = defaultSettings()
    settings.providers = [
      { id: "local", kind: "openai-compatible", base_url: `http://127.0.0.1:${provider.port}/v1`, credential },
    ]
    saveSettings(settings)
  }
  save()
  return {
    root,
    project,
    port: unused.port,
    provider: provider.port,
    usePort,
    asked,
    save,
    answer: (next: RequestListener) => (reply = next),
    run: (...words: string[]) => runRuntimeCommand(["providers", ...words], project),
  }
}

test("with no console, a check asks the saved provider once and changes nothing", async (t) => {
  const s = await shell(t)
  const before = readFileSync(settingsFile(), "utf8")

  const tested = await s.run("test", "local")
  assert.equal(tested.code, 0, tested.output)
  assert.match(tested.output, /^OK in \d+ ms\. Models: small, large$/)
  const listed = await s.run("models", "local")
  assert.deepEqual([listed.code, listed.output], [0, "small  8192 tokens\nlarge"])
  const scripted = JSON.parse((await s.run("test", "local", "--json")).output)
  assert.deepEqual([scripted.ok, scripted.data.ok, scripted.data.models], [true, true, ["small", "large"]])

  // One model listing for each command, and never a chat.
  assert.deepEqual(
    s.asked,
    Array.from({ length: 3 }, () => ({ request: "GET /v1/models", key: undefined })),
  )
  assert.equal(readFileSync(settingsFile(), "utf8"), before)
  assert.deepEqual(readdirSync(s.project), [], "no runtime or lease is left in the project")
})

test("a separate CLI process keeps each model on one display line and one complete JSON record", async (t) => {
  const s = await shell(t)
  const main = fileURLToPath(new URL("../../../src/cli/main.js", import.meta.url))
  const raw = "local-model\nbuild\u2028day\u0085one"
  s.answer((_, res) => res.setHeader("content-type", "application/json").end(JSON.stringify({ data: [{ id: raw }] })))
  const run = async (...words: string[]) =>
    (
      await promisify(execFile)(process.execPath, [main, "runtime", "providers", ...words], {
        cwd: s.project,
        windowsHide: true,
        timeout: 30000,
      })
    ).stdout.trimEnd()
  for (const action of ["models", "test"]) {
    const json = await run(action, "local", "--json")
    assert.doesNotMatch(json, /[\r\n\u0085\u2028\u2029]/)
    const response = JSON.parse(json)
    assert.equal(action === "test" ? response.data.models[0] : response.data.models[0].id, raw)
    const human = await run(action, "local")
    assert.doesNotMatch(human, /[\x00-\x1f\x7f-\x9f\u2028\u2029]/)
    assert.match(human, /local-model build day one/)
  }
  assert.deepEqual(
    s.asked.map((item) => item.request),
    Array(4).fill("GET /v1/models"),
  )
  assert.deepEqual(readdirSync(s.project), [])
})

test("a provider check never follows a redirect to a different destination", async (t) => {
  const s = await shell(t)
  let requests = 0
  const other = await listen(t, (_, res) => {
    requests++
    res.end()
  })
  s.answer((_, res) => res.writeHead(307, { location: "http://127.0.0.1:" + other.port + "/models" }).end())
  for (const action of ["models", "test"]) assert.notEqual((await s.run(action, "local")).code, 0)
  assert.equal(requests, 0)
  assert.equal(s.asked.length, 2)
})

test("with no console, a failed check keeps its reason and exit code", async (t) => {
  const s = await shell(t)
  s.answer((_request, response) => response.writeHead(404).end("404 page not found"))
  const tested = await s.run("test", "local")
  assert.deepEqual([tested.code, tested.output], [1, "Failed: Provider returned HTTP 404: 404 page not found"])
  const listed = await s.run("models", "local")
  assert.equal(listed.code, 2)
  assert.match(listed.output, /HTTP 404/)

  s.asked.length = 0
  for (const action of ["test", "models"]) {
    const unknown = await s.run(action, "other")
    assert.notEqual(unknown.code, 0)
    assert.match(unknown.output, /Provider other is not configured/)
  }
  assert.equal(s.asked.length, 0, "an unknown provider is never replaced by another one")
})

test("a likely setup mistake is explained in the answer, and the exit code stays the same", async (t) => {
  const s = await shell(t)
  const settings = defaultSettings()
  const provider = { id: "local", kind: "openai-compatible" as const, credential: { source: "none" as const } }
  const origin = `http://127.0.0.1:${s.provider}`
  settings.providers = [{ ...provider, base_url: origin, default_model: "smal\u2028l" }]
  saveSettings(settings)
  s.answer((_request, response) => response.writeHead(404).end("404 page not found"))
  const reason = `Provider returned HTTP 404: 404 page not found. The address may be wrong. Try ${origin}/v1 instead.`
  const failed = await s.run("test", "local")
  assert.deepEqual([failed.code, failed.output], [1, "Failed: " + reason])
  const listed = await s.run("models", "local")
  assert.deepEqual([listed.code, listed.output], [2, reason])
  assert.equal(JSON.parse((await s.run("test", "local", "--json")).output).data.error, reason)

  s.answer((_request, response) => response.end(JSON.stringify({ data: [{ id: "small" }] })))
  const passed = await s.run("test", "local")
  assert.equal(passed.code, 0, "advice about a model is not a failure")
  const lines = passed.output.split("\n")
  assert.equal(lines.length, 2)
  assert.match(lines[0]!, /^OK in \d+ ms\. Models: small$/)
  assert.match(lines[1]!, /^The server does not list the configured model smal l\. /)
  assert.deepEqual(
    s.asked.map((one) => one.request),
    Array(4).fill("GET /models"),
    "the suggested address is never tried",
  )
})

test("advice respects masking and a configuration changed during a failed check", async (t) => {
  const s = await shell(t)
  const sample = "synthetic-stand-in-572199"
  process.env[KEY_VARIABLE] = sample
  const settings = defaultSettings()
  const origin = "http://127.0.0.1:" + s.provider
  settings.providers = [
    {
      id: "local",
      kind: "openai-compatible",
      credential: { source: "env", name: KEY_VARIABLE },
      base_url: origin + "/v1",
      default_model: sample,
    },
  ]
  saveSettings(settings)
  for (const format of [[], ["--json"]]) {
    const checked = await s.run("test", "local", ...format)
    assert.equal(checked.code, 0)
    assert.equal(checked.output.includes(sample), false)
  }
  for (const action of ["test", "models"]) {
    settings.providers[0]!.base_url = origin
    saveSettings(settings)
    s.answer((_, res) => {
      settings.providers[0]!.base_url = origin + "/other/models"
      saveSettings(settings)
      res.writeHead(404).end("Missing")
    })
    const answer = await s.run(action, "local")
    assert.notEqual(answer.code, 0)
    assert.doesNotMatch(answer.output, /other|Try http/)
  }
})

test("with no console, a key comes from its reference and is never printed", async (t) => {
  const s = await shell(t)
  s.save({ source: "env", name: KEY_VARIABLE })
  const missing = await s.run("test", "local")
  assert.equal(missing.code, 1)
  assert.match(missing.output, /credential for provider local is not set/)
  assert.equal(s.asked.length, 0, "nothing is sent without the key the operator configured")

  const key = "stand-in-key-4f1c9a7e2b"
  process.env[KEY_VARIABLE] = key
  s.answer((_request, response) => response.writeHead(401).end(`Key ${key} was refused`))
  for (const words of [
    ["test", "local"],
    ["models", "local", "--json"],
  ]) {
    const refused = await s.run(...words)
    assert.notEqual(refused.code, 0)
    assert.match(refused.output, /HTTP 401/)
    assert.ok(!refused.output.includes(key), refused.output)
  }
  assert.deepEqual(
    s.asked.map((one) => one.key),
    ["Bearer " + key, "Bearer " + key],
  )
})

test("only a refused first connection counts as no console", async (t) => {
  const s = await shell(t)
  const unproven: Array<[string, RequestListener]> = [
    ["another program", (_request, response) => response.end("hello")],
    ["a console that refuses", (_request, response) => response.writeHead(403).end()],
    [
      "a proof that does not match",
      (_request, response) => response.writeHead(204, { "X-OpenComms-Proof": "x" }).end(),
    ],
    ["a dropped connection", (request) => request.socket.destroy()],
  ]
  for (const [what, handler] of unproven) {
    const listener = await listen(t, handler)
    s.usePort(listener.port)
    for (const action of ["test", "models"]) {
      const result = await s.run(action, "local")
      assert.notEqual(result.code, 0, what)
      assert.match(result.output, /Cannot verify the local console/, what)
    }
    await listener.close()
  }
  assert.equal(s.asked.length, 0, "the provider is not asked behind the console's back")
})

test("a running console decides, also when it is on another project or its answer is lost", async (t) => {
  const s = await shell(t)
  const other = join(s.root, "other")
  mkdirSync(other)
  const handle = await startGuiServer({ projectDir: other, port: s.port, hostname: "127.0.0.1" })
  const record = exposeConsoleKey(s.port, handle.token)
  const network = globalThis.fetch
  t.after(async () => {
    globalThis.fetch = network
    await handle.close()
    record.retire()
  })
  const elsewhere = await s.run("test", "local")
  assert.equal(elsewhere.code, 3)
  assert.match(elsewhere.output, /different project/)
  assert.equal(s.asked.length, 0)

  const here = () => runRuntimeCommand(["providers", "test", "local"], other)
  assert.equal((await here()).code, 0)
  assert.equal(s.asked.length, 1, "the console asked, and the command did not ask again")

  // The console has already asked when its answer disappears, even with the error code of a refused connection.
  for (const code of ["ECONNRESET", "ECONNREFUSED"]) {
    s.asked.length = 0
    globalThis.fetch = async (input, init) => {
      const response = await network(input, init)
      if (!String(input).endsWith("/api/runtime/providers")) return response
      await response.text()
      throw Object.assign(new Error("lost"), { code })
    }
    assert.notEqual((await here()).code, 0, code)
    assert.equal(s.asked.length, 1, code)
  }
  assert.ok(!existsSync(join(s.project, ".opencomms")))
})

test("a preset saves a new provider at the usual address and asks no server", async (t) => {
  const s = await shell(t)
  const network = globalThis.fetch
  const reached: string[] = []
  t.after(() => (globalThis.fetch = network))
  globalThis.fetch = (input, init) => (reached.push(new URL(String(input)).port), network(input, init))
  const [local] = readSettings().settings.providers
  for (const preset of PROVIDER_PRESETS) {
    const done = await s.run("add", "--preset", preset.id)
    assert.equal(done.code, 0, done.output)
    for (const line of [preset.values.base_url, ...preset.advice, preset.source, "providers test " + preset.values.id])
      assert.ok(done.output.includes(line), line)
    assert.match(done.output, /Settings revision: sr1_/)
  }
  assert.deepEqual(readSettings().settings.providers, [
    local,
    ...PROVIDER_PRESETS.map((p) => ({ ...p.values, credential: { source: "none" } })),
  ])
  assert.deepEqual([...new Set(reached)], [String(s.port)], "only the console's own port was tried")
  assert.equal(s.asked.length, 0)
})

test("options given with a preset win, in either spelling", async (t) => {
  const s = await shell(t)
  const words = ["--id=desk", "--url=http://127.0.0.1:8080/v1", "--model", "small", `--key-env=${KEY_VARIABLE}`]
  const done = await s.run("add", "--preset=llama-cpp", ...words, "--json")
  assert.equal(done.code, 0, done.output)
  assert.equal(JSON.parse(done.output).ok, true)
  assert.deepEqual(readSettings().settings.providers.at(-1), {
    id: "desk",
    kind: "openai-compatible",
    base_url: "http://127.0.0.1:8080/v1",
    credential: { source: "env", name: KEY_VARIABLE },
    default_model: "small",
  })
})

test("a preset never replaces a provider, and an unclear option is refused instead of guessed", async (t) => {
  const s = await shell(t)
  const settings = readSettings().settings
  const mine = { source: "env", name: KEY_VARIABLE } as const
  settings.providers.push({ ...PROVIDER_PRESETS[0]!.values, credential: mine, default_model: "chosen" })
  saveSettings(settings)
  const before = readFileSync(settingsFile(), "utf8")
  const stale = "sr1_" + "0".repeat(64)
  const refusals: Array<[string[], RegExp]> = [
    [["--preset", "ollama"], /Provider ollama already exists.*--id/],
    [["--preset", "vllm", "--id", "local"], /Provider local already exists/],
    [["--preset", "Ollama"], /Unknown preset Ollama\. Choose ollama, llama-cpp, vllm/],
    [["--preset"], /--preset needs a value/],
    [["--preset="], /--preset needs a value/],
    [["--preset", "vllm", "--url"], /--url needs a value/],
    [["--preset", "vllm", "--url", "--model", "m"], /--url needs a value/],
    [["--preset", "vllm", "--preset=ollama"], /--preset was given more than once/],
    [["--id", "a", "--url", "http://127.0.0.1:9/v1", "--key-env"], /--key-env needs a value/],
    [["--preset", "vllm", "--key-evn", KEY_VARIABLE], /Unknown option --key-evn for runtime providers add/],
    [["vllm"], /Unexpected word vllm/],
    [["--preset", "vllm", "--key-env", KEY_VARIABLE, "--key-store", "kept"], /--key-env or --key-store, not both/],
    [["--preset", "vllm", "--expected-revision", stale], /settings changed/],
    [["--preset", "vllm", "--url", "not an address"], /base_url/],
  ]
  for (const [words, reason] of refusals) {
    const refused = await s.run("add", ...words)
    assert.notEqual(refused.code, 0, words.join(" "))
    assert.match(refused.output, reason)
    assert.ok(refused.output.split("Nothing was changed.").length <= 2, "said once")
    assert.equal(readFileSync(settingsFile(), "utf8"), before, words.join(" "))
  }
  const machine = await s.run("add", "--preset", "ollama", "--json")
  assert.equal(machine.code, 2)
  assert.equal(JSON.parse(machine.output).ok, false)
  const reviewed = readSettings().revision
  assert.equal((await s.run("add", "--preset", "vllm", "--expected-revision", reviewed)).code, 0)

  // The way to replace it that the refusal describes: the key and the model are the ones given now.
  const url = PROVIDER_PRESETS[0]!.values.base_url
  assert.equal((await s.run("add", "--id", "ollama", "--url", url, "--model", "next")).code, 0)
  assert.deepEqual(
    readSettings().settings.providers.find((p) => p.id === "ollama"),
    {
      ...PROVIDER_PRESETS[0]!.values,
      credential: { source: "none" },
      default_model: "next",
    },
  )
  const savedBytes = readFileSync(settingsFile())
  for (const url of [
    "http://user:sample-pass@127.0.0.1:9931/v1",
    "https://local.example.test/v1?option=sample-pass",
    "https://local.example.test/v1#sample-pass",
  ]) {
    const shown = await s.run("add", "--preset", "llama-cpp", "--url", url)
    assert.notEqual(shown.code, 0)
    assert.doesNotMatch(shown.output, /sample-pass/)
    assert.match(shown.output, /base_url/)
    const scripted = await s.run("add", "--id", "unsafe", "--url", url, "--json")
    assert.equal(JSON.parse(scripted.output).ok, false)
    assert.doesNotMatch(scripted.output, /sample-pass/)
    assert.deepEqual(readFileSync(settingsFile()), savedBytes)
  }

  writeFileSync(settingsFile(), "{ damaged")
  assert.notEqual((await s.run("add", "--preset", "llama-cpp", "--id", "late")).code, 0)
  assert.equal(readFileSync(settingsFile(), "utf8"), "{ damaged")
})

test("CLI deployment checks the worker receipt and preserves a local preflight refusal", async (t) => {
  const s = await shell(t)
  const args = ["agents", "deploy", "--template", "general", "--name", "Writer", "--json"]
  const absent = await runRuntimeCommand(args, s.project)
  assert.notEqual(absent.code, 0)
  assert.match(JSON.parse(absent.output).message, /Cannot verify the local console/)
  const worker = { id: "agt_" + "c".repeat(20), name: "Writer", template_id: "general", is_master: false }
  for (const [reply, expected] of [
    [{ ok: true, data: { agent: worker } }, "ok"],
    [{ ok: true, data: { agent: { ...worker, template_id: "other" } } }, "outcome_uncertain"],
    [{ ok: true, data: { agent: { ...worker, is_master: true } } }, "outcome_uncertain"],
    [{ ok: true, data: { agent: { ...worker, id: "unknown" } } }, "outcome_uncertain"],
    [{ ok: true, data: {} }, "outcome_uncertain"],
    [{ ok: false, code: "execution_failed" }, "outcome_uncertain"],
    [{ ok: false, code: "execution_failed", data: { deployment: "refused" } }, "execution_failed"],
    [{ ok: false, outcome: "unknown", data: { deployment: "refused" } }, "outcome_uncertain"],
  ] as const) {
    let sent = 0
    const result = await runRuntimeCommand(args, s.project, {
      fetch: async () => {
        sent++
        return Response.json(reply, { status: reply.ok ? 200 : 400 })
      },
    })
    const answer = JSON.parse(result.output)
    assert.equal(answer.ok ? "ok" : answer.code, expected)
    assert.equal(result.code === 0, expected === "ok")
    assert.equal(sent, 1)
  }
})

test("a malformed settings revision returns one JSON refusal before an edit or check", async (t) => {
  const s = await shell(t)
  const initial = readFileSync(settingsFile())
  for (const words of [
    ["providers", "add", "--preset", "vllm"],
    ["providers", "remove", "local"],
    ["providers", "test", "local"],
    ["providers", "models", "local"],
    ["agents", "deploy", "--template", "general"],
    ["master", "--model", "another"],
  ]) {
    for (const options of [
      ["--expected-revision", "bad"],
      ["--expected-revision=bad"],
      ["--expected-revision=absent", "--expected-revision=absent"],
    ]) {
      const result = await runRuntimeCommand([...words, ...options, "--json"], s.project)
      assert.equal(result.code, 2, words.join(" "))
      const parsed = JSON.parse(result.output)
      assert.equal(parsed.ok, false)
      assert.match(parsed.message, /expected-revision/)
      assert.deepEqual(readFileSync(settingsFile()), initial)
    }
  }
  assert.equal(s.asked.length, 0)
})

test("CLI checks use the reviewed revision even without a console", async (t) => {
  const s = await shell(t)
  const first = readSettings()
  first.settings.runtime.max_agents = 6
  saveSettings(first.settings)
  for (const action of ["test", "models"]) {
    const refused = await s.run(action, "local", "--expected-revision", first.revision, "--json")
    assert.notEqual(refused.code, 0)
    assert.equal(JSON.parse(refused.output).data.settings_reason, "conflict")
  }
  assert.equal(s.asked.length, 0)
  const accepted = await s.run("test", "local", "--expected-revision=" + readSettings().revision, "--json")
  assert.equal(accepted.code, 0)
  assert.equal(s.asked.length, 1)
})

for (const viaConsole of [false, true])
  test(
    "a stale preset returns the current settings revision " + (viaConsole ? "through a console" : "without a console"),
    async (t) => {
      const s = await shell(t)
      if (viaConsole) {
        const handle = await startGuiServer({ projectDir: s.project, port: s.port, hostname: "127.0.0.1" })
        const key = exposeConsoleKey(s.port, handle.token)
        t.after(async () => {
          await handle.close()
          key.retire()
        })
      }
      const saved = readSettings()
      const initial = readFileSync(settingsFile())
      for (const reviewed of ["absent", "sr1_" + "a".repeat(64)]) {
        const options = ["add", "--preset=ollama", "--expected-revision", reviewed]
        const json = await s.run(...options, "--json")
        assert.equal(json.code, 2, json.output)
        const body = JSON.parse(json.output)
        assert.equal(body.ok, false)
        assert.deepEqual(body.data, { settings_reason: "conflict", settings_revision: saved.revision })
        const manual = await s.run(...options)
        assert.equal(manual.code, 2)
        for (const piece of [reviewed, saved.revision, "opencomms runtime settings", "Nothing was changed."])
          assert.ok(manual.output.includes(piece), manual.output)
      }
      assert.deepEqual(readFileSync(settingsFile()), initial)
      assert.equal(s.asked.length, 0)
    },
  )

for (const viaConsole of [false, true])
  test(
    "provider replacement reports only cleared settings, without their values " +
      (viaConsole ? "through a console" : "without a console"),
    async (t) => {
      const s = await shell(t)
      if (viaConsole) {
        const handle = await startGuiServer({ projectDir: s.project, port: s.port, hostname: "127.0.0.1" })
        const key = exposeConsoleKey(s.port, handle.token)
        t.after(async () => {
          await handle.close()
          key.retire()
        })
      }
      const settings = readSettings().settings
      const stored = settings.providers[0]!
      Object.assign(stored, {
        credential: { source: "env", name: KEY_VARIABLE },
        default_model: "private-choice",
        headers: { "X-Route": "local-identifier" },
        pricing: { "private-choice": { input_per_mtok: 7.25 } },
        max_retries: 0,
        timeout_ms: 24000,
      })
      const args = ["add", "--id", stored.id, "--url", stored.base_url]
      saveSettings(settings)
      const unchanged = await s.run(...args, "--key-env", KEY_VARIABLE)
      assert.equal(unchanged.code, 0, unchanged.output)
      assert.doesNotMatch(unchanged.output, /cleared/i)
      assert.deepEqual(readSettings().settings.providers[0], stored)
      const result = await s.run(...args)
      assert.equal(result.code, 0, result.output)
      assert.doesNotMatch(result.output, /local-identifier|private-choice|X-Route|7\.25|24000/)
      assert.ok(!result.output.includes(KEY_VARIABLE))
      const note = result.output.split("\n").find((line) => line.includes("cleared"))
      assert.ok(note, result.output)
      for (const field of ["credential reference", "default model", "headers", "pricing", "timeout", "retry limit"])
        assert.ok(note.includes(field), note)
      assert.deepEqual(readSettings().settings.providers[0], {
        id: stored.id,
        kind: stored.kind,
        base_url: stored.base_url,
        credential: { source: "none" },
      })
      saveSettings(settings)
      const changed = await s.run(...args, "--key-env", KEY_VARIABLE, "--url-extra")
      assert.equal(changed.code, 2)
      assert.doesNotMatch(changed.output, /cleared/i)
      const different = await s.run(...args, "--model", "replacement", "--key-store", "replacement", "--json")
      assert.equal(different.code, 0, different.output)
      const [summary] = JSON.parse(different.output).data.notes
      assert.match(summary, /headers.*pricing.*timeout.*retry limit/)
      assert.doesNotMatch(summary, /credential reference|default model|local-identifier|private-choice/)
      assert.equal(s.asked.length, 0)
    },
  )

test("a provider that another client saves after the check is not replaced", async (t) => {
  const s = await shell(t)
  const handle = await startGuiServer({ projectDir: s.project, port: s.port, hostname: "127.0.0.1" })
  const record = exposeConsoleKey(s.port, handle.token)
  const network = globalThis.fetch
  t.after(async () => {
    globalThis.fetch = network
    await handle.close()
    record.retire()
  })
  const theirs = {
    ...PROVIDER_PRESETS[0]!.values,
    base_url: "http://127.0.0.1:9/v1",
    credential: { source: "none" },
  } as const
  let reads = 0
  globalThis.fetch = async (input, init) => {
    const response = await network(input, init)
    if (!String(input).endsWith("/api/runtime/settings") || reads++) return response
    const text = await response.text()
    const settings = readSettings().settings
    settings.providers.push(theirs)
    saveSettings(settings)
    return new Response(text, { status: response.status, headers: response.headers })
  }
  const refused = await s.run("add", "--preset", "ollama")
  assert.equal(reads, 2, "one read and one refused write")
  assert.notEqual(refused.code, 0)
  assert.match(refused.output, /settings changed.*Nothing was changed/)
  assert.deepEqual(readSettings().settings.providers.at(-1), theirs)
  globalThis.fetch = network
  assert.match((await s.run("add", "--preset", "ollama")).output, /already exists/)
  assert.equal((await s.run("add", "--preset", "vllm")).code, 0, "and it works through a console")
})
