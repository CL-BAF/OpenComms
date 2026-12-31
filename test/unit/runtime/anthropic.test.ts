import assert from "node:assert/strict"
import type { ServerResponse } from "node:http"
import { after, before, test } from "node:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { NativeRuntime } from "../../../src/runtime/runtime.js"
import { defaultSettings, validSettings } from "../../../src/runtime/settings.js"
import { CredentialStore, MemoryBackend } from "../../../src/runtime/credentials.js"
import { AnthropicAdapter, toAnthropicMessages } from "../../../src/runtime/providers/anthropic.js"
import {
  ProviderError,
  type ChatMessage,
  type InferenceRequest,
  type StreamEvent,
} from "../../../src/runtime/providers/types.js"
import { FakeProvider, json, type Handler } from "./fake-provider.js"

const KEY = "sk-ant-test-0123456789abcdef"
let fake: FakeProvider

before(async () => {
  fake = await new FakeProvider().start()
})
after(async () => {
  await fake.stop()
})

const models: Handler = json(200, {
  data: [
    {
      type: "model",
      id: "claude-test",
      display_name: "Test",
      created_at: "2026-01-01T00:00:00Z",
      max_input_tokens: 200_000,
      max_tokens: 8192,
    },
  ],
  has_more: false,
  first_id: "claude-test",
  last_id: "claude-test",
})

function events(list: Array<[string, Record<string, unknown>]>, hold = false): Handler {
  return (_req, res: ServerResponse) => {
    res.writeHead(200, { "content-type": "text/event-stream" })
    for (const [name, data] of list) res.write(`event: ${name}\ndata: ${JSON.stringify({ type: name, ...data })}\n\n`)
    if (!hold) res.end()
  }
}

const start = (usage: Record<string, number> = { input_tokens: 10, output_tokens: 1 }) =>
  [
    "message_start",
    {
      message: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        content: [],
        model: "claude-test",
        stop_reason: null,
        stop_sequence: null,
        usage,
      },
    },
  ] as [string, Record<string, unknown>]

async function collect(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = []
  for await (const e of stream) out.push(e)
  return out
}

async function rejection(promise: Promise<unknown>): Promise<ProviderError> {
  try {
    await promise
  } catch (error) {
    assert.ok(error instanceof ProviderError, String(error))
    return error
  }
  assert.fail("expected a rejection")
}

const adapter = () => new AnthropicAdapter({ base_url: fake.base, api_key: KEY })

test("streams text and tool use, reports usage including cache reads, and keeps the native content", async () => {
  fake.queue(
    models,
    events([
      start({ input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 4, cache_creation_input_tokens: 0 }),
      ["content_block_start", { index: 0, content_block: { type: "text", text: "" } }],
      ["content_block_delta", { index: 0, delta: { type: "text_delta", text: "Hi" } }],
      ["content_block_stop", { index: 0 }],
      [
        "content_block_start",
        { index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "read_file", input: {} } },
      ],
      ["content_block_delta", { index: 1, delta: { type: "input_json_delta", partial_json: '{"path":' } }],
      ["content_block_delta", { index: 1, delta: { type: "input_json_delta", partial_json: '"a.txt"}' } }],
      ["content_block_stop", { index: 1 }],
      ["message_delta", { delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 15 } }],
      ["message_stop", {}],
    ]),
  )
  const out = await collect(
    adapter().stream({
      model: "claude-test",
      system: "Be brief.",
      messages: [{ role: "user", content: "read a.txt" }],
      tools: [
        {
          name: "read_file",
          description: "Read",
          parameters: { type: "object", properties: { path: { type: "string" } } },
        },
      ],
      reasoning_effort: "high",
    }),
  )
  assert.deepEqual(out.slice(0, 3), [
    { type: "text", delta: "Hi" },
    { type: "tool_call", call: { id: "toolu_1", name: "read_file", arguments: '{"path":"a.txt"}' } },
    { type: "usage", usage: { input_tokens: 14, output_tokens: 15, cached_input_tokens: 4, reasoning_tokens: null } },
  ])
  const done = out[3] as Extract<StreamEvent, { type: "done" }>
  assert.equal(done.stop_reason, "tool_use")
  assert.equal(done.provider_content?.kind, "anthropic")
  assert.equal((done.provider_content?.content as unknown[]).length, 2)
  const request = fake.requests.at(-1)!
  assert.equal(request.path, "/v1/messages")
  // The SDK chooses the header for the API version it sends (x-api-key or a bearer token).
  assert.ok(
    request.headers["x-api-key"] === KEY || request.headers.authorization === "Bearer " + KEY,
    "the key is sent",
  )
  assert.ok(request.headers["anthropic-version"], "the API version header is sent")
  const body = request.body as Record<string, any>
  assert.equal(body.max_tokens, 8192, "capped by the model's reported output limit")
  assert.equal(body.system, "Be brief.")
  assert.deepEqual(body.output_config, { effort: "high" })
  assert.equal(body.tools[0].input_schema.type, "object")
  assert.equal(body.tools[0].eager_input_streaming, true)
})

