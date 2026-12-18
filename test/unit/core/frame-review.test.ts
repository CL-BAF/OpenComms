/** Stdio contracts only. No provider, terminal session or credential is required. */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Readable, Writable } from "node:stream"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { boundedJsonFrames } from "../../../src/core/json-frames.js"
import { StateStore } from "../../../src/core/store.js"
import { McpStdioServer } from "../../../src/mcp/server.js"
import {
  BRIDGE_MAX_LINE_BYTES,
  BRIDGE_MAX_LINE_CHARS,
  boundedBridgeLines,
  handshakeAnnouncement,
  runBridge,
  type BridgeDeps,
} from "../../../src/orchestrator/bridge.js"

const ack = '{"hello_ok":true}\n'
const create = (id: string, name = id) => JSON.stringify({ id, cmd: "session_create", args: { name } }) + "\n"
const list = (id: string) => JSON.stringify({ id, cmd: "sessions_list" }) + "\n"
const replies = (lines: string[]) => lines.map((line) => JSON.parse(line))

function native() {
  const lines: string[] = []
  const errors: string[] = []
  const names: unknown[] = []
  const deps: BridgeDeps = {
    api: {} as BridgeDeps["api"],
    guiReads: { sessions: () => ({ ok: true, message: "ok", data: "" }) } as BridgeDeps["guiReads"],
    guiWrites: {
      sessionCreate: async (args: Record<string, unknown>) => {
        names.push(args.name)
        return { ok: true, message: "done" }
      },
    } as BridgeDeps["guiWrites"],
    write: (line) => lines.push(line),
    error: (text) => errors.push(text),
  }
  return { deps, lines, names, errors }
}

test("TypeScript uses the byte, UTF-16 and hello budgets of the Rust sidecar", () => {
  let dir = dirname(fileURLToPath(import.meta.url))
  const path = () => join(dir, "desktop", "src-tauri", "src", "bridge_io.rs")
  while (!existsSync(path()) && dirname(dir) !== dir) dir = dirname(dir)
  const rust = readFileSync(path(), "utf8")
  const value = (key: string) => {
    const match = new RegExp("const " + key + ": usize = ([0-9_]+);").exec(rust)
    assert.ok(match, key)
    return Number(match[1]!.replaceAll("_", ""))
  }
  assert.equal(BRIDGE_MAX_LINE_BYTES, value("MAX_LINE_BYTES"))
  assert.equal(BRIDGE_MAX_LINE_CHARS, value("MAX_REQUEST_UNITS"))
  assert.ok(Buffer.byteLength(handshakeAnnouncement() + "\n") <= value("MAX_HELLO_BYTES"))
})

test("split bytes, CRLF and string surrogate pairs round trip without replacement", async () => {
  const wide = "a🦦東京é"
  const chunks = Buffer.from(wide + "\r\n")
  const inputs = [...Array.from(chunks, (byte) => Uint8Array.of(byte)), "a\ud83e", "\udda6東京", "é\n", "tail"]
  const frames = []
  for await (const frame of boundedBridgeLines(Readable.from(inputs))) frames.push(frame)
  assert.deepEqual(frames, [{ line: wide }, { line: wide }, { error: "partial" }])
})

test("each invalid frame is discarded once and the next line remains readable", async () => {
  const input = Readable.from([
    Buffer.from([0xe2]),
    Buffer.from([0x82, 10, 0x80, 10]),
    "ééé",
    "é",
    "discard",
    "discard\nokay\n",
    "\ud800",
    "wrong\nok\n",
    "a\udc00\n",
    "\ud800\n",
    "12345\n",
    "\n",
    "12",
    "345678",
  ])
  const frames = []
  for await (const frame of boundedJsonFrames(input, { maxBytes: 7, maxUnits: 4 })) frames.push(frame)
  assert.deepEqual(frames, [
    { error: "utf8" },
    { error: "utf8" },
    { error: "oversized" },
    { line: "okay" },
    { error: "utf8" },
    { line: "ok" },
    { error: "utf8" },
    { error: "utf8" },
    { error: "oversized" },
    { line: "" },
    { error: "oversized" },
  ])
})

test("native acknowledgement and nested arguments reject duplicate decoded fields and malformed bytes before execution", async () => {
  const f = native()
  const badAck = '{"hello_ok":false,"hello_\\u006fk":true}\n'
  const invalidByte = Buffer.from([255])
  await runBridge(
    f.deps,
    Readable.from([
      badAck,
      create("before-ack"),
      '{"hello_ok":true,"extra":"',
      invalidByte,
      '"}\n',
      create("before-valid-ack"),
      ack,
      '{"id":"test","cmd":"session_create","\\u0063md":"session_create"}\n',
      '{"id":"test","cmd":"session_create","args":{"name":"private-value","n\\u0061me":"wrong"}}\n',
      '{"id":"test","cmd":"session_create","args":{"name":"private-value',
      invalidByte,
      '"}}\n',
      create("done", "東京🦦"),
      create("partial").trimEnd(),
    ]),
  )
  assert.deepEqual(f.names, ["東京🦦"])
  const [hello, ...body] = replies(f.lines)
  assert.equal(hello.hello, "opencomms-coordinator")
  assert.deepEqual(
    body.map((v) => v.code ?? v.id),
    ["invalid_request", "invalid_request", "invalid_request", "done", "invalid_request"],
  )
  assert.match(body[2].message, /UTF-8/)
  assert.match(body.at(-1).message, /incomplete/)
  assert.doesNotMatch([...f.lines, ...f.errors].join("\n"), /private-value|before-ack|before-valid-ack/)
})

