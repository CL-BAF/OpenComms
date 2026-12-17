import { writeFrame } from "../core/transport.js"

/**
 * Newline-delimited JSON-RPC over stdio only. Tool handlers enforce pinned
 * identity; unsupported methods return -32601.
 */

export interface McpToolDef {
  name: string
  description: string
  /** A retired operation can reject cached calls but must not be advertised. */
  unavailable?: true
  inputSchema: { type: "object"; properties: Record<string, unknown>; required?: string[] }
  execute(args: Record<string, unknown>): Promise<ToolPayload>
}

export interface ToolPayload {
  text: string
  isError?: boolean
  /** Transport handover, not acknowledgement by a model. */
  afterWrite?(written: boolean): Promise<void>
}

const LEGACY_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]
const STATELESS_VERSION = "2026-07-28"
const VERSIONS = [STATELESS_VERSION, ...LEGACY_VERSIONS]
const MAX_LINE_BYTES = 1_048_576
const MAX_REPLY_BYTES = 16 * MAX_LINE_BYTES
const PRIVATE = { ttlMs: 0, cacheScope: "private" }
type Id = string | number
type Reply = { result: Record<string, unknown>; afterWrite?: ToolPayload["afterWrite"] }

export class McpStdioServer {
  private readonly tools: McpToolDef[]
  private readonly serverInfo: { name: string; version: string }
  private running = false

  constructor(opts: { name: string; version: string; tools: McpToolDef[] }) {
    this.serverInfo = { name: opts.name, version: opts.version }
    this.tools = opts.tools
  }

  listen(): void {
    if (this.running) return
    this.running = true
    void this.serve(process.stdin, process.stdout).catch(() => {
      this.log("Transport failed. Check the inbox for uncertain deliveries before reconnecting.")
      process.exitCode = 1
    })
  }

  log(message: string): void {
    process.stderr.write("[opencomms-mcp] " + message + "\n")
  }

  /** Consume one request at a time. Backpressure covers dispatch, the pipe
   * write and its durable receipt. EOF never cancels a complete frame. */
  async serve(input: AsyncIterable<Uint8Array | string>, output: NodeJS.WritableStream): Promise<void> {
    const frame = Buffer.allocUnsafe(MAX_LINE_BYTES)
    let used = 0,
      dropping = false
    const decoder = new TextDecoder("utf-8", { fatal: true })
    for await (const raw of input) {
      const bytes = typeof raw === "string" ? Buffer.from(raw) : raw
      let start = 0
      while (start < bytes.length) {
        const lf = bytes.indexOf(10, start)
        const end = lf === -1 ? bytes.length : lf
        const size = end - start
        if (!dropping && used + size > MAX_LINE_BYTES) {
          dropping = true
          await this.error(output, null, -32700, "Oversized message (maximum 1048576 bytes per frame)")
        }
        if (!dropping) {
          frame.set(bytes.subarray(start, end), used)
          used += size
        }
        if (lf === -1) break
        if (!dropping && used) {
          let line: string | undefined
          try {
            line = decoder.decode(frame.subarray(0, used)).trim()
          } catch {
            await this.error(output, null, -32700, "Invalid UTF-8")
          }
          if (line) await this.handleLine(output, line)
        }
        used = 0
        dropping = false
        start = end + 1
      }
    }
    if (used && !dropping) await this.error(output, null, -32700, "Incomplete message")
  }

  private error(output: NodeJS.WritableStream, id: Id | null, code: number, message: string, data?: unknown) {
    return writeFrame(output, JSON.stringify({ jsonrpc: "2.0", id, error: { code, message, data } }) + "\n")
  }

