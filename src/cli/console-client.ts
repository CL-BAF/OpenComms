/** Loopback-only operator client shared by task and managed agent commands. */
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto"
import { lstatSync, opendirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { join, resolve } from "node:path"
import { sameWorktree } from "../core/project-path.js"
import { checkPrivateDirectory, documentRevision } from "../core/atomic-file.js"
import { consoleProof } from "../gui/access.js"
import { userCommandAt } from "../gui/contracts.js"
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

function localKey(port: string, nonce: string, proof: string): { key: string; path: string } | undefined {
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
        if (timingSafeEqual(Buffer.from(proof), Buffer.from(consoleProof(key, nonce)))) return { key, path }
      } catch {
        /* A console can stop while its files are being inspected. */
      }
    }
  } finally {
    dir.closeSync()
  }
  return
}

/**
 * Whether a transport failure is a REFUSED CONNECTION, from the error's own structured code (never its text, and never
 * anything a response said): nothing was listening, so nothing was sent and nothing can have been received. It is the
 * only evidence that counts as proof that no console was there.
 */
function connectionRefused(error: unknown): boolean {
  const seen = new Set<unknown>()
  const refused = (value: unknown, depth: number): boolean => {
    if (!value || typeof value !== "object" || seen.has(value) || depth > 4) return false
    seen.add(value)
    const item = value as { code?: unknown; cause?: unknown; errors?: unknown }
    if (item.code === "ECONNREFUSED") return true
    if (Array.isArray(item.errors) && item.errors.length && item.errors.every((e) => refused(e, depth + 1))) return true
    return refused(item.cause, depth + 1)
  }
  return refused(error, 0)
}

