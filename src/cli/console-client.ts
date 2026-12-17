/** Loopback-only operator client shared by task and managed agent commands. */
import { randomBytes, timingSafeEqual } from "node:crypto"
import { lstatSync, opendirSync, readFileSync, realpathSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import { checkPrivateDirectory, documentRevision } from "../core/atomic-file.js"
import { consoleProof } from "../gui/access.js"
import { workspaceConfigDir } from "../gui/workspace.js"

type Payload = { ok: boolean; data?: unknown; message?: string }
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
      const { data } = (await workspace.json()) as { data?: { current_project?: string; project_epoch?: string } }
      if (!data?.current_project || !data.project_epoch)
        return failure("Select a project in the running console first.", 409)
      if (project && relative(realpathSync.native(resolve(project)), data.current_project) !== "")
        return failure(
          "The running console is on a different project. Select the intended project before retrying.",
          409,
        )
      headers["X-OpenComms-Project"] = data.project_epoch
    }
  } catch {
    return failure(unavailable)
  }
  try {
    const response = await fetchFn(base + path, {
      method: init?.method ?? "GET",
      headers,
      redirect: "error",
      body: init?.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(30000),
    })
    let payload: Payload
    try {
      payload = (await response.json()) as Payload
    } catch {
      return failure("console returned non-JSON (HTTP " + response.status + ")", response.status)
    }
    return { status: response.status, payload }
  } catch (error) {
    const detail = test?.fetch ? " (" + (error as Error).message + ")" : ""
    const guidance =
      init?.method === "POST"
        ? "The result is uncertain. Inspect the original operation before retrying."
        : "Is opencomms gui --server running?"
    return failure("cannot reach the OpenComms console at " + base + detail + ". " + guidance)
  }
}
