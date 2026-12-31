/**
 * `opencomms runtime providers add|list`: the settings fallback path.
 *
 * Settings and credentials work with no console running (they are per user, not
 * per runtime), but a write that never lands must not be reissued locally and a
 * read must never create the settings file.
 *
 * Invariants reproduced here (OC21-A24, L2 and L4):
 *   - `providers add` after the console throws (a lost receipt): exactly one POST,
 *     a non-zero exit, an uncertainty signal surfaced, and no local settings write or replay;
 *   - `providers add` when the console answers HTTP 403: refused with code 4, no local fallback;
 *   - `providers list` with an empty profile and no reachable console: the
 *     inspection never creates the settings file.
 *
 * Every case fakes the console through the injected TestClient and uses a
 * disposable, empty config dir (OPENCOMMS_CONFIG_DIR); no live endpoint, no
 * credentials, no shared state. Assertions verify the actual request (one POST,
 * intended arguments, no edit on a list) and the outcome, without prescribing
 * exact CLI prose.
 */
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { runRuntimeCommand } from "../../../src/cli/runtime-cli.js"
import { settingsFile } from "../../../src/runtime/settings.js"

const base = "http://127.0.0.1:4919"

// A unique, harmless marker that only appears in the injected 403 reply, so the
// test can prove the refusal came from the console rather than a local fallback.
const refusalMarker = "oc21-a24-403-refusal"

type CapturedRequest = { url: string; method?: string; body?: string }

/**
 * Build a TestClient whose fetch is faked. `captured` records every request the
 * CLI made, so the tests can assert the exact endpoint, method and body.
 */
function makeClient(envelope: unknown, status = 200) {
  const captured: CapturedRequest[] = []
  const fetch = async (url: string, init?: unknown) => {
    const request = (init ?? {}) as { method?: string; body?: string }
    captured.push({ url, method: request.method, body: request.body })
    return new Response(JSON.stringify(envelope), {
      status,
      headers: { "content-type": "application/json" },
    })
  }
  return { base, fetch, captured }
}

/**
 * Build a TestClient whose fetch records the request and then throws, mimicking
 * the console dropping the connection before it returns a receipt (a lost receipt).
 */
function makeThrowingClient(error: Error) {
  const captured: CapturedRequest[] = []
  const fetch = async (url: string, init?: unknown) => {
    const request = (init ?? {}) as { method?: string; body?: string }
    captured.push({ url, method: request.method, body: request.body })
    throw error
  }
  return { base, fetch, captured }
}

/** Run a command inside a fresh, empty config dir, restoring the previous one after. */
async function withDisposableConfig<T>(fn: () => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "oc-settings-"))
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

const addArgs = [
  "providers",
  "add",
  "--id",
  "prov_1",
  "--kind",
  "openai-compatible",
  "--url",
  "http://127.0.0.1:4919",
  "--model",
  "gpt-4o",
]

function assertAddHit(client: { captured: CapturedRequest[] }) {
  assert.equal(client.captured.length, 1)
  const request = client.captured[0]
  assert.ok(request, "expected exactly one request")
  assert.equal(request.url, `${base}/api/runtime/settings`)
  assert.equal(request.method, "POST")
  const body = JSON.parse(request.body as string)
  assert.equal(body.provider.id, "prov_1")
  assert.equal(body.provider.base_url, "http://127.0.0.1:4919")
  assert.equal(body.provider.credential.source, "none")
}

const listMutationKeys = [
  "provider",
  "settings",
  "remove_provider",
  "master",
  "defaults",
  "runtime",
  "ui",
  "template",
  "remove_template",
  "import_templates",
  "mcp_server",
  "remove_mcp_server",
]

function assertListRead(client: { captured: CapturedRequest[] }) {
  const requests = client.captured
  assert.ok(requests.length <= 1, "a list read should not issue more than one request")
  const request = requests[0]
  if (request) {
    const body = request.body !== undefined ? JSON.parse(request.body) : {}
    for (const key of listMutationKeys) assert.ok(!(key in body), `a list read must not mutate settings (${key})`)
  }
}

test("providers add: a lost receipt surfaces uncertainty and writes no local settings", async () => {
  const client = makeThrowingClient(new Error("ECONNRESET"))
  await withDisposableConfig(async () => {
    const result = await runRuntimeCommand(addArgs, undefined, client)
    assertAddHit(client)
    assert.notEqual(result.code, 0, "a lost receipt must not look like success")
    assert.match(
      result.output,
      /uncertain|unknown outcome|unknown result|no response|no receipt/i,
      "a lost receipt should surface an uncertainty signal",
    )
    assert.ok(!existsSync(settingsFile()), "a lost receipt must not write local settings")
  })
})

test("providers add: HTTP 403 refuses without a local fallback", async () => {
  const client = makeClient({ ok: false, message: refusalMarker }, 403)
  await withDisposableConfig(async () => {
    const result = await runRuntimeCommand(addArgs, undefined, client)
    assertAddHit(client)
    assert.equal(result.code, 4, "a 403 must be refused with refusal code 4")
    assert.ok(result.output.includes(refusalMarker), "the exact injected refusal marker must survive in the output")
    assert.ok(!existsSync(settingsFile()), "a 403 must not fall back to a local write")
  })
})

test("providers list: inspecting with no reachable console never creates settings", async () => {
  const client = makeThrowingClient(new Error("ECONNREFUSED"))
  await withDisposableConfig(async () => {
    const result = await runRuntimeCommand(["--json", "providers"], undefined, client)
    assertListRead(client)
    assert.equal(result.code, 0, "an empty list read should not fail")
    const payload = JSON.parse(result.output)
    assert.equal(payload.ok, true, "the list should report ok")
    assert.deepEqual(payload.data.settings.providers, [], "the list should return an empty provider list")
    assert.ok(!existsSync(settingsFile()), "listing providers must not create the settings file")
  })
})

test("providers add: a successful console write does not write local settings", async () => {
  const client = makeClient({ ok: true, message: "Settings saved.", data: { settings: { providers: [] } } })
  await withDisposableConfig(async () => {
    const result = await runRuntimeCommand(addArgs, undefined, client)
    assertAddHit(client)
    assert.equal(result.code, 0, "a console-handled write should succeed")
    assert.ok(!existsSync(settingsFile()), "a successful console write must not also write local settings")
  })
})
