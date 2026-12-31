/** A loopback HTTP server for provider adapter tests. It speaks the real wire
 * protocol (status codes, headers, server-sent events) so adapter parsing is
 * exercised end to end. It is a test fixture, never a provider integration. */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"

export interface Recorded {
  method: string
  path: string
  headers: IncomingMessage["headers"]
  body: unknown
}

export type Handler = (req: Recorded, res: ServerResponse) => void | Promise<void>

export class FakeProvider {
  readonly requests: Recorded[] = []
  private handlers: Handler[] = []
  private server: Server | null = null
  base = ""

  /** Queue handlers; each request takes the next one. */
  queue(...handlers: Handler[]): this {
    this.handlers.push(...handlers)
    return this
  }

  async start(): Promise<this> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on("data", (chunk: Buffer) => chunks.push(chunk))
      req.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8")
        let body: unknown = text
        try {
          body = text ? JSON.parse(text) : null
        } catch {
          /* keep raw text */
        }
        const recorded = { method: req.method ?? "", path: req.url ?? "", headers: req.headers, body }
        this.requests.push(recorded)
        const handler = this.handlers.shift()
        if (!handler) {
          res.writeHead(500).end("no handler queued")
          return
        }
        void Promise.resolve(handler(recorded, res)).catch(() => res.destroy())
      })
    })
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve))
    const { port } = this.server.address() as AddressInfo
    this.base = `http://127.0.0.1:${port}/v1`
    return this
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections()
    await new Promise<void>((resolve) => this.server?.close(() => resolve()) ?? resolve())
  }
}

/** Respond with server-sent events built from JSON chunks, then [DONE]. */
export function sse(chunks: unknown[], options: { done?: boolean; lineEnd?: string } = {}): Handler {
  return (_req, res) => {
    const end = options.lineEnd ?? "\n"
    res.writeHead(200, { "content-type": "text/event-stream" })
    for (const chunk of chunks) res.write(`data: ${JSON.stringify(chunk)}${end}${end}`)
    if (options.done !== false) res.write(`data: [DONE]${end}${end}`)
    res.end()
  }
}

export function json(status: number, body: unknown, headers: Record<string, string> = {}): Handler {
  return (_req, res) => {
    res.writeHead(status, { "content-type": "application/json", ...headers })
    res.end(JSON.stringify(body))
  }
}

export const textChunk = (content: string) => ({ choices: [{ delta: { content }, finish_reason: null }] })
export const finishChunk = (reason: string) => ({ choices: [{ delta: {}, finish_reason: reason }] })
