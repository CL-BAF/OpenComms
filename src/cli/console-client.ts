/** Loopback-only operator client shared by task and managed agent commands. */
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto"
import { lstatSync, opendirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { join, resolve } from "node:path"
import { sameWorktree } from "../core/project-path.js"
import { checkPrivateDirectory, documentRevision } from "../core/atomic-file.js"
import { consoleProof } from "../gui/access.js"
import { workspaceConfigDir } from "../gui/workspace.js"

export function exitCodeForStatus(status: number): number {
  if ([400, 413, 422].includes(status)) return 2
  if (status === 401 || status === 403) return 4
  if (status === 404) return 5
  if (status === 409) return 3
  if (status >= 500) return 6
  return 1
}

type Payload = { ok: boolean; data?: unknown; message?: string; request_id?: string; outcome?: string; code?: unknown }
function isPayload(value: unknown): value is Payload {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const payload = value as Partial<Payload>
  return typeof payload.ok === "boolean" && (payload.message === undefined || typeof payload.message === "string")
}

// taskBoardPage budgets 1,500,000 bytes for rows. Leave room for the HTTP
// envelope and redaction. This limit never applies to legacy full task reads.
const boardBytes = 1_500_000 + 64 * 1024
// taskDetailPage inlines at most 2,500,000 bytes or a 2,400,000-byte base64 fragment.
const detailBytes = 2_500_000 + 64 * 1024
const oversized = Symbol("oversized task page")
async function readTaskPage(response: Response, limit: number): Promise<unknown> {
  const reader = response.body?.getReader()
  if (!reader) throw new Error("Missing task page.")
  let complete = false
  try {
    if (Number(response.headers.get("content-length")) > limit) return oversized
    const buffer = new Uint8Array(limit)
    let used = 0
    while (true) {
      const part = await reader.read()
      if (part.done) break
      if (part.value.byteLength > limit - used) return oversized
      buffer.set(part.value, used)
      used += part.value.byteLength
    }
    complete = true
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, used)))
  } finally {
    if (!complete) await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
type Request = { method?: string; body?: unknown }
export type TestClient = {
  base?: string
  fetch?: (
    url: string,
    init?: {
      method?: string
      headers?: Record<string, string>
      body?: string
      signal?: AbortSignal
      redirect?: "error"
    },
  ) => Promise<Response>
}

function localKey(port: string, nonce: string, proof: string): string | undefined {
  if (!/^[a-f0-9]{64}$/.test(proof)) return
  const base = workspaceConfigDir(),
    folder = join(base, "sessions")
  checkPrivateDirectory(base)
  checkPrivateDirectory(folder)
  const dir = opendirSync(folder)
  try {
    let file
    let count = 0
    while ((file = dir.readSync())) {
      if (!file.isFile() || !file.name.startsWith("console-" + port + "-") || !/^console-\d+-\d+\.key$/.test(file.name))
        continue
      if (++count > 64) return
      const path = join(folder, file.name)
      try {
        const info = lstatSync(path)
        if (
          info.nlink !== 1 ||
          !info.isFile() ||
          (process.platform !== "win32" && ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()))
        )
          continue
        const revision = documentRevision(path, 64)
        const key = readFileSync(path, "utf8").trim()
        if (!/^[A-Za-z0-9_-]{43}$/.test(key) || documentRevision(path, 64) !== revision) continue
        if (timingSafeEqual(Buffer.from(proof), Buffer.from(consoleProof(key, nonce)))) return key
      } catch {
        /* A console can stop while its files are being inspected. */
      }
    }
  } finally {
    dir.closeSync()
  }
  return
}

