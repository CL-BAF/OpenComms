import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import type { IncomingMessage } from "node:http"
import { join } from "node:path"
import { unlinkSync } from "node:fs"
import { createPrivateFile, documentRevision, ensurePrivateDirectory } from "../core/atomic-file.js"
import { parseJsonDocument } from "../core/json-document.js"
import { workspaceConfigDir } from "./workspace.js"

export const newConsoleKey = () => randomBytes(32).toString("base64url")

/** A client can identify the listener for a private key file before sending
 * credentials. Random challenges never carry project metadata. */
export const consoleProof = (token: string, challenge: string) =>
  createHmac("sha256", token)
    .update("opencomms-console-v1:" + challenge)
    .digest("hex")

/** Host and browser origin checks are independent of operator authorization. */
export function validateClient(
  req: IncomingMessage,
  port: number,
  token: string,
): { status: number; message: string } | null {
  const host = req.headers.host?.toLowerCase()
  const actual = port === 80 ? "" : ":" + port
  if (!host || !["127.0.0.1", "localhost", "[::1]"].some((name) => host === name + actual))
    return { status: 403, message: "Rejected Host. Use the exact loopback URL printed by the console." }
  const origin = "http://" + host
  const signals = req.headers
  if (
    (signals.origin !== undefined && signals.origin !== origin) ||
    (signals.referer !== undefined && !signals.referer.startsWith(origin + "/")) ||
    (signals["sec-fetch-site"] !== undefined && !["none", "same-origin"].includes(String(signals["sec-fetch-site"])))
  ) {
    return { status: 403, message: "Rejected cross-site request. Use the local console tab." }
  }
  if (!req.url?.startsWith("/") || req.url.startsWith("//") || req.url.includes("\\"))
    return { status: 400, message: "Invalid request path." }
  // An unauthenticated document contains code and styles only, with no
  // project details or secrets, including in its embedded scripts.
  if (req.method === "GET" && req.url === "/") return null
  const auth = req.headers.authorization
  const expected = Buffer.from("Bearer " + token)
  if (!auth || !token || Buffer.byteLength(auth) !== expected.length || !timingSafeEqual(Buffer.from(auth), expected))
    return { status: 401, message: "Open the local console link or enter the access key for this running instance." }
  return null
}

/** What retiring a console's own discovery record actually did. Nothing is ever claimed that did not happen. */
export type RecordOutcome = "removed" | "gone" | "changed" | "failed"

/** CLI-only discovery. No cookies, query keys, registry values or public
 * project files. Authenticated scripts can read this per-process key file. */
export function exposeConsoleKey(port: number, token: string) {
  const base = workspaceConfigDir()
  ensurePrivateDirectory(base)
  const folder = join(base, "sessions")
  ensurePrivateDirectory(folder)
  const path = join(folder, "console-" + port + "-" + process.pid + ".key")
  if (!createPrivateFile(path, token + String.fromCharCode(10)))
    throw new Error("Console key file already exists. Inspect stale session files before starting.")
  const revision = documentRevision(path, 100)
  /**
   * Retires ONLY this exact record: the file must still be the one this console created (same revision). A missing file is
   * "gone", a replaced or redirected one is "changed" and is never removed, and anything that cannot be established is "failed".
   */
  const retire = (): RecordOutcome => {
    try {
      const now = documentRevision(path, 100)
      if (now === null) return "gone"
      if (now !== revision) return "changed"
      unlinkSync(path)
      return "removed"
    } catch {
      return "failed" // never remove a changed or redirected file
    }
  }
  return {
    path,
    retire,
    /** The same retirement for callers that only need the record gone (an exit hook); it reports nothing. */
    close: (): void => {
      retire()
    },
  }
}

export async function requestObject(req: IncomingMessage, token: string): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let length = 0
  for await (const block of req) {
    const bytes = Buffer.from(block)
    length += bytes.length
    if (length > 1_000_000) throw Object.assign(new Error("Request body too large (maximum 1 MB)."), { status: 413 })
    chunks.push(bytes)
  }
  try {
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))
    const body: unknown = parseJsonDocument(raw || "{}", "console request").parsed
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error()
    if (token && JSON.stringify(body).includes(token)) throw new Error()
    return body as Record<string, unknown>
  } catch {
    throw Object.assign(new Error("Submit a UTF-8 JSON object without the console key."), { status: 400 })
  }
}

export function consoleLaunchUrl(port: number, ticket: string): string {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^[A-Za-z0-9_-]{43}$/.test(ticket))
    throw new Error("Invalid console launch parameters.")
  return "http://127.0.0.1:" + port + "/#ticket=" + ticket
}
