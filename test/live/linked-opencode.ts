/** The live suite is opt-in. Unit tests use this module only with a supplied in-memory transport. */
import { realpathSync, statSync } from "node:fs"
import { isAbsolute, parse, relative, resolve } from "node:path"
import { createOpencodeClient, type SessionMessagesResponse, type Session } from "@opencode-ai/sdk/client"
import { formatUntrustedMessage } from "../../src/core/engine.js"
import type { MessageEnvelope } from "../../src/core/types.js"
import { parseModel, basicAuthHeader } from "../../src/orchestrator/runtimes/opencode.js"
import { checkOpenCodeV1, openCodeOrigin } from "../../src/orchestrator/runtimes/opencode-health.js"

export interface LinkedSettings {
  project: string
  origin: string
  username: string
  password: string
  model: { providerID: string; modelID: string }
}

export function linkedSettings(env: NodeJS.ProcessEnv): LinkedSettings | null {
  const opt = env.OPENCOMMS_LIVE
  if (!opt || opt === "0") return null
  if (opt !== "1") throw new Error("Only OPENCOMMS_LIVE=1 enables the linked OpenCode tests.")
  return openCodeTestConfig(env, "OPENCOMMS_LIVE_PROJECT")
}

export function openCodeTestConfig(env: NodeJS.ProcessEnv, projectKey: string, defaultUrl?: string): LinkedSettings {
  const endpoint = env.OPENCODE_SERVER_URL ?? defaultUrl ?? ""
  let origin: string
  try {
    origin = openCodeOrigin(endpoint)
  } catch {
    throw new Error("Set OPENCODE_SERVER_URL to an explicit loopback HTTP origin without credentials, query or path.")
  }
  const username = env.OPENCODE_SERVER_USERNAME ?? "opencode"
  const password = env.OPENCODE_SERVER_PASSWORD ?? ""
  if (!username.trim() || /[:\r\n]/.test(username) || !password.trim() || /[\r\n]/.test(password))
    throw new Error("Set OPENCODE_SERVER_PASSWORD and check OPENCODE_SERVER_USERNAME for the selected test server.")
  const model = parseModel(env.OPENCODE_LIVE_MODEL)
  if (!model) throw new Error("Select OPENCODE_LIVE_MODEL=provider/model before enabling paid model tests.")
  return { project: disposableProject(env, projectKey), origin, username, password, model }
}

export function disposableProject(env: NodeJS.ProcessEnv, key: string): string {
  const project = env[key] ?? ""
  try {
    if (!isAbsolute(project)) throw new Error()
    const canonical = realpathSync(project)
    if (canonical === parse(canonical).root || !statSync(canonical).isDirectory()) throw new Error()
    return canonical
  } catch {
    throw new Error("Set " + key + " to the absolute path of a dedicated disposable project directory.")
  }
}

export function linkedClient(settings: LinkedSettings, send: typeof fetch) {
  const { origin, project, username, password } = settings
  const authorization = basicAuthHeader(username, password)
  return createOpencodeClient({
    baseUrl: origin,
    directory: project,
    headers: { Authorization: authorization },
    fetch: async (request) => {
      const url = new URL(request.url)
      const scope = url.searchParams.getAll("directory")
      if (url.origin !== origin || scope.length !== 1 || scope[0] !== project)
        throw new Error("The linked test refused a request outside the selected server and project.")
      await checkOpenCodeV1(origin, authorization, { directory: project, send })
      try {
        return await send(request, {
          redirect: "error",
          signal: AbortSignal.timeout(request.method === "POST" ? 120_000 : 15_000),
        })
      } catch {
        throw new Error(
          "OpenCode failed to respond. Verify the authenticated V1 server and inspect the disposable project before retrying.",
        )
      }
    },
  })
}

export type LinkedClient = ReturnType<typeof linkedClient>

export function sameDirectory(directory: string, project: string) {
  return typeof directory === "string" && isAbsolute(directory) && relative(resolve(directory), project) === ""
}

export async function listProjectSessions(c: LinkedClient, project: string) {
  const result = await c.session.list({ query: { directory: project } })
  if (
    !Array.isArray(result.data) ||
    result.data.some((s) => !s || typeof s.directory !== "string" || !isAbsolute(s.directory))
  )
    throw new Error("Cannot list the linked test project. Verify the loopback V1 server, credentials and directory.")
  return result.data.filter((s) => sameDirectory(s.directory, project))
}