export async function consoleRequest(
  path: string,
  init: Request | undefined,
  project: string | undefined,
  test?: TestClient | null,
  detailRead?: { epoch?: string },
): Promise<{ status: number; payload: Payload }> {
  const failure = (message: string, status = 0) => ({ status, payload: { ok: false, message } })
  const port = process.env.OPENCOMMS_ORCH_API_PORT ?? "4919"
  if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535)
    return failure("OPENCOMMS_ORCH_API_PORT must be a local TCP port number.", 400)
  const base = test?.base ?? "http://127.0.0.1:" + port
  const fetchFn = test?.fetch ?? globalThis.fetch
  const headers: Record<string, string> = { "content-type": "application/json" }
  const unavailable =
    "Cannot verify the local console. Start opencomms gui --server in the intended project and check OPENCOMMS_ORCH_API_PORT."
  try {
    if (!test?.fetch) {
      // Bind the CLI invocation before any network awaits. The active console
      // can legitimately have switched to a different checkout or worktree.
      let requested: string
      try {
        const selected = project ?? process.cwd()
        if (!selected.trim()) return failure("Select an existing project directory with --project.", 400)
        requested = realpathSync.native(resolve(selected))
        if (!statSync(requested).isDirectory())
          return failure("Select an existing project directory with --project.", 400)
      } catch {
        return failure("Cannot open the project directory. Pass an existing, accessible directory with --project.", 400)
      }
      const challenge = randomBytes(32).toString("hex")
      const proof = await fetch(base + "/", {
        headers: { "X-OpenComms-Challenge": challenge },
        signal: AbortSignal.timeout(3500),
        redirect: "error",
      })
      if (proof.status !== 204) {
        await proof.body?.cancel()
        return failure(unavailable)
      }
      const key = localKey(port, challenge, proof.headers.get("X-OpenComms-Proof") ?? "")
      if (!key) return failure(unavailable, 403)
      headers.Authorization = "Bearer " + key
      const workspace = await fetch(base + "/api/workspace", {
        headers,
        signal: AbortSignal.timeout(5000),
        redirect: "error",
      })
      if (!workspace.ok) return failure(unavailable, workspace.status)
      const target: unknown = await workspace.json()
      if (workspace.status !== 200 || !isPayload(target) || !target.ok) return failure(unavailable)
      const data = target.data as { current_project?: string; project_epoch?: string } | undefined
      if (
        typeof data?.current_project !== "string" ||
        !data.current_project ||
        typeof data.project_epoch !== "string" ||
        !data.project_epoch
      )
        return failure("Select a project in the running console first.", 409)
      if (!sameWorktree(requested, data.current_project))
        return failure(
          "The running console is on a different project. Select the intended project in the console, then run from its root or pass --project.",
          409,
        )
      if (detailRead) {
        // Even a round trip to another project and back invalidates this read.
        detailRead.epoch ??= data.project_epoch
        if (detailRead.epoch !== data.project_epoch)
          return failure("The workspace changed during the task read. Verify the selected project and start over.", 409)
      }
      headers["X-OpenComms-Project"] = data.project_epoch
    }
  } catch {
    return failure(unavailable)
  }
  const mutation = !!init?.method && init.method !== "GET"
  const ids = init?.body as { operation_id?: unknown; request_id?: unknown } | undefined
  const supplied = ids?.operation_id ?? ids?.request_id
  const operationId =
    typeof supplied === "string" &&
    /^[a-zA-Z0-9_-]{1,128}$/.test(supplied) &&
    (!headers.Authorization || !supplied.includes(headers.Authorization.slice("Bearer ".length)))
      ? supplied
      : randomUUID()
  if (mutation) headers["X-OpenComms-Operation-Id"] = operationId
  const ambiguous = (message: string, status = 0) => {
    if (!mutation) return failure(message, status)
    return {
      status,
      payload: {
        ok: false,
        request_id: operationId,
        outcome: "uncertain",
        message:
          message + " The result is uncertain. Inspect the original operation before retrying. Request " + operationId,
      },
    }
  }
  try {
    const response = await fetchFn(base + path, {
      method: init?.method ?? "GET",
      headers,
      redirect: "error",
      body: init?.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(30000),
    })
    const malformed = "Invalid console response (HTTP " + response.status + ")."
    let payload: unknown
    try {
      const board =
        !mutation &&
        path.startsWith("/api/orchestrator/tasks?") &&
        new URLSearchParams(path.slice(path.indexOf("?") + 1)).get("view") === "board"
      const limit = board ? boardBytes : detailRead && !mutation ? detailBytes : 0
      payload = limit ? await readTaskPage(response, limit) : await response.json()
      if (payload === oversized)
        return failure(
          board
            ? "Task board response exceeds the page limit. Check the console version and request the first board page again."
            : "Task detail exceeds the page limit. Check the console version and inspect the task board.",
          413,
        )
    } catch {
      return ambiguous(malformed, response.status)
    }
    if (!isPayload(payload) || (response.status !== 200 && payload.ok) || (mutation && response.status >= 500))
      return ambiguous(malformed, response.status)
    // Older consoles can omit a receipt. A supplied receipt must refer to
    // this exact write before any command renders or annotates the response.
    if (mutation) {
      const receipt = response.headers?.get("X-OpenComms-Request-Id")
      if (
        (receipt != null && receipt !== operationId) ||
        (payload.request_id !== undefined && payload.request_id !== operationId)
      )
        return ambiguous("The console receipt does not match this request.", response.status)
    }
    return { status: response.status, payload }
  } catch (error) {
    const detail = test?.fetch ? " (" + (error as Error).message + ")" : ""
    return ambiguous(
      "Cannot reach the OpenComms console at " +
        base +
        detail +
        "." +
        (mutation ? "" : " Is opencomms gui --server running?"),
    )
  }
}