test("sidecar handles a full-width request at its UTF-16 cap, then recovers from both limits", async () => {
  const f = native()
  const prefix = create("bounded", "")
  const room = BRIDGE_MAX_LINE_CHARS - (prefix.length - 1)
  const full = create("bounded", "界".repeat(room))
  assert.equal(full.length - 1, BRIDGE_MAX_LINE_CHARS)
  const over = full.replace("界", "界界")
  await runBridge(
    f.deps,
    Readable.from([
      ack,
      Buffer.from(full),
      Buffer.from(over),
      Buffer.alloc(BRIDGE_MAX_LINE_BYTES, 97),
      "discarded\n",
      create("last"),
    ]),
  )
  assert.equal(f.names.length, 2)
  assert.equal((f.names[0] as string).length, room)
  assert.equal(f.names[1], "last")
  assert.deepEqual(
    replies(f.lines.slice(1)).map((v) => v.id),
    ["bounded", null, null, "last"],
  )
  assert.ok(replies(f.lines.slice(2, 4)).every((v) => v.code === "invalid_request" && v.message.includes("too large")))
})

test("native writes serialize even with multiple requests in a single input chunk", async () => {
  const f = native()
  const order: string[] = []
  const record = f.deps.guiWrites.sessionCreate
  f.deps.guiWrites.sessionCreate = async (args) => {
    order.push("run-" + args.name)
    return record(args)
  }
  f.deps.write = async (line) => {
    const name = JSON.parse(line).id ?? "hello"
    order.push("write-" + name)
    await new Promise<void>((resolve) => setImmediate(resolve))
    order.push("flush-" + name)
  }
  await runBridge(f.deps, Readable.from([ack + create("one") + create("two")]))
  assert.deepEqual(order, [
    "write-hello",
    "flush-hello",
    "run-one",
    "write-one",
    "flush-one",
    "run-two",
    "write-two",
    "flush-two",
  ])
})

test("a broken output pipe stops the native loop without a second response or side effect", async () => {
  const f = native()
  f.deps.write = async (line) => {
    f.lines.push(line)
    if (f.lines.length > 1) throw new Error("write failed")
  }
  await assert.rejects(runBridge(f.deps, Readable.from([ack + create("first") + create("second")])), /write failed/)
  assert.equal(f.lines.length, 2)
  assert.deepEqual(f.names, ["first"])
})

test("the native reply budget includes LF and preserves correlation and uncertainty", async () => {
  const f = native()
  let data: unknown = ""
  f.deps.guiReads.sessions = () => ({ ok: true, message: "ok", data })
  await runBridge(f.deps, Readable.from([ack + list("size")]))
  const available = BRIDGE_MAX_LINE_BYTES - 1 - Buffer.byteLength(f.lines[1]!)
  const exact = "界".repeat(Math.floor(available / 3)) + "x".repeat(available % 3)
  data = exact
  f.lines.length = 0
  await runBridge(f.deps, Readable.from([ack + list("size")]))
  assert.equal(Buffer.byteLength(f.lines[1]!) + 1, BRIDGE_MAX_LINE_BYTES)
  assert.equal(JSON.parse(f.lines[1]!).ok, true)
  f.lines.length = 0
  data = exact + "x"
  f.deps.guiWrites.sessionCreate = async (args) => {
    f.names.push(args.name)
    return { ok: true, message: "ok", data: args.name === "huge" ? "private-value" + exact : { unsupported: 1n } }
  }
  await runBridge(f.deps, Readable.from([ack + list("size") + create("huge") + create("invalid")]))
  const [read, huge, invalid] = replies(f.lines.slice(1))
  assert.equal(read.id, "size")
  assert.equal(read.code, "response_unavailable")
  assert.equal(read.ok, false)
  for (const [reply, id] of [
    [huge, "huge"],
    [invalid, "invalid"],
  ]) {
    assert.equal(reply.id, id)
    assert.equal(reply.request_id, id)
    assert.equal(reply.operation, "session_create")
    assert.equal(reply.outcome, "unknown")
    assert.equal(reply.code, "outcome_uncertain")
    assert.match(reply.message, /uncertain.*before retrying/i)
  }
  assert.deepEqual(f.names, ["huge", "invalid"])
  assert.ok(f.lines.every((v) => Buffer.byteLength(v) < 16_384))
  assert.doesNotMatch(f.lines.join("\n"), /private-value/)
})