export function rootSession(row: Session | undefined, project: string, expectedId?: string): row is Session {
  return (
    !!row &&
    typeof row.id === "string" &&
    /^[a-zA-Z0-9_-]{1,128}$/.test(row.id) &&
    (!expectedId || row.id === expectedId) &&
    !row.parentID &&
    sameDirectory(row.directory, project)
  )
}

/** Clean up only fresh, scoped identities confirmed by this test's create responses. */
export async function withLinkedPair(
  c: LinkedClient,
  project: string,
  channel: string,
  run: (a: string, b: string) => Promise<void>,
) {
  if ((await listProjectSessions(c, project)).length)
    throw new Error("The test project already contains sessions. Select a separate disposable project.")
  const query = { directory: project }
  const owned = new Set<string>()
  async function create(side: string) {
    const title = channel + "-" + side
    const session = (await c.session.create({ body: { title }, query })).data
    if (!rootSession(session, project) || session.title !== title || owned.has(session.id))
      throw new Error(
        "OpenCode did not confirm a unique test root session. Inspect the disposable server before retrying.",
      )
    owned.add(session.id)
    const confirmation = await c.session.get({ path: { id: session.id }, query })
    if (!rootSession(confirmation.data, project, session.id))
      throw new Error("Cannot confirm the identity and directory of the newly created test session.")
    return session.id
  }
  const failures: unknown[] = []
  try {
    const a = await create("builder")
    const b = await create("reviewer")
    await run(a, b)
  } catch (error) {
    failures.push(error)
  }
  const cleanup = await Promise.allSettled(
    [...owned].map(async (id) => {
      const path = { id }
      if (
        !rootSession((await c.session.get({ path, query })).data, project, id) ||
        (await c.session.delete({ path, query })).data !== true
      )
        throw new Error("Unconfirmed cleanup")
    }),
  )
  if (cleanup.some((r) => r.status === "rejected"))
    throw new AggregateError(
      failures,
      "Could not verify cleanup of a test session. Inspect the selected disposable project.",
    )
  if (failures.length) throw failures[0]
}

type ToolResult = { ok: boolean; message?: string; data?: Record<string, unknown> }

/** Link tool output to one specific user prompt even when a tool is used repeatedly. */
export function toolForPrompt(
  messages: SessionMessagesResponse,
  session: string,
  parent: string,
  name: string,
): ToolResult | null {
  const matching = messages.flatMap(({ info, parts }) =>
    info.role === "assistant" && info.sessionID === session && info.parentID === parent
      ? parts.filter((p) => p.type === "tool" && p.sessionID === session && p.messageID === info.id && p.tool === name)
      : [],
  )
  if (matching.length > 1) throw new Error("Ambiguous repeated " + name + " calls in one test prompt.")
  const part = matching[0]
  if (!part || part.type !== "tool") return null
  if (part.state.status === "error")
    throw new Error(name + " failed in the test host. Check plugin loading and approval.")
  if (part.state.status !== "completed") return null
  try {
    const result: unknown = JSON.parse(part.state.output)
    if (!result || typeof result !== "object" || !("ok" in result) || typeof result.ok !== "boolean") throw new Error()
    return result as ToolResult
  } catch {
    throw new Error(name + " returned no structured OpenComms result. Check the installed plugin.")
  }
}

export function sentMessage(result: ToolResult, recipient: string) {
  const { message_ids, recipients } = result.data ?? {}
  if (
    !result.ok ||
    !Array.isArray(message_ids) ||
    message_ids.length !== 1 ||
    typeof message_ids[0] !== "string" ||
    !/^ocm_[0-9a-z_-]+$/i.test(message_ids[0]) ||
    !Array.isArray(recipients) ||
    recipients.length !== 1 ||
    recipients[0] !== recipient
  )
    throw new Error("The send did not confirm one message for the intended recipient.")
  return message_ids[0]
}

export function receivedFrame(messages: SessionMessagesResponse, envelope: MessageEnvelope, channel: string) {
  if (envelope.delivery_status !== "delivered") return null
  const framed = formatUntrustedMessage(envelope, channel)
  return (
    messages.find(
      ({ info, parts }) =>
        info.role === "user" &&
        info.sessionID === envelope.recipient_session_id &&
        parts.some(
          (p) =>
            p.type === "text" && p.sessionID === info.sessionID && p.messageID === info.id && p.text.includes(framed),
        ),
    )?.info.id ?? null
  )
}
