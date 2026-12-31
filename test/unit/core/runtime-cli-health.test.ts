/**
 * `opencomms runtime providers test <id>`: the CLI exit code for the runtime
 * provider health check.
 *
 * Invariant: the console always answers the provider test with HTTP 200 and
 * `ok: true` (see the `runtime_provider` handler in src/runtime/operations.ts);
 * the real health result is carried in `data` (`data.ok` / `data.error`). The
 * CLI exit code must reflect that health result:
 *   - an affirmative healthy result (data.ok === true) exits 0;
 *   - a failed, missing or invalid health result exits 1;
 *   - a non-OK transport keeps the standard mapping (e.g. HTTP 403 exits 4).
 * The raw JSON envelope (top-level ok, data.ok and the failure detail) and the
 * human output are preserved, and the request always goes to
 * POST /api/runtime/providers with the provider id as the target.
 *
 * Every case fakes the response through the injected TestClient: no live
 * endpoint, no credentials.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { runRuntimeCommand } from "../../../src/cli/runtime-cli.js"

const base = "http://127.0.0.1:4919"

type ProviderResult = { ok: boolean; latency_ms: number; models: string[]; error: string | null }

/** Mirror the server's runtime_provider handler for the "test" action. */
function providerTestEnvelope(result: ProviderResult) {
  return {
    ok: true,
    message: result.ok ? "The provider answered." : `The provider check failed: ${result.error}`,
    data: result,
  }
}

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

const healthy: ProviderResult = { ok: true, latency_ms: 12, models: ["gpt-4o", "gpt-4o-mini"], error: null }
const unhealthy: ProviderResult = {
  ok: false,
  latency_ms: 87,
  models: [],
  error: "Authentication failed: invalid API key",
}

function assertProviderTestHit(client: { captured: CapturedRequest[] }) {
  assert.equal(client.captured.length, 1)
  const request = client.captured[0]
  assert.ok(request, "expected exactly one request")
  assert.equal(request.url, `${base}/api/runtime/providers`)
  assert.equal(request.method, "POST")
  const body = JSON.parse(request.body as string)
  assert.equal(body.action, "test")
  assert.equal(body.provider_id, "prov_1")
}

test("providers test: successful health exits 0 with the plain summary", async () => {
  const client = makeClient(providerTestEnvelope(healthy))
  const result = await runRuntimeCommand(["providers", "test", "prov_1"], undefined, client)
  assertProviderTestHit(client)
  assert.equal(result.code, 0)
  assert.match(result.output, /OK in 12 ms\. Models: gpt-4o, gpt-4o-mini/)
})

test("providers test: successful health exits 0 with --json and the raw envelope", async () => {
  const client = makeClient(providerTestEnvelope(healthy))
  const result = await runRuntimeCommand(["providers", "test", "prov_1", "--json"], undefined, client)
  assertProviderTestHit(client)
  assert.equal(result.code, 0)
  const envelope = JSON.parse(result.output)
  assert.equal(envelope.ok, true)
  assert.equal(envelope.data.ok, true)
  assert.deepEqual(envelope.data.models, ["gpt-4o", "gpt-4o-mini"])
  assert.equal(envelope.data.error, null)
})

test("providers test: request goes to POST /api/runtime/providers with the provider id", async () => {
  const client = makeClient(providerTestEnvelope(healthy))
  const result = await runRuntimeCommand(["providers", "test", "prov_1"], undefined, client)
  assert.equal(result.code, 0)
  assertProviderTestHit(client)
})

test("providers test: failed health exits 1 (plain)", async () => {
  const client = makeClient(providerTestEnvelope(unhealthy))
  const result = await runRuntimeCommand(["providers", "test", "prov_1"], undefined, client)
  // Prove the failure is the failed health, not help/usage output: the request
  // must have hit the providers endpoint and the output must report the failed
  // health (not usage text).
  assertProviderTestHit(client)
  assert.match(result.output, /Failed: Authentication failed: invalid API key/)
  assert.equal(result.code, 1)
})

test("providers test: failed health exits 1 (--json)", async () => {
  const client = makeClient(providerTestEnvelope(unhealthy))
  const result = await runRuntimeCommand(["providers", "test", "prov_1", "--json"], undefined, client)
  assertProviderTestHit(client)
  assert.equal(result.code, 1)
  const envelope = JSON.parse(result.output)
  assert.equal(envelope.ok, true)
  assert.equal(envelope.data.ok, false)
  assert.equal(envelope.data.error, "Authentication failed: invalid API key")
})

test("providers test: failed health plain output preserves the failure detail", async () => {
  const client = makeClient(providerTestEnvelope(unhealthy))
  const result = await runRuntimeCommand(["providers", "test", "prov_1"], undefined, client)
  assertProviderTestHit(client)
  assert.match(result.output, /Failed: Authentication failed: invalid API key/)
})

test("providers test: failed health --json preserves the failure detail in data", async () => {
  const client = makeClient(providerTestEnvelope(unhealthy))
  const result = await runRuntimeCommand(["providers", "test", "prov_1", "--json"], undefined, client)
  assertProviderTestHit(client)
  const envelope = JSON.parse(result.output)
  assert.equal(envelope.ok, true)
  assert.equal(envelope.data.ok, false)
  assert.equal(envelope.data.error, "Authentication failed: invalid API key")
  assert.deepEqual(envelope.data.models, [])
})