export async function consoleRequest(
  path: string,
  init: Request | undefined,
  project: string | undefined,
  test?: TestClient | null,
  detailRead?: { epoch?: string },
  /** This invocation's console port. When given it is used as it is: nothing is read from, or written to, the environment. */
  portOverride?: string,
): Promise<{
  status: number
  payload: Payload
  /** A mutation reached the request stage. Local target and connection checks leave this unset. */
  dispatched?: true
  /** True only on proven absence: the very first connection was refused. */ absent?: true
}> {
  const failure = (message: string, status = 0) => ({ status, payload: { ok: false, message } })
  const absent = (message: string) => ({ status: 0, payload: { ok: false, message }, absent: true as const })
  const port = portOverride ?? process.env.OPENCOMMS_ORCH_API_PORT ?? "4919"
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
      let proof: Response
      try {
        proof = await fetch(base + "/", {
          headers: { "X-OpenComms-Challenge": challenge },
          signal: AbortSignal.timeout(3500),
          redirect: "error",
        })
      } catch (error) {
        // Only a refused first connection proves there is no console. A reset, a timeout or anything else does not.
        return connectionRefused(error) ? absent(unavailable) : failure(unavailable)
      }
      if (proof.status !== 204) {
        await proof.body?.cancel()
        return failure(unavailable)
      }
      const record = localKey(port, challenge, proof.headers.get("X-OpenComms-Proof") ?? "")
      if (!record) return failure(unavailable, 403)
      headers.Authorization = "Bearer " + record.key
      const workspace = await fetch(base + "/api/workspace", {
        headers,
        signal: AbortSignal.timeout(5000),
        redirect: "error",
      })
      if (!workspace.ok) return failure(unavailable, workspace.status)
      const target: unknown = await workspace.json()
      if (workspace.status !== 200 || !isPayload(target) || !target.ok) return failure(unavailable)
      const data = target.data as { current_project?: string | null; project_epoch?: string } | undefined
      // A user's own settings need no project. The selection is still named below, so one made after this read refuses the request.
      const projectless = data?.current_project === null && init?.method === "POST" && !!userCommandAt("POST", path)
      if (
        (!projectless && (typeof data?.current_project !== "string" || !data.current_project)) ||
        typeof data?.project_epoch !== "string" ||
        !data.project_epoch
      )
        return failure("Select a project in the running console first.", 409)
      if (data.current_project && !sameWorktree(requested, data.current_project))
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
      dispatched: true as const,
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
      // Runtime reads can pin the project selection too. They carry the same
      // snapshot as a normal runtime GET, not a page of task details.
      const limit = board ? boardBytes : detailRead && !mutation && path !== "/api/runtime" ? detailBytes : 0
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
    return { status: response.status, payload, ...(mutation ? { dispatched: true as const } : {}) }
  } catch (error) {
    // With an injected client there is no challenge: its single request is the first and only connection.
    if (test?.fetch && connectionRefused(error)) return absent("Cannot reach the OpenComms console.")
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

// ---------------------------------------------------------------------------------------------------------------------
// Console stop (OC21-A22-S): one authenticated command to the console that answered, bound to its root, its lifetime and its
// project generation. No process is ever chosen from a file name and no signal is sent.
// ---------------------------------------------------------------------------------------------------------------------

export type StopState =
  | "stopped" // the console replied with a complete matching receipt and its listener is gone
  | "unsupported" // this console cannot be stopped with this command (embedded, desktop or an older console)
  | "refused" // refused before any effect: nothing changed
  | "unsettled" // work did not settle within its bound: the console is fenced and still running
  | "drain_failed" // a shutdown step failed or is still running: the console is fenced and still running
  | "not_running" // proven absence: the very first connection was refused
  | "unknown" // the outcome could not be established; nothing was repeated

export interface StopResult {
  ok: boolean
  code: number
  state: StopState
  /** Whether the exact original discovery record is gone. */
  record: "retired" | "remains" | "unconfirmed" | "not_checked"
  /** Whether the original listener is proven gone (a refused connection), still answering, replaced or not established. */
  listener: "gone" | "answering" | "replaced" | "unknown" | "not_checked"
  message: string
  operation_id?: string
  instance_id?: string
  project?: string
  steps?: Array<{ name: string; state: string; retry?: string }>
  retry?: string
}

export interface StopOptions {
  /** Test seams: bounds in milliseconds. */
  postMs?: number
  absenceMs?: number
  /** This invocation's console port (an explicit --port). Used as given, never taken from or put into the environment. */
  port?: string
}

const STEP_NAMES = ["delivery", "managed_runtimes", "native_runtime", "serve_child"] as const
const STEP_STATES = ["idle", "ok", "failed", "timeout"] as const
const PENDING_NAMES = ["mutations", "scheduling", "delivery", "serve_startup", "polling", "retirements"] as const
const STOP_REPLY_BYTES = 64 * 1024
/** The only pre-effect refusals the console documents, each with the HTTP status it uses. The text is ours, never the remote's. */
const REFUSALS: Record<string, { status: number; text: string }> = {
  invalid_input: { status: 400, text: "The console refused the command as malformed." },
  instance_changed: { status: 409, text: "A different console instance is answering." },
  project_changed: { status: 409, text: "The selected project changed." },
  conflict: { status: 409, text: "The operation id was already used for a different request." },
  stopping: { status: 503, text: "The console is already stopping." },
  busy: { status: 503, text: "The console has too many undecided stop requests." },
  closing: { status: 503, text: "The console is closing." },
  unsupported: { status: 501, text: "This console cannot be stopped with this command." },
}
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** Reads at most `limit` bytes and parses them strictly as UTF-8 JSON; undefined for anything oversize, truncated or malformed. */
async function readBoundedJson(response: Response, limit: number): Promise<unknown> {
  const reader = response.body?.getReader()
  if (!reader) return undefined
  let complete = false
  try {
    if (Number(response.headers.get("content-length")) > limit) return undefined
    const buffer = new Uint8Array(limit)
    let used = 0
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      if (part.value.byteLength > limit - used) return undefined
      buffer.set(part.value, used)
      used += part.value.byteLength
    }
    complete = true
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, used)))
  } catch {
    return undefined
  } finally {
    if (!complete) await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

interface StopReceipt {
  outcome: "drained" | "unsettled" | "drain_failed"
  retry: "safe" | "not_needed" | "not_possible"
  pending: Record<(typeof PENDING_NAMES)[number], number | boolean>
  steps: Array<{ name: string; state: string; retry?: string }>
}

/**
 * Every field, exactly: no unknown key, no wrong type, each known step once, and the receipt consistent with itself (outcome,
 * step states, retry, teardown, pending work) and with the request it answers. Anything else is not a receipt.
 */
function parseStopReceipt(
  value: unknown,
  expected: { operation: string; instance: string; epoch: string; root: string },
): StopReceipt | undefined {
  if (!isRecord(value)) return
  const keys = [
    "outcome",
    "pending",
    "steps",
    "operation_id",
    "instance_id",
    "project_epoch",
    "project",
    "retry",
    "teardown",
    "replayed",
  ]
  if (!Object.keys(value).every((key) => keys.includes(key)) || !keys.every((key) => key in value)) return
  if (
    value.operation_id !== expected.operation ||
    value.instance_id !== expected.instance ||
    value.project_epoch !== expected.epoch
  )
    return
  if (typeof value.project !== "string" || !sameWorktree(expected.root, value.project)) return
  if (typeof value.replayed !== "boolean") return
  const outcome = value.outcome
  if (outcome !== "drained" && outcome !== "unsettled" && outcome !== "drain_failed") return
  if (!isRecord(value.pending)) return
  const pending = {} as StopReceipt["pending"]
  if (Object.keys(value.pending).length !== PENDING_NAMES.length) return
  for (const name of PENDING_NAMES) {
    const item = value.pending[name]
    const isCount = name === "mutations" || name === "retirements"
    if (
      isCount
        ? !(typeof item === "number" && Number.isInteger(item) && item >= 0 && item <= 1_000_000)
        : typeof item !== "boolean"
    )
      return
    pending[name] = item as number | boolean
  }
  if (!Array.isArray(value.steps) || value.steps.length !== STEP_NAMES.length) return
  const seen = new Set<string>()
  const steps: StopReceipt["steps"] = []
  for (const step of value.steps) {
    if (!isRecord(step) || !Object.keys(step).every((key) => ["name", "state", "retry"].includes(key))) return
    if (typeof step.name !== "string" || !(STEP_NAMES as readonly string[]).includes(step.name) || seen.has(step.name))
      return
    if (typeof step.state !== "string" || !(STEP_STATES as readonly string[]).includes(step.state)) return
    if (
      step.retry !== undefined &&
      (step.state !== "failed" || (step.retry !== "possible" && step.retry !== "not_possible"))
    )
      return
    if (step.state === "failed" && step.retry === undefined) return
    seen.add(step.name)
    steps.push({ name: step.name, state: step.state, ...(step.retry ? { retry: step.retry } : {}) })
  }
  const retry = value.retry
  if (retry !== "safe" && retry !== "not_needed" && retry !== "not_possible") return
  if (value.teardown !== (outcome === "drained" ? "after_reply" : "none")) return
  const anyPending = Object.values(pending).some((item) => item !== 0 && item !== false)
  const allOk = steps.every((step) => step.state === "ok")
  const terminal = steps.some((step) => step.retry === "not_possible")
  if (outcome === "drained" && !(allOk && !anyPending && retry === "not_needed")) return
  if (outcome === "unsettled" && !(anyPending && retry === (terminal ? "not_possible" : "safe"))) return
  if (outcome === "drain_failed" && !(!allOk && retry === (terminal ? "not_possible" : "safe"))) return
  return { outcome, retry, pending, steps }
}

export async function stopConsole(project: string | undefined, options: StopOptions = {}): Promise<StopResult> {
  const result = (r: Partial<StopResult> & Pick<StopResult, "state" | "message">): StopResult => ({
    ok: r.state === "stopped" && r.record === "retired",
    code: 1,
    record: "not_checked",
    listener: "not_checked",
    ...r,
  })
  const port = options.port ?? process.env.OPENCOMMS_ORCH_API_PORT ?? "4919"
  if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535)
    return result({
      state: "refused",
      code: 2,
      message: "OPENCOMMS_ORCH_API_PORT must be a local TCP port number. Nothing was changed.",
    })
  const base = "http://127.0.0.1:" + port
  const unavailable =
    "Cannot verify the local console. Start opencomms gui --server in the intended project and check OPENCOMMS_ORCH_API_PORT. Nothing was changed."
  let requested: string
  try {
    // A supplied target that is blank is refused: it never falls back to the working folder.
    if (project !== undefined && !project.trim()) throw new Error()
    requested = realpathSync.native(resolve(project ?? process.cwd()))
    if (!statSync(requested).isDirectory()) throw new Error()
  } catch {
    return result({
      state: "refused",
      code: 2,
      message:
        "Cannot open the project directory. Pass an existing, accessible directory with --project. Nothing was changed.",
    })
  }
  const challenge = async (timeout: number): Promise<{ status: number; proof: string } | "refused" | "failed"> => {
    try {
      const nonce = randomBytes(32).toString("hex")
      const response = await fetch(base + "/", {
        headers: { "X-OpenComms-Challenge": nonce },
        signal: AbortSignal.timeout(timeout),
        redirect: "error",
      })
      const proof = response.headers.get("X-OpenComms-Proof") ?? ""
      await response.body?.cancel().catch(() => undefined)
      return response.status === 204 ? { status: 204, proof: nonce + ":" + proof } : "failed"
    } catch (error) {
      return connectionRefused(error) ? "refused" : "failed"
    }
  }
  // 1. Prove the answering console is ours (its key record, matched by proof), then bind to its root, lifetime and generation.
  let record: { key: string; path: string } | undefined
  let instance = ""
  let epoch = ""
  let root = ""
  try {
    const first = await challenge(3500)
    if (first === "refused")
      return result({ state: "not_running", code: 1, message: "No console is running on port " + port + "." })
    if (first === "failed") return result({ state: "refused", code: 1, message: unavailable })
    const [nonce, proof] = first.proof.split(":") as [string, string]
    record = localKey(port, nonce, proof)
    if (!record) return result({ state: "refused", code: 4, message: unavailable })
    const headers = { Authorization: "Bearer " + record.key, "content-type": "application/json" }
    const workspace = await fetch(base + "/api/workspace", {
      headers,
      signal: AbortSignal.timeout(5000),
      redirect: "error",
    })
    const target = workspace.ok ? ((await readBoundedJson(workspace, STOP_REPLY_BYTES)) as Payload | undefined) : null
    const data = target?.data as { current_project?: string; project_epoch?: string } | undefined
    if (
      !target?.ok ||
      typeof data?.current_project !== "string" ||
      typeof data.project_epoch !== "string" ||
      !data.project_epoch
    )
      return result({
        state: "refused",
        code: 3,
        message: "Select a project in the running console first. Nothing was changed.",
      })
    if (!sameWorktree(requested, data.current_project))
      return result({
        state: "refused",
        code: 3,
        message:
          "The running console is on a different project. Run from its root or pass --project. Nothing was changed.",
      })
    root = data.current_project
    epoch = data.project_epoch
    const caps = await fetch(base + "/api/capabilities", {
      headers,
      signal: AbortSignal.timeout(5000),
      redirect: "error",
    })
    const capsBody = caps.ok ? ((await readBoundedJson(caps, 256 * 1024)) as Payload | undefined) : null
    const cdata = capsBody?.data as
      { instance_id?: string; project_epoch?: string; lifecycle?: { stop?: string } } | undefined
    if (!capsBody?.ok || typeof cdata?.instance_id !== "string" || cdata.project_epoch !== epoch)
      return result({
        state: "refused",
        code: 3,
        message: "The console changed while it was checked. Nothing was changed.",
      })
    if (cdata.lifecycle?.stop !== "supported")
      return result({
        state: "unsupported",
        code: 5,
        instance_id: cdata.instance_id,
        message:
          "This console cannot be stopped with this command (an embedded, desktop or older console). Stop it from its own terminal. Nothing was changed.",
      })
    instance = cdata.instance_id
    // 2. One authenticated command. It is sent once: nothing below ever repeats it.
    const operation = randomUUID()
    const sent = {
      confirm: "stop-console",
      expected_instance: instance,
      expected_epoch: epoch,
      expected_project: root,
      operation_id: operation,
    }
    let response: Response
    try {
      response = await fetch(base + "/api/console/stop", {
        method: "POST",
        headers: { ...headers, "X-OpenComms-Project": epoch, "X-OpenComms-Operation-Id": operation },
        body: JSON.stringify(sent),
        signal: AbortSignal.timeout(options.postMs ?? 25_000),
        redirect: "error",
      })
    } catch {
      return result({
        state: "unknown",
        operation_id: operation,
        instance_id: instance,
        message:
          "The stop command was sent but no reply arrived. The console may be stopping or may be fenced. Run opencomms runtime status; the command was not repeated.",
      })
    }
    // From here the command has been sent: ANYTHING that is not a positively correlated, fully valid reply is "unknown",
    // with the original operation id and no replay. Remote text is never shown.
    const unknown = (why: string) =>
      result({
        state: "unknown",
        operation_id: operation,
        instance_id: instance,
        message:
          "The console's reply " +
          why +
          ". The outcome of the stop is unknown and the command was not repeated. Operation " +
          operation +
          ". Run opencomms runtime status.",
      })
    const body = await readBoundedJson(response, STOP_REPLY_BYTES)
    if (body === undefined || response.redirected) return unknown("could not be read in full")
    const correlated =
      response.headers.get("X-OpenComms-Request-Id") === operation &&
      isRecord(body) &&
      body.request_id === operation &&
      typeof body.ok === "boolean"
    if (!correlated) return unknown("was not tied to this request")
    const reply = body as Record<string, unknown>
    if (reply.data === undefined) {
      // A refusal before any effect, accepted only when its code AND its HTTP status are one the console documents.
      const known = REFUSALS[String(reply.code)]
      if (reply.ok === false && typeof reply.code === "string" && known && known.status === response.status)
        return result({
          state: "refused",
          code: exitCodeForStatus(response.status),
          operation_id: operation,
          instance_id: instance,
          message: known.text + " Nothing was changed.",
        })
      return unknown("was an unrecognised refusal")
    }
    const receipt = parseStopReceipt(reply.data, { operation, instance, epoch, root })
    if (!receipt) return unknown("carried an invalid or inconsistent receipt")
    const httpOk =
      receipt.outcome === "drained"
        ? response.status === 200 && reply.ok === true
        : response.status === 409 && reply.ok === false && reply.code === receipt.outcome
    if (!httpOk) return unknown("did not match its receipt")
    if (receipt.outcome !== "drained") {
      const terminal = receipt.retry === "not_possible"
      const work = Object.entries(receipt.pending)
        .filter(([, value]) => value !== 0 && value !== false)
        .map(([name, value]) => (typeof value === "number" ? name + "=" + value : name))
      return result({
        state: receipt.outcome,
        code: 3,
        operation_id: operation,
        instance_id: instance,
        project: root,
        steps: receipt.steps,
        retry: receipt.retry,
        message:
          (receipt.outcome === "unsettled"
            ? "The console did not settle in time (still busy: " + (work.join(", ") || "none reported") + "). "
            : "A shutdown step did not finish (" +
              receipt.steps
                .filter((step) => step.state !== "ok")
                .map((step) => step.name + "=" + step.state)
                .join(", ") +
              "). ") +
          "The console is fenced (new work is refused) and still running. " +
          (terminal
            ? "A failure cannot be repaired by repeating this command" +
              (receipt.steps.some((step) => step.name === "native_runtime" && step.retry === "not_possible")
                ? " and unsaved native state may be lost"
                : "") +
              ". Do not retry; inspect it from the console's own terminal."
            : "Run opencomms runtime stop again to retry; a step that is still running is never started twice."),
      })
    }
    const steps = receipt.steps
    // 3. The console said it will close. Check, do not assume: the original listener must be refused, and its exact record gone.
    const until = Date.now() + (options.absenceMs ?? 6000)
    let listener: StopResult["listener"] = "unknown"
    for (;;) {
      const seen = await challenge(1000)
      if (seen === "refused") {
        listener = "gone"
        break
      }
      listener = "answering"
      if (seen !== "failed") {
        // Something answers. If it proves to be a different lifetime, the original is not independently confirmed gone.
        const [nonce2, proof2] = seen.proof.split(":") as [string, string]
        const again = localKey(port, nonce2, proof2)
        if (again) {
          try {
            const c2 = await fetch(base + "/api/capabilities", {
              headers: { Authorization: "Bearer " + again.key },
              signal: AbortSignal.timeout(1500),
              redirect: "error",
            })
            const d2 = ((await readBoundedJson(c2, 256 * 1024)) as Payload | undefined)?.data as
              { instance_id?: string } | undefined
            if (d2?.instance_id && d2.instance_id !== instance) listener = "replaced"
          } catch {
            /* still answering */
          }
        }
      } else listener = "unknown"
      if (listener === "replaced" || Date.now() >= until) break
      await new Promise((done) => setTimeout(done, 100))
    }
    let recordState: StopResult["record"]
    try {
      recordState = documentRevision(record.path, 100) === null ? "retired" : "remains"
    } catch {
      recordState = "unconfirmed"
    }
    if (listener !== "gone")
      return result({
        state: "unknown",
        record: recordState,
        listener,
        operation_id: operation,
        instance_id: instance,
        project: root,
        ...(steps ? { steps } : {}),
        message:
          listener === "replaced"
            ? "The console drained, but a different console now answers on this port, so the original's exit is not independently confirmed."
            : "The console drained and said it would close, but its listener was not proven gone. Run opencomms runtime status.",
      })
    return result({
      state: "stopped",
      code: recordState === "retired" ? 0 : 1,
      record: recordState,
      listener,
      operation_id: operation,
      instance_id: instance,
      project: root,
      ...(steps ? { steps } : {}),
      message:
        recordState === "retired"
          ? "Console stopped (instance " +
            instance +
            "): its drain steps completed, its listener closed and its discovery record was retired. Linked peers, other consoles and any user service are independent and were not touched."
          : "The console stopped, but its discovery record " +
            (recordState === "remains" ? "remains" : "could not be checked") +
            ". Inspect the sessions folder; nothing was removed by this command.",
    })
  } catch {
    return result({
      state: "unknown",
      message: "The console could not be checked. Nothing was repeated. Run opencomms runtime status.",
    })
  }
}
