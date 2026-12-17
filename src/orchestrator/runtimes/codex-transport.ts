/** Codex App Server v2 uses JSONL over stdio, without the jsonrpc header. */
import { managedEnvironment } from "./executable.js"
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { accessSync, closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs"
import { extname, isAbsolute } from "node:path"
import { RuntimeUnavailable } from "../runtime.js"

export const CODEX_APP_SERVER_BIN = "OPENCOMMS_CODEX_APP_SERVER_BIN"
export type Row = Record<string, unknown>
export type RpcId = string | number
export type CodexProcess = Pick<ChildProcessWithoutNullStreams, "stdin" | "stdout" | "stderr" | "kill" | "once" | "pid">
export type CodexSpawn = (
  file: string,
  args: readonly string[],
  options: {
    cwd: string
    env: NodeJS.ProcessEnv
    shell: false
    windowsHide: true
  },
) => CodexProcess

export const row = (value: unknown): value is Row =>
  typeof value === "object" && value !== null && !Array.isArray(value)
export const identifier = (value: unknown): value is string =>
  typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(value)
export const rpcId = (value: unknown): value is RpcId =>
  identifier(value) || (typeof value === "number" && Number.isSafeInteger(value))

/** Never invoke a host during detection, including --version or schema generation. */
export function nativeExecutable(env: NodeJS.ProcessEnv): string | null {
  const file = env[CODEX_APP_SERVER_BIN]
  if (!file || !isAbsolute(file) || (process.platform === "win32" && !/^[A-Za-z]:[\\/]/.test(file))) return null
  let fd: number | undefined
  try {
    const path = realpathSync.native(file)
    if (process.platform === "win32" && (extname(path).toLowerCase() !== ".exe" || !/^[A-Za-z]:[\\/]/.test(path)))
      return null
    // Detection must never block opening a pipe or device as a binary.
    if (!statSync(path).isFile()) return null
    accessSync(path, constants.X_OK)
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
    if (!fstatSync(fd).isFile()) return null
    const header = Buffer.alloc(4)
    if (readSync(fd, header, 0, 4, 0) !== 4) return null
    if (process.platform === "win32") return header.toString("ascii", 0, 2) === "MZ" ? path : null
    return ["7f454c46", "feedface", "cefaedfe", "feedfacf", "cffaedfe", "cafebabe", "cafebabf"].includes(
      header.toString("hex"),
    )
      ? path
      : null
  } catch {
    return null
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export class CodexRpcError extends RuntimeUnavailable {
  constructor(readonly rpcCode: number | null) {
    super(
      rpcCode === -32601
        ? "This Codex version does not expose the requested operation."
        : rpcCode === -32001
          ? "Codex App Server is busy. Retry later."
          : "Codex App Server rejected a request. Inspect the managed host configuration.",
      rpcCode === -32601 ? "unsupported" : "temporarily_unavailable",
    )
  }
  get beforeExecution() {
    return [-32600, -32601, -32602, -32001].includes(this.rpcCode ?? 0)
  }
}

const MAX_FRAME_BYTES = 1_048_576
const MAX_PENDING = 16
type Pending = {
  resolve: (result: Row) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}
type Handlers = {
  receive: (method: string, params: Row, id?: RpcId) => void
  disconnected: (reason: string) => void
  closed: () => void
}

export class CodexRpc {
  private readonly child: CodexProcess
  private readonly decoder = new TextDecoder("utf-8", { fatal: true })
  private readonly pending = new Map<number, Pending>()
  private readonly closed: Promise<void>
  private closing?: Promise<void>
  private fragments: string[] = []
  private bytes = 0
  private next = 0
  private live = true
  private exited = false

  constructor(
    file: string,
    cwd: string,
    env: NodeJS.ProcessEnv,
    private readonly handlers: Handlers,
    private readonly timeout: number,
    launch: CodexSpawn = spawn,
  ) {
    const safe = managedEnvironment(env)
    this.child = launch(file, ["app-server", "--listen", "stdio://"], {
      cwd,
      env: safe,
      shell: false,
      windowsHide: true,
    })
    this.closed = new Promise((resolve) => {
      this.child.once("close", () => {
        this.exited = true
        this.disconnect("Codex App Server exited. Inspect the managed thread before resuming.")
        try {
          this.handlers.closed()
        } finally {
          resolve()
        }
      })
    })
    const lost = () => this.disconnect("Codex App Server disconnected. Inspect the managed thread before resuming.")
    this.child.once("error", lost)
    this.child.once("exit", lost)
    this.child.stdin.on("error", lost)
    this.child.stderr.on("error", lost)
    this.child.stderr.resume() // Never persist output, credentials, tool arguments, or prompts.
    this.child.stdout.on("error", lost)
    this.child.stdout.on("end", lost)
    this.child.stdout.on("data", (buffer: Buffer) => {
      if (!this.live) return
      try {
        this.consume(this.decoder.decode(buffer, { stream: true }))
      } catch {
        this.disconnect("Invalid or oversized Codex protocol frame. Inspect the managed host.")
      }
    })
  }

  get alive() {
    return this.live
  }
  get pid() {
    return this.child.pid
  }

  private consume(chunk: string): void {
    let offset = 0
    while (offset < chunk.length) {
      const end = chunk.indexOf("\n", offset)
      const part = end < 0 ? chunk.slice(offset) : chunk.slice(offset, end)
      this.bytes += Buffer.byteLength(part)
      if (this.bytes > MAX_FRAME_BYTES) throw new Error()
      if (end < 0) {
        this.fragments.push(part)
        // Bound per-fragment overhead, even with a byte-at-a-time host.
        if (this.fragments.length >= 4096) this.fragments = [this.fragments.join("")]
        return
      }
      const line = this.fragments.length ? this.fragments.join("") + part : part
      this.fragments = []
      this.bytes = 0
      offset = end + 1
      if (!line.trim()) continue
      const message: unknown = JSON.parse(line)
      if (!row(message)) throw new Error()
      if (typeof message.method === "string") {
        if (message.id !== undefined && !rpcId(message.id)) throw new Error()
        if (!row(message.params)) {
          if (message.id !== undefined) this.decline(message.id)
          continue
        }
        this.handlers.receive(message.method, message.params, message.id)
      } else {
        if (typeof message.id !== "number" || !Number.isSafeInteger(message.id)) throw new Error()
        const entry = this.pending.get(message.id)
        if (!entry) continue
        if (
          (message.error !== undefined) === (message.result !== undefined) ||
          (message.result !== undefined && !row(message.result))
        )
          throw new Error()
        this.pending.delete(message.id)
        clearTimeout(entry.timer)
        if (message.error !== undefined) {
          const code = row(message.error) && typeof message.error.code === "number" ? message.error.code : null
          entry.reject(new CodexRpcError(code))
        } else entry.resolve(message.result as Row)
      }
      if (!this.live) return
    }
  }

  private write(value: Row): void {
    const wire = JSON.stringify(value) + "\n"
    if (!this.live || !this.child.stdin.writable) throw new RuntimeUnavailable("Codex App Server is disconnected.")
    if (Buffer.byteLength(wire) + this.child.stdin.writableLength > MAX_FRAME_BYTES)
      throw new RuntimeUnavailable("Codex request exceeds the bounded stdio queue.")
    this.child.stdin.write(wire)
  }

  request(method: string, params: Row): Promise<Row> {
    if (this.pending.size >= MAX_PENDING)
      return Promise.reject(new RuntimeUnavailable("Too many pending Codex requests. Retry later."))
    return new Promise((resolve, reject) => {
      const id = ++this.next
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new RuntimeUnavailable("Codex request timed out. Inspect the managed session before retrying."))
      }, this.timeout)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.write({ id, method, params })
      } catch (error) {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(error)
      }
    })
  }

  initialized(): void {
    this.write({ method: "initialized", params: {} })
  }
  answer(id: RpcId, result: Row): void {
    this.write({ id, result })
  }
  decline(id: RpcId): void {
    this.write({ id, error: { code: -32601, message: "This OpenComms client capability is unavailable." } })
  }

  private disconnect(reason: string): void {
    if (!this.live) return
    this.live = false
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(new RuntimeUnavailable(reason))
    }
    this.pending.clear()
    this.handlers.disconnected(reason)
    if (!this.exited && !this.closing) void this.close().catch(() => {})
  }

  close(): Promise<void> {
    // Start on the next microtask so disconnect cannot recursively enter close.
    return (this.closing ??= Promise.resolve().then(async () => {
      this.disconnect("Codex App Server closed.")
      if (this.exited) return
      this.child.stdin.end()
      const wait = async (ms: number) => {
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([
            this.closed,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, ms)
            }),
          ])
        } finally {
          if (timer) clearTimeout(timer)
        }
      }
      await wait(500)
      if (!this.exited) {
        this.child.kill()
        await wait(1000)
      }
      if (!this.exited) {
        this.child.kill("SIGKILL")
        await wait(1000)
      }
      if (!this.exited)
        throw new RuntimeUnavailable("Codex App Server exit was not confirmed. Inspect the owned process.")
    }))
  }
}