test("providers test: HTTP 403 transport error remains exit 4", async () => {
  const client = makeClient({ ok: false, message: "Forbidden." }, 403)
  const result = await runRuntimeCommand(["providers", "test", "prov_1"], undefined, client)
  assertProviderTestHit(client)
  assert.equal(result.code, 4)
  assert.equal(result.output, "Forbidden.")
})

test("providers test: missing health result exits 1", async () => {
  const client = makeClient({
    ok: true,
    message: "The provider check failed.",
    data: { latency_ms: 87, models: [], error: "No health result." },
  })
  const result = await runRuntimeCommand(["providers", "test", "prov_1"], undefined, client)
  assertProviderTestHit(client)
  assert.equal(result.code, 1)
})

test("providers test: absent data exits 1", async () => {
  const client = makeClient({ ok: true, message: "The provider check failed." })
  const result = await runRuntimeCommand(["providers", "test", "prov_1"], undefined, client)
  assertProviderTestHit(client)
  assert.equal(result.code, 1)
})

test("providers test: invalid health result exits 1", async () => {
  const client = makeClient({
    ok: true,
    message: "The provider check failed.",
    data: { ok: "yes", latency_ms: 87, models: [], error: null },
  })
  const result = await runRuntimeCommand(["providers", "test", "prov_1"], undefined, client)
  assertProviderTestHit(client)
  assert.equal(result.code, 1)
})

const healthyEmpty: ProviderResult = { ok: true, latency_ms: 3, models: [], error: null }

test("providers test: healthy empty models exits 0 with the plain summary", async () => {
  const client = makeClient(providerTestEnvelope(healthyEmpty))
  const result = await runRuntimeCommand(["providers", "test", "prov_1"], undefined, client)
  assertProviderTestHit(client)
  assert.equal(result.code, 0)
  assert.match(result.output, /OK in 3 ms\. Models: /)
})

test("providers test: healthy empty models exits 0 with --json and the raw envelope", async () => {
  const client = makeClient(providerTestEnvelope(healthyEmpty))
  const result = await runRuntimeCommand(["providers", "test", "prov_1", "--json"], undefined, client)
  assertProviderTestHit(client)
  assert.equal(result.code, 0)
  const envelope = JSON.parse(result.output)
  assert.equal(envelope.ok, true)
  assert.equal(envelope.data.ok, true)
  assert.deepEqual(envelope.data.models, [])
  assert.equal(envelope.data.error, null)
})

test("providers test: malformed affirmative data (models not an array) exits 1", async () => {
  const client = makeClient({
    ok: true,
    message: "The provider answered.",
    data: { ok: true, latency_ms: 12, models: "gpt-4o", error: null },
  })
  const result = await runRuntimeCommand(["providers", "test", "prov_1"], undefined, client)
  assertProviderTestHit(client)
  assert.equal(result.code, 1)
  assert.equal(result.output, "Failed: Invalid provider test result.")
})

test("providers test: malformed affirmative data (non-string model) exits 1", async () => {
  const client = makeClient({
    ok: true,
    message: "The provider answered.",
    data: { ok: true, latency_ms: 12, models: ["gpt-4o", 42], error: null },
  })
  const result = await runRuntimeCommand(["providers", "test", "prov_1"], undefined, client)
  assertProviderTestHit(client)
  assert.equal(result.code, 1)
  assert.equal(result.output, "Failed: Invalid provider test result.")
})

test("providers test: malformed affirmative data (latency not a number) exits 1", async () => {
  const client = makeClient({
    ok: true,
    message: "The provider answered.",
    data: { ok: true, latency_ms: "12", models: ["gpt-4o"], error: null },
  })
  const result = await runRuntimeCommand(["providers", "test", "prov_1"], undefined, client)
  assertProviderTestHit(client)
  assert.equal(result.code, 1)
  assert.equal(result.output, "Failed: Invalid provider test result.")
})

test("providers test: malformed affirmative data (latency not finite) exits 1", async () => {
  const client = makeClient({
    ok: true,
    message: "The provider answered.",
    data: { ok: true, latency_ms: Number.POSITIVE_INFINITY, models: ["gpt-4o"], error: null },
  })
  const result = await runRuntimeCommand(["providers", "test", "prov_1"], undefined, client)
  assertProviderTestHit(client)
  assert.equal(result.code, 1)
  assert.equal(result.output, "Failed: Invalid provider test result.")
})

test("providers test: malformed affirmative data exits 1 with --json and the raw envelope", async () => {
  const client = makeClient({
    ok: true,
    message: "The provider answered.",
    data: { ok: true, latency_ms: "12", models: ["gpt-4o"], error: null },
  })
  const result = await runRuntimeCommand(["providers", "test", "prov_1", "--json"], undefined, client)
  assertProviderTestHit(client)
  assert.equal(result.code, 1)
  const envelope = JSON.parse(result.output)
  assert.equal(envelope.ok, true)
  assert.equal(envelope.data.ok, true)
  assert.equal(envelope.data.latency_ms, "12")
})
