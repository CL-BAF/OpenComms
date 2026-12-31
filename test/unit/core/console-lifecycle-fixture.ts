/**
 * Owned fixtures for the console stop tests (OC21-A22-S): a disposable configuration folder and project, an in-process console
 * with the lifecycle contract registered, and a raw HTTP client that can hold a request body back. Nothing here touches a real
 * configuration, a live console, a provider or a host.
 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs"
import { request } from "node:http"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import type { TestContext } from "node:test"
import { exposeConsoleKey } from "../../../src/gui/access.js"
import { startGuiServer, type ConsoleLifecycle, type GuiServerHandle } from "../../../src/gui/server.js"

export interface Stopped {
  clean: boolean
  drained: boolean
  record: string
}

export function sandbox(t: TestContext) {
  const temp = realpathSync.native(tmpdir())
  const root = mkdtempSync(join(temp, "oc-lifecycle-"))
  const config = join(root, "private preferences")
  const first = join(root, "first project")
  const second = join(root, "second project")
  for (const path of [first, second, config]) mkdirSync(path, { mode: 0o700 })
  const names = ["OPENCOMMS_CONFIG_DIR", "OPENCOMMS_ORCH_API_PORT", "OPENCOMMS_ORCH_SERVE_PASSWORD"] as const
  const original = names.map((key) => [key, process.env[key]] as const)
  process.env.OPENCOMMS_CONFIG_DIR = config
  delete process.env.OPENCOMMS_ORCH_SERVE_PASSWORD
  const cleanups: Array<() => Promise<void> | void> = []
  t.after(async () => {
    try {
      for (const cleanup of cleanups.reverse()) await cleanup()
    } finally {
      for (const [key, value] of original) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      const dir = realpathSync.native(root)
      assert.equal(dirname(dir), temp)
      assert.ok(basename(dir).startsWith("oc-lifecycle-"))
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  return { root, config, first, second, cleanup: (fn: () => Promise<void> | void) => cleanups.push(fn) }
}

export interface Held {
  /** Sends the request line and headers now and the body only on release(). `status` settles once the reply arrives. */
  release: () => void
  reply: Promise<{ status: number; body: string }>
}

export async function openConsole(
  _t: TestContext,
  box: ReturnType<typeof sandbox>,
  lifecycle: Partial<ConsoleLifecycle> | null = {},
  projectDir: string = box.first,
) {
  const stopped: Stopped[] = []
  const handle: GuiServerHandle = await startGuiServer({
    hostname: "127.0.0.1",
    port: 0,
    projectDir,
    ...(lifecycle === null
      ? {}
      : {
          lifecycle: {
            onStopped: (result) => stopped.push(result),
            settleMs: 300,
            stepMs: 400,
            replyMs: 500,
            ...lifecycle,
          },
        }),
  })
  process.env.OPENCOMMS_ORCH_API_PORT = String(handle.port)
  const key = exposeConsoleKey(handle.port, handle.token)
  handle.attachRecord(key.retire)
  box.cleanup(async () => {
    key.close()
    await handle.close().catch(() => undefined)
  })
  const base = "http://127.0.0.1:" + handle.port
  const headers = (extra: Record<string, string> = {}) => ({
    Authorization: "Bearer " + handle.token,
    "Content-Type": "application/json",
    ...extra,
  })
  const get = async (path: string, extra: Record<string, string> = {}) => {
    const response = await fetch(base + path, {
      headers: headers(extra),
      signal: AbortSignal.timeout(5000),
      redirect: "error",
    })
    return { status: response.status, body: (await response.json()) as any }
  }
  const post = async (path: string, body: unknown, extra: Record<string, string> = {}) => {
    const response = await fetch(base + path, {
      method: "POST",
      headers: headers(extra),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
      redirect: "error",
    })
    return { status: response.status, headers: response.headers, body: (await response.json()) as any }
  }
  /** A request whose body is held back, so it is in flight (admitted) while later requests arrive. */
  const hold = (path: string, body: unknown, extra: Record<string, string> = {}): Held => {
    const text = JSON.stringify(body)
    let release!: () => void
    const reply = new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request(
        base + path,
        { method: "POST", headers: { ...headers(extra), "Content-Length": Buffer.byteLength(text) } },
        (res) => {
          const chunks: Buffer[] = []
          res.on("data", (chunk: Buffer) => chunks.push(chunk))
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }))
        },
      )
      req.on("error", reject)
      req.flushHeaders()
      release = () => req.end(text)
    })
    return { release, reply }
  }
  const identity = async () => {
    const workspace = (await get("/api/workspace")).body.data
    const caps = (await get("/api/capabilities")).body.data
    return {
      epoch: workspace.project_epoch as string,
      instance: caps.instance_id as string,
      project: workspace.current_project as string,
    }
  }
  let sequence = 0
  const stop = async (overrides: Record<string, unknown> = {}, operation = "op-" + ++sequence + "-" + Date.now()) => {
    const id = await identity()
    return post(
      "/api/console/stop",
      {
        confirm: "stop-console",
        expected_instance: id.instance,
        expected_epoch: id.epoch,
        expected_project: id.project,
        operation_id: operation,
        ...overrides,
      },
      { "X-OpenComms-Operation-Id": operation, "X-OpenComms-Project": id.epoch },
    )
  }
  return { handle, key, stopped, base, get, post, hold, identity, stop, headers }
}

/** A digest of every file under a folder: stopping must write nothing into the project. */
export function treeDigest(dir: string): string {
  const hash = createHash("sha256")
  const walk = (path: string) => {
    for (const name of readdirSync(path).sort()) {
      const full = join(path, name)
      if (statSync(full).isDirectory()) {
        hash.update("d:" + name)
        walk(full)
      } else hash.update("f:" + name + ":" + readFileSync(full).toString("base64"))
    }
  }
  if (existsSync(dir)) walk(dir)
  return hash.digest("hex")
}

export async function until(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for " + what)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export async function untilAsync(check: () => Promise<boolean>, what: string, ms = 8000): Promise<void> {
  const deadline = Date.now() + ms
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for " + what)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}