const rpc = (id: number, text: string) =>
  JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "record", arguments: { text } } }) + "\n"
function mcp() {
  const order: string[] = []
  const lines: string[] = []
  const server = new McpStdioServer({
    name: "frame-fixture",
    version: "1",
    tools: [
      {
        name: "record",
        description: "local transport fixture",
        inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
        async execute(args) {
          order.push("run-" + args.text)
          return {
            text: "ok",
            afterWrite: async (written) => {
              await new Promise<void>((resolve) => setImmediate(resolve))
              order.push("receipt-" + args.text + "-" + written)
            },
          }
        },
      },
    ],
  })
  const sink = new Writable({
    write(chunk, _encoding, done) {
      const line = chunk.toString("utf8")
      lines.push(line)
      setImmediate(() => {
        order.push("write-" + JSON.parse(line).id)
        done()
      })
    },
  })
  return { server, order, lines, sink }
}

test("MCP rejects duplicate keys, invalid UTF-8 and excess nesting with no tool invocation", async () => {
  const f = mcp()
  const badRoot = rpc(1, "private-value").replace('"id":1', '"id":1,"\\u0069d":2')
  const nested = rpc(2, "private-value").replace(
    '"text":"private-value"',
    '"text":"private-value","t\\u0065xt":"other"',
  )
  const broken = rpc(3, "private-value").split("private-value")
  const complex = rpc(4, "private-value").replace(
    '"jsonrpc":',
    '"details":' + "[".repeat(129) + "0" + "]".repeat(129) + ',"jsonrpc":',
  )
  const good = Buffer.from(rpc(5, "東京🦦"))
  const at = good.indexOf(Buffer.from("🦦"))
  await f.server.serve(
    Readable.from([
      "null\n[]\n",
      badRoot,
      nested,
      broken[0]!,
      Buffer.from([0xc3, 0x28]),
      broken[1]!,
      complex,
      good.subarray(0, at + 1),
      good.subarray(at + 1),
      rpc(6, "partial").trimEnd(),
    ]),
    f.sink,
  )
  assert.deepEqual(
    replies(f.lines).map((v) => v.error?.code ?? v.id),
    [-32600, -32600, -32700, -32700, -32700, -32700, 5, -32700],
  )
  assert.doesNotMatch(f.lines.join("\n"), /private-value|partial/)
  assert.deepEqual(
    f.order.filter((item) => !item.startsWith("write-")),
    ["run-東京🦦", "receipt-東京🦦-true"],
  )
})

test("MCP preserves write and receipt backpressure through EOF", async () => {
  const f = mcp()
  await f.server.serve(Readable.from([rpc(1, "a") + rpc(2, "b")]), f.sink)
  assert.deepEqual(f.order, ["run-a", "write-1", "receipt-a-true", "run-b", "write-2", "receipt-b-true"])
})

test("CLI sidecar recovers after malformed input and persists only the complete acknowledged operation", (t) => {
  const root = mkdtempSync(join(tmpdir(), "oc-frame-project-"))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const cli = fileURLToPath(new URL("../../../src/cli/main.js", import.meta.url))
  const result = spawnSync(process.execPath, [cli, "bridge", "--project", root], {
    cwd: root,
    env: {
      SystemRoot: process.env.SystemRoot,
      windir: process.env.windir,
      PATH: root,
      HOME: root,
      USERPROFILE: root,
      TEMP: root,
      TMP: root,
      LOCALAPPDATA: root,
      APPDATA: root,
      OPENCOMMS_NO_SPAWN: "1",
      OPENCOMMS_NO_WIZARD: "1",
      OPENCOMMS_CONFIG_DIR: join(root, "settings"),
    },
    encoding: "utf8",
    windowsHide: true,
    timeout: 15_000,
    input: Buffer.concat([
      Buffer.from(
        create("before") +
          ack +
          '{"id":"bad","cmd":"session_create","args":{"name":"private-value","name":"ambiguous"}}\n',
      ),
      Buffer.from('{"id":"bad2","cmd":"session_create","args":{"name":"bad","other":"'),
      Buffer.from([255]),
      Buffer.from('"}}\n'),
      Buffer.from(create("written") + list("verify") + create("partial").trimEnd()),
    ]),
  })
  assert.equal(result.status, 0, result.stderr)
  const [hello, ...body] = replies(result.stdout.trimEnd().split("\n"))
  assert.equal(hello.hello, "opencomms-coordinator")
  assert.deepEqual(
    body.map((v) => [v.id, v.ok]),
    [
      [null, false],
      [null, false],
      ["written", true],
      ["verify", true],
      [null, false],
    ],
  )
  assert.deepEqual(Object.keys(new StateStore(root).load().channels), ["written"])
  assert.doesNotMatch(result.stderr + result.stdout, /private-value|ambiguous/)
})