test("tool results from one turn go back in a single user message; native content is replayed unchanged", () => {
  const native = [
    { type: "thinking", thinking: "", signature: "sig" },
    { type: "tool_use", id: "t1", name: "a", input: {} },
  ]
  const wire = toAnthropicMessages([
    { role: "user", content: "go" },
    {
      role: "assistant",
      content: "",
      tool_calls: [
        { id: "t1", name: "a", arguments: "{}" },
        { id: "t2", name: "b", arguments: '{"x":1}' },
      ],
    },
    { role: "tool", tool_call_id: "t1", name: "a", content: "one" },
    { role: "tool", tool_call_id: "t2", name: "b", content: "two", is_error: true },
    { role: "assistant", content: "next", provider_content: { kind: "anthropic", content: native } },
    { role: "assistant", content: "other provider", provider_content: { kind: "openai-compatible", content: ["x"] } },
  ])
  assert.deepEqual(wire[1], {
    role: "assistant",
    content: [
      { type: "tool_use", id: "t1", name: "a", input: {} },
      { type: "tool_use", id: "t2", name: "b", input: { x: 1 } },
    ],
  })
  assert.deepEqual(wire[2], {
    role: "user",
    content: [
      { type: "tool_result", tool_use_id: "t1", content: "one" },
      { type: "tool_result", tool_use_id: "t2", content: "two", is_error: true },
    ],
  })
  assert.equal(wire[3]!.content, native, "the same block objects, unchanged")
  assert.deepEqual(wire[4], { role: "assistant", content: [{ type: "text", text: "other provider" }] })
})

