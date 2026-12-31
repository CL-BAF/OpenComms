import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { OpenAICompatibleAdapter } from "../../../src/runtime/providers/openai-compatible.js"
import { parseSse } from "../../../src/runtime/providers/sse.js"
import { streamWithRetry } from "../../../src/runtime/providers/retry.js"
import { ProviderError, type StreamEvent } from "../../../src/runtime/providers/types.js"
import { FakeProvider, finishChunk, json, sse, textChunk } from "./fake-provider.js"

const KEY = "sk-testkey-0123456789abcdef"
let fake: FakeProvider

before(async () => {
  fake = await new FakeProvider().start()
})
after(async () => {
  await fake.stop()
})

const adapter = (options: Partial<ConstructorParameters<typeof OpenAICompatibleAdapter>[0]> = {}) =>
  new OpenAICompatibleAdapter({ base_url: fake.base, api_key: KEY, ...options })

async function collect(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const events: StreamEvent[] = []
  for await (const event of stream) events.push(event)
  return events
}

async function rejection(promise: Promise<unknown>): Promise<ProviderError> {
  try {
    await promise
  } catch (error) {
    assert.ok(error instanceof ProviderError, `expected ProviderError, got ${String(error)}`)
    return error
  }
  assert.fail("expected a rejection")
}

async function* bytes(...parts: string[]): AsyncGenerator<Uint8Array> {
  for (const part of parts) yield new TextEncoder().encode(part)
}

test("SSE parser handles CRLF split across chunks, multi-line data, comments and named events", async () => {
  const events = []
  for await (const event of parseSse(
    bytes("data: a\r", "\ndata: b\r\n\r\n: comment\n", "event: x\ndata:c\n\ndata: tail"),
  ))
    events.push(event)
  assert.deepEqual(events, [
    { event: "message", data: "a\nb" },
    { event: "x", data: "c" },
  ])
})

test("streams text, sends the system prompt first and authenticates with a bearer key", async () => {
  fake.queue(
    sse([
      textChunk("Hel"),
      textChunk("lo"),
      finishChunk("stop"),
      { choices: [], usage: { prompt_tokens: 12, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 4 } } },
    ]),
  )
  const events = await collect(
    adapter().stream({ model: "m1", system: "Be brief.", messages: [{ role: "user", content: "hi" }] }),
  )
  assert.deepEqual(events, [
    { type: "text", delta: "Hel" },
    { type: "text", delta: "lo" },
    { type: "usage", usage: { input_tokens: 12, output_tokens: 2, cached_input_tokens: 4, reasoning_tokens: null } },
    { type: "done", stop_reason: "end_turn" },
  ])
  const request = fake.requests.at(-1)!
  assert.equal(request.path, "/v1/chat/completions")
  assert.equal(request.headers.authorization, "Bearer " + KEY)
  const body = request.body as { messages: Array<{ role: string }>; stream: boolean; stream_options: unknown }
  assert.deepEqual(
    body.messages.map((m) => m.role),
    ["system", "user"],
  )
  assert.equal(body.stream, true)
  assert.deepEqual(body.stream_options, { include_usage: true })
})