  private async handleLine(output: NodeJS.WritableStream, line: string): Promise<void> {
    let req: unknown
    try {
      req = JSON.parse(line)
    } catch {
      return this.error(output, null, -32700, "Parse error")
    }
    if (
      !isRecord(req) ||
      req.jsonrpc !== "2.0" ||
      typeof req.method !== "string" ||
      !req.method ||
      "result" in req ||
      "error" in req
    )
      return this.error(output, null, -32600, "Invalid request")
    // Notifications have no reply channel. They must never invoke a tool.
    if (!Object.hasOwn(req, "id")) return
    const id = req.id
    if (!(typeof id === "string" && id.length <= 1024) && !(typeof id === "number" && Number.isSafeInteger(id)))
      return this.error(output, null, -32600, "Invalid request id")
    if (req.params !== undefined && !isRecord(req.params)) return this.error(output, id, -32602, "Invalid params")
    const params = req.params ?? {}
    const meta = params._meta
    if (meta !== undefined && !isRecord(meta)) return this.error(output, id, -32602, "Invalid metadata")
    const version = meta?.["io.modelcontextprotocol/protocolVersion"]
    if (version !== undefined && version !== STATELESS_VERSION)
      return this.error(output, id, -32022, "Unsupported protocol version", {
        supported: VERSIONS,
        requested: typeof version === "string" ? version.slice(0, 32) : null,
      })
    const modern = version === STATELESS_VERSION
    if (modern && !isRecord(meta?.["io.modelcontextprotocol/clientCapabilities"]))
      return this.error(output, id, -32602, "Missing client capabilities")
    let reply: Reply
    try {
      reply = await this.dispatch(req.method, params, modern)
    } catch (error) {
      if (error instanceof McpMethodError) return this.error(output, id, error.code, error.message)
      return this.error(output, id, -32603, "Internal error. Check local diagnostics.")
    }
    let written = false
    try {
      const data = JSON.stringify({ jsonrpc: "2.0", id, result: reply.result }) + "\n"
      if (Buffer.byteLength(data) > MAX_REPLY_BYTES) {
        await this.error(output, id, -32603, "Result too large. Narrow the query or reduce its limit.")
        return
      }
      await writeFrame(output, data)
      written = true
    } finally {
      // A receipt failure terminates this stream rather than emitting a
      // second response for a request which may have reached the reader.
      await reply.afterWrite?.(written)
    }
  }

  private async dispatch(method: string, params: Record<string, unknown>, modern: boolean): Promise<Reply> {
    const complete = modern ? { resultType: "complete" } : {}
    switch (method) {
      case "server/discover":
        return {
          result: { resultType: "complete", supportedVersions: VERSIONS, capabilities: { tools: {} }, ...PRIVATE },
        }
      case "initialize": {
        if (modern) throw new McpMethodError("Method not found", -32601)
        const requested = params.protocolVersion
        return {
          result: {
            protocolVersion:
              typeof requested === "string" && LEGACY_VERSIONS.includes(requested) ? requested : LEGACY_VERSIONS[0],
            capabilities: { tools: {} },
            serverInfo: this.serverInfo,
          },
        }
      }
      case "ping":
        return { result: complete }
      case "tools/list":
        return {
          result: {
            ...complete,
            ...(modern ? PRIVATE : {}),
            tools: this.tools
              .filter((tool) => !tool.unavailable)
              .map(({ name, description, inputSchema }) => ({
                name,
                description,
                inputSchema: { ...inputSchema, additionalProperties: false },
              })),
          },
        }
      case "tools/call": {
        const tool = this.tools.find((t) => t.name === params.name)
        if (!tool) throw new McpMethodError("Unknown tool", -32602)
        const args = params.arguments === undefined ? {} : params.arguments
        if (!isRecord(args) || !matches(args, tool.inputSchema))
          throw new McpMethodError("Invalid tool arguments. Check the input schema.", -32602)
        const payload = await tool.execute(args)
        return {
          result: { ...complete, content: [{ type: "text", text: payload.text }], isError: payload.isError === true },
          afterWrite: payload.afterWrite,
        }
      }
      default:
        throw new McpMethodError("Method not found", -32601)
    }
  }
}

/** The explicitly supported subset of JSON Schema used in our tool declarations. */
function matches(value: unknown, schema: unknown): boolean {
  if (!isRecord(schema)) return false
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return false
  switch (schema.type) {
    case "string":
      return typeof value === "string"
    case "integer":
      return Number.isSafeInteger(value)
    case "number":
      return Number.isFinite(value)
    case "boolean":
      return typeof value === "boolean"
    case "array":
      return Array.isArray(value) && value.every((v) => matches(v, schema.items))
    case "object": {
      if (!isRecord(value)) return false
      const props = schema.properties
      if (Array.isArray(schema.required) && !schema.required.every((k: string) => Object.hasOwn(value, k))) return false
      return !isRecord(props) || Object.keys(value).every((k) => Object.hasOwn(props, k) && matches(value[k], props[k]))
    }
    default:
      return false
  }
}

export class McpMethodError extends Error {
  constructor(
    message: string,
    readonly code: number,
  ) {
    super(message)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