const eventsForTurn = () =>
  events([
    start(),
    ["content_block_start", { index: 0, content_block: { type: "thinking", thinking: "", signature: "" } }],
    ["content_block_delta", { index: 0, delta: { type: "signature_delta", signature: "opaque-fixture" } }],
    ["content_block_stop", { index: 0 }],
    ["content_block_start", { index: 1, content_block: { type: "text", text: "" } }],
    ["content_block_delta", { index: 1, delta: { type: "text_delta", text: "OK" } }],
    ["content_block_stop", { index: 1 }],
    ["message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } }],
    ["message_stop", {}],
  ])

test("preserved blocks follow the actual request across status changes, restarts and redaction", async () => {
  const run = async (request: InferenceRequest) => {
    fake.queue(eventsForTurn())
    const out = await collect(adapter().stream(request))
    const done = out.at(-1) as Extract<StreamEvent, { type: "done" }>
    assert.ok(done.provider_content)
    return {
      reply: JSON.parse(
        JSON.stringify({ role: "assistant", content: "OK", provider_content: done.provider_content }),
      ) as ChatMessage,
      body: fake.requests.at(-1)!.body as Record<string, any>,
    }
  }
  const first = {
    model: "claude-test",
    max_output_tokens: 100,
    system: "Stable instructions.",
    tools: [{ name: "read", description: "Read", parameters: { type: "object" } }],
    messages: [{ role: "user", content: "Start" }] as ChatMessage[],
    runtime_context: "State v1",
  }
  const one = await run(first)
  const second = {
    ...first,
    messages: [...first.messages, one.reply, { role: "user", content: "Next" }] as ChatMessage[],
    runtime_context: "State v2",
  }
  const two = await run(second)
  assert.deepEqual(two.body.messages.slice(0, one.body.messages.length), one.body.messages)
  const block = two.body.messages.find((m: any) => m.role === "assistant").content[0]
  assert.deepEqual(block, { type: "thinking", thinking: "", signature: "opaque-fixture" })
  assert.equal(two.body.system, first.system)
  assert.match(JSON.stringify(two.body.messages), /State v1.*State v2/)
  const history: ChatMessage[] = [...second.messages, two.reply, { role: "user", content: "Again" }]
  const replay = await run({ ...second, messages: history })
  assert.deepEqual(replay.body.messages.slice(0, two.body.messages.length), two.body.messages)
  assert.equal(JSON.stringify(replay.body.messages).match(/State v2/g)?.length, 1)

  const changed = (await run({ ...second, messages: history, system: "Revised instructions." })).body
  const legacy = structuredClone(history)
  for (const message of legacy)
    if (message.role === "assistant" && message.provider_content)
      message.provider_content = { kind: "anthropic", content: message.provider_content.content }
  for (const body of [
    changed,
    (await run({ ...second, messages: history, tools: [] })).body,
    (await run({ ...second, messages: [{ role: "user", content: "[redacted]" }, ...history.slice(1)] })).body,
    (await run({ ...second, messages: legacy })).body,
  ]) {
    assert.doesNotMatch(JSON.stringify(body), /opaque-fixture/)
    assert.equal(body.messages.filter((m: any) => m.role === "assistant").length, 2)
    assert.equal(JSON.stringify(body.messages).match(/"OK"/g)?.length, 2)
  }
  assert.equal(changed.system, "Revised instructions.")
})

test("a status change after a tool call leaves results grouped and retains the valid native turn", async () => {
  const calls = ["first", "second"].map((id) => ({ id, name: "read", arguments: "{}" }))
  fake.queue(
    events([
      start(),
      ["content_block_start", { index: 0, content_block: { type: "thinking", thinking: "", signature: "opaque" } }],
      ["content_block_stop", { index: 0 }],
      ...calls.flatMap(({ id, name }, i): Array<[string, Record<string, unknown>]> => [
        ["content_block_start", { index: i + 1, content_block: { type: "tool_use", id, name, input: {} } }],
        ["content_block_stop", { index: i + 1 }],
      ]),
      ["message_delta", { delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 4 } }],
      ["message_stop", {}],
    ]),
    eventsForTurn(),
    eventsForTurn(),
  )
  const request: InferenceRequest = {
    model: "claude-test",
    max_output_tokens: 100,
    system: "Stable",
    tools: [{ name: "read", description: "Read", parameters: { type: "object" } }],
    runtime_context: "Idle",
    messages: [{ role: "user", content: "go" }],
  }
  const reply = (await collect(adapter().stream(request))).at(-1)
  assert.ok(reply?.type === "done" && reply.provider_content)
  request.runtime_context = "Complete"
  request.messages.push(
    { role: "assistant", content: "", tool_calls: calls, provider_content: reply.provider_content },
    ...calls.map((call) => ({ role: "tool" as const, tool_call_id: call.id, name: call.name, content: call.id })),
  )
  for (const system of ["Stable", "Revised"]) {
    await collect(adapter().stream({ ...request, system }))
    const body = fake.requests.at(-1)!.body as Record<string, any>
    assert.equal(JSON.stringify(body.messages[1]).includes("opaque"), system === "Stable")
    assert.deepEqual(
      body.messages[1].content.filter((b: any) => b.type === "tool_use").map((b: any) => b.id),
      ["first", "second"],
    )
    assert.deepEqual(
      body.messages[2].content,
      calls.map(({ id }) => ({ type: "tool_result", tool_use_id: id, content: id })),
    )
    assert.deepEqual(body.messages[3], { role: "user", content: "Complete" })
    assert.doesNotMatch(JSON.stringify(body), /"replay"|"digest"/)
  }
})