test("assembles fragmented tool calls by index and reports tool use", async () => {
  fake.queue(
    sse([
      {
        choices: [
          { delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "read_file", arguments: '{"pa' } }] } },
        ],
      },
      { choices: [{ delta: { tool_calls: [{ index: 1, id: "c2", function: { name: "list", arguments: "{}" } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a.txt"}' } }] } }] },
      finishChunk("tool_calls"),
    ]),
  )
  const events = await collect(
    adapter().stream({
      model: "m1",
      messages: [{ role: "user", content: "read it" }],
      tools: [{ name: "read_file", description: "Read", parameters: { type: "object" } }],
    }),
  )
  assert.deepEqual(events, [
    { type: "tool_call", call: { id: "c1", name: "read_file", arguments: '{"path":"a.txt"}' } },
    { type: "tool_call", call: { id: "c2", name: "list", arguments: "{}" } },
    { type: "done", stop_reason: "tool_use" },
  ])
  const body = fake.requests.at(-1)!.body as { tools: Array<{ type: string; function: { name: string } }> }
  assert.equal(body.tools[0]!.type, "function")
  assert.equal(body.tools[0]!.function.name, "read_file")
})

test("sends prior tool calls and results back in wire form", async () => {
  fake.queue(sse([textChunk("done"), finishChunk("stop")]))
  await collect(
    adapter().stream({
      model: "m1",
      messages: [
        { role: "user", content: "go" },
        { role: "assistant", content: "", tool_calls: [{ id: "c1", name: "list", arguments: "{}" }] },
        { role: "tool", tool_call_id: "c1", name: "list", content: "a.txt" },
      ],
    }),
  )
  const body = fake.requests.at(-1)!.body as { messages: Array<Record<string, unknown>> }
  assert.deepEqual(body.messages[1], {
    role: "assistant",
    content: "",
    tool_calls: [{ id: "c1", type: "function", function: { name: "list", arguments: "{}" } }],
  })
  assert.deepEqual(body.messages[2], { role: "tool", tool_call_id: "c1", content: "a.txt" })
})

test("runtime observations are data and preserve structured tool results on compatible servers", async () => {
  fake.queue(sse([textChunk("OK"), finishChunk("stop")]))
  const output = JSON.stringify({ result: "exact" })
  await collect(
    adapter().stream({
      model: "m1",
      system: "Operator instructions",
      runtime_context: "New status",
      messages: [
        { role: "user", content: "go" },
        {
          role: "assistant",
          content: "",
          tool_calls: [{ id: "c1", name: "list", arguments: "{}" }],
          provider_content: {
            kind: "anthropic",
            content: [],
            replay: { digest: "unknown", context: "other provider" },
          },
        },
        { role: "tool", tool_call_id: "c1", name: "list", content: output },
      ],
    }),
  )
  const body = fake.requests.at(-1)!.body as { messages: Array<Record<string, unknown>> }
  assert.deepEqual(body.messages[0], { role: "system", content: "Operator instructions" })
  assert.deepEqual(body.messages[3], { role: "tool", tool_call_id: "c1", content: output })
  assert.deepEqual(body.messages[4], { role: "user", content: "New status" })
  assert.doesNotMatch(JSON.stringify(body), /other provider|replay|runtime_context/)
})

test("separates reasoning from answer text", async () => {
  fake.queue(sse([{ choices: [{ delta: { reasoning_content: "think" } }] }, textChunk("answer"), finishChunk("stop")]))
  const events = await collect(adapter().stream({ model: "m1", messages: [{ role: "user", content: "q" }] }))
  assert.deepEqual(events.slice(0, 2), [
    { type: "reasoning", delta: "think" },
    { type: "text", delta: "answer" },
  ])
})

test("maps HTTP failures to typed errors and redacts an echoed key", async () => {
  fake.queue(json(401, { error: { message: `bad key ${KEY}` } }))
  let error = await rejection(collect(adapter().stream({ model: "m", messages: [] })))
  assert.equal(error.kind, "authentication")
  assert.equal(error.retryable, false)
  assert.ok(!error.message.includes(KEY), error.message)

  fake.queue(json(429, { error: { message: "slow down" } }, { "retry-after": "2" }))
  error = await rejection(collect(adapter().stream({ model: "m", messages: [] })))
  assert.equal(error.kind, "rate_limited")
  assert.equal(error.retry_after_ms, 2000)
  assert.equal(error.retryable, true)

  fake.queue(json(400, { error: { message: "the request exceeds the available context size" } }))
  error = await rejection(collect(adapter().stream({ model: "m", messages: [] })))
  assert.equal(error.kind, "context_length")

  fake.queue(json(503, { error: "loading model" }))
  error = await rejection(collect(adapter().stream({ model: "m", messages: [] })))
  assert.equal(error.kind, "unavailable")
})

test("a stream that ends without completion is an error, not a short answer", async () => {
  fake.queue(sse([textChunk("partial")], { done: false }))
  const error = await rejection(collect(adapter().stream({ model: "m", messages: [] })))
  assert.equal(error.kind, "network")
})

test("an error event inside the stream is reported", async () => {
  fake.queue(sse([textChunk("a"), { error: { message: "server crashed" } }]))
  const error = await rejection(collect(adapter().stream({ model: "m", messages: [] })))
  assert.equal(error.kind, "unavailable")
  assert.match(error.message, /server crashed/)
})

test("the caller's abort cancels a stream in progress", async () => {
  const controller = new AbortController()
  fake.queue((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.write(`data: ${JSON.stringify(textChunk("first"))}\n\n`)
  })
  const stream = adapter().stream({ model: "m", messages: [], signal: controller.signal })
  const error = await rejection(
    (async () => {
      for await (const event of stream) if (event.type === "text") controller.abort()
    })(),
  )
  assert.equal(error.kind, "cancelled")
})

test("a silent provider times out", async () => {
  fake.queue((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.write(": keep\n")
  })
  const error = await rejection(collect(adapter({ idle_timeout_ms: 150 }).stream({ model: "m", messages: [] })))
  assert.equal(error.kind, "timeout")
})

test("refuses to send a credential in clear text to another host or in a header", () => {
  assert.throws(
    () => new OpenAICompatibleAdapter({ base_url: "http://example.com/v1", api_key: KEY }),
    (e: unknown) => e instanceof ProviderError && /https/.test(e.message),
  )
  assert.doesNotThrow(() => new OpenAICompatibleAdapter({ base_url: "http://example.com/v1", api_key: null }))
  assert.throws(
    () => new OpenAICompatibleAdapter({ base_url: fake.base, api_key: null, headers: { Authorization: "Bearer x" } }),
    ProviderError,
  )
  assert.throws(
    () => new OpenAICompatibleAdapter({ base_url: "https://user:pw@example.com/v1", api_key: null }),
    ProviderError,
  )
})

test("lists models with any reported context length", async () => {
  fake.queue(
    json(200, {
      data: [
        { id: "a", context_length: 8192, owned_by: "x" },
        { id: "b", max_model_len: 4096 },
        { id: "c" },
        { nope: 1 },
      ],
    }),
  )
  assert.deepEqual(await adapter().listModels(), [
    { id: "a", context_length: 8192, owned_by: "x" },
    { id: "b", context_length: 4096 },
    { id: "c", context_length: null },
  ])
  assert.equal(fake.requests.at(-1)!.path, "/v1/models")
})

test("retries a retryable failure before output, never after it", async () => {
  const sleeps: number[] = []
  const sleep = async (ms: number) => {
    sleeps.push(ms)
  }
  const policy = { max_retries: 2, base_delay_ms: 10, max_delay_ms: 100 }

  fake.queue(json(503, { error: "busy" }), sse([textChunk("ok"), finishChunk("stop")]))
  const events = await collect(streamWithRetry(adapter(), { model: "m", messages: [] }, policy, {}, sleep))
  assert.equal(events[0]!.type, "text")
  assert.equal(sleeps.length, 1)

  fake.queue(sse([textChunk("partial")], { done: false }))
  const before = fake.requests.length
  await rejection(collect(streamWithRetry(adapter(), { model: "m", messages: [] }, policy, {}, sleep)))
  assert.equal(fake.requests.length - before, 1, "a stream that already produced output must not be retried")

  fake.queue(json(503, {}), json(503, {}), json(503, {}))
  const start = fake.requests.length
  const error = await rejection(collect(streamWithRetry(adapter(), { model: "m", messages: [] }, policy, {}, sleep)))
  assert.equal(error.kind, "unavailable")
  assert.equal(fake.requests.length - start, 3, "one attempt plus two retries")

  fake.queue(json(401, {}))
  const once = fake.requests.length
  await rejection(collect(streamWithRetry(adapter(), { model: "m", messages: [] }, policy, {}, sleep)))
  assert.equal(fake.requests.length - once, 1, "authentication failures are not retried")
})