test("a real master resumes its saved history with new task status outside the signed prefix", async () => {
  const projectDir = mkdtempSync(join(tmpdir(), "oc-prefix-"))
  const provider = await new FakeProvider().start()
  const settings = defaultSettings()
  settings.providers = [
    {
      id: "test",
      kind: "anthropic",
      base_url: provider.base,
      credential: { source: "none" },
      default_model: "claude-test",
    },
  ]
  settings.master.provider = "test"
  settings.master.model = "claude-test"
  const configured = validSettings(settings)
  const open = () => {
    const driver = new AnthropicAdapter({ base_url: provider.base, api_key: KEY })
    return new NativeRuntime({
      projectDir,
      loadSettings: () => configured,
      saveSettings: (s) => s,
      credentials: new CredentialStore(new MemoryBackend(), {}),
      adapterFor: () => driver,
    })
  }
  const turns = () =>
    provider.requests.filter((r) => r.path === "/v1/messages").map((r) => r.body as Record<string, any>)
  let runtime: NativeRuntime | undefined
  try {
    provider.queue(models, eventsForTurn(), models, eventsForTurn())
    runtime = open()
    runtime.start()
    runtime.chat("Inspect the queue.")
    await runtime.idle()
    assert.equal(turns().length, 1)
    await runtime.close()
    runtime = open()
    runtime.createTask("user", {
      title: "Do not promote this title to an instruction",
      description: "A local example",
      priority: "normal",
      criteria: ["a review"],
      depends_on: [],
      assign_to: null,
    })
    runtime.start()
    runtime.chat("Read the latest status.")
    await runtime.idle()
    const sent = turns()
    assert.equal(sent.length, 2)
    const [first, second] = [sent[0]!, sent[1]!]
    assert.equal(first.system, second.system)
    assert.deepEqual(first.tools, second.tools)
    assert.deepEqual(second.messages.slice(0, first.messages.length), first.messages)
    assert.doesNotMatch(JSON.stringify(second), /Do not promote this title/)
    assert.match(JSON.stringify(second.messages), /opaque-fixture/)
    assert.match(second.messages.at(-1).content, /open_tasks.*"status"/)
    assert.match(second.messages.at(-1).content, /Read the latest status/)
  } finally {
    await runtime?.close()
    await provider.stop()
    rmSync(projectDir, { recursive: true, force: true })
  }
})

test("maps API errors to typed provider errors and keeps the key out of messages", async () => {
  const err = (status: number, type: string, message: string, headers: Record<string, string> = {}) =>
    json(status, { type: "error", error: { type, message } }, headers)
  const stream = () =>
    collect(
      new AnthropicAdapter({ base_url: fake.base, api_key: KEY }).stream({
        model: "m",
        messages: [{ role: "user", content: "x" }],
        max_output_tokens: 100,
      }),
    )
  fake.queue(err(401, "authentication_error", `invalid x-api-key ${KEY}`))
  let e = await rejection(stream())
  assert.equal(e.kind, "authentication")
  assert.ok(!e.message.includes(KEY), e.message)
  fake.queue(err(429, "rate_limit_error", "slow down", { "retry-after": "3" }))
  e = await rejection(stream())
  assert.equal(e.kind, "rate_limited")
  assert.equal(e.retry_after_ms, 3000)
  fake.queue(err(529, "overloaded_error", "overloaded"))
  e = await rejection(stream())
  assert.equal(e.kind, "unavailable")
  assert.equal(e.retryable, true)
  fake.queue(err(400, "invalid_request_error", "prompt is too long: 300000 tokens > 200000 maximum"))
  e = await rejection(stream())
  assert.equal(e.kind, "context_length")
})

test("a refusal ends the turn as a content filter stop with its category", async () => {
  fake.queue(
    events([
      start(),
      [
        "message_delta",
        {
          delta: {
            stop_reason: "refusal",
            stop_sequence: null,
            stop_details: { type: "refusal", category: "cyber", explanation: "x" },
          },
          usage: { output_tokens: 1 },
        },
      ],
      ["message_stop", {}],
    ]),
  )
  const out = await collect(
    adapter().stream({ model: "m", messages: [{ role: "user", content: "x" }], max_output_tokens: 100 }),
  )
  const done = out.at(-1) as Extract<StreamEvent, { type: "done" }>
  assert.equal(done.stop_reason, "content_filter")
})

test("the caller's abort cancels a stream in progress", async () => {
  const controller = new AbortController()
  fake.queue(
    events(
      [
        start(),
        ["content_block_start", { index: 0, content_block: { type: "text", text: "" } }],
        ["content_block_delta", { index: 0, delta: { type: "text_delta", text: "a" } }],
      ],
      true,
    ),
  )
  const e = await rejection(
    (async () => {
      for await (const ev of adapter().stream({
        model: "m",
        messages: [{ role: "user", content: "x" }],
        max_output_tokens: 10,
        signal: controller.signal,
      }))
        if (ev.type === "text") controller.abort()
    })(),
  )
  assert.equal(e.kind, "cancelled")
})

test("lists models with their context windows", async () => {
  fake.queue(models)
  assert.deepEqual(await adapter().listModels(), [
    { id: "claude-test", context_length: 200_000, owned_by: "anthropic" },
  ])
  assert.equal(fake.requests.at(-1)!.path.split("?")[0], "/v1/models")
})
