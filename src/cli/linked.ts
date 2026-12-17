/** Same-session shell fallback for an existing native-bound, project-local
 * member. The four operations and their receipts are the actual MCP tools. */
import { realpathSync } from "node:fs"
import { isAbsolute, join, relative } from "node:path"
import { documentRevision } from "../core/atomic-file.js"
import { REVIEW_PROJECT } from "./join-command.js"
import { projectBinding } from "../core/document.js"
import { handoverRecipient, normalizeChannelName } from "../core/engine.js"
import { safeKey, validMemberId } from "../core/identity.js"
import { parseJsonDocument } from "../core/json-document.js"
import { withProjectLockSync } from "../core/project-lock.js"
import { StateStore } from "../core/store.js"
import { writeFrame } from "../core/transport.js"
import type { ToolResult } from "../core/types.js"
import { readProjectFile } from "../integrations/owned-files.js"
import { hostSessionId, projectPinRegistry } from "../mcp/identity.js"
import { buildMcpToolDefs, UNTRUSTED_NOTE, type McpIo } from "../mcp/opencomms-tools.js"
import type { ToolPayload } from "../mcp/server.js"

export const LINKED_USAGE = [
  "opencomms linked join <channel> --host <claude-code|codex> --role <label> --role-prompt <text>",
  "opencomms linked inbox <channel> --host <claude-code|codex> [--limit 1..20] [--after-id <message-id>]",
  "opencomms linked pull <channel> --host <claude-code|codex>",
  "opencomms linked send <channel> --host <claude-code|codex> --to <member> --content <text> [--reply-to <message-id>]",
  "Run only inside the intended host's approved shell at the original project root after install-member --bind-current. Output is JSON. No provider is started.",
].join("\n")

const fields = {
  join: ["role", "role-prompt"],
  inbox: ["limit", "after-id"],
  pull: [],
  send: ["to", "content", "reply-to"],
}
type Action = keyof typeof fields
type Request = { action: Action; host: "claude-code" | "codex"; channel: string; args: Record<string, unknown> }
class Refusal extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly exit = 4,
  ) {
    super(message)
  }
}
const usage = () => new Refusal("invalid_request", LINKED_USAGE, 2)
const wrongIdentity = () =>
  new Refusal(
    "identity_unverified",
    "Run inside the original host's shell at the project root. Check its unique, project-bound member pin and native identity with the operator.",
  )
const unavailable = () =>
  new Refusal(
    "route_unavailable",
    "Check the existing channel, original worktree, active member and pull delivery mode. No new route was created.",
    3,
  )

function parse(tokens: string[]): Request {
  const [op, name, ...rest] = tokens
  if (!op || !Object.hasOwn(fields, op) || !name) throw usage()
  const action = op as Action
  const channel = normalizeChannelName(name)
  if (!safeKey(channel) || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(channel)) throw usage()
  const allowed = new Set(["host", "json", ...fields[action]])
  const options = new Map<string, string>()
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!
    const key = token.slice(2)
    if (!token.startsWith("--") || !allowed.has(key) || options.has(key)) throw usage()
    const value = key === "json" ? "1" : rest[++i]
    if (!value?.trim() || value.startsWith("--") || value === "-h" || value.includes("\0")) throw usage()
    options.set(key, value)
  }
  const host = options.get("host")
  if (host !== "claude-code" && host !== "codex") throw usage()
  const args: Record<string, unknown> = { channel }
  if (action === "join") {
    const role = options.get("role"),
      prompt = options.get("role-prompt")
    if (!role || !prompt) throw usage()
    args.role = role
    args.role_prompt = prompt
  } else if (action === "inbox") {
    const limit = options.get("limit") ?? "20"
    if (!/^(?:[1-9]|1\d|20)$/.test(limit)) throw usage()
    args.limit = Number(limit)
    const after = options.get("after-id")
    if (after !== undefined) {
      if (!safeKey(after)) throw usage()
      args.after_id = after
    }
  } else if (action === "send") {
    const to = options.get("to"),
      content = options.get("content"),
      reply = options.get("reply-to")
    if (!validMemberId(to) || !content || (reply !== undefined && !safeKey(reply))) throw usage()
    args.to = to
    args.content = content
    if (reply) args.reply_to = reply
  }
  return { host, action, channel, args }
}

/** Pin lookup for this command is stricter than generic MCP. Never infer a
 * member from the current directory, a role, an environment-only ID, or a
 * legacy registration without the project binding. */
function identity(project: string, host: Request["host"]) {
  const native = hostSessionId(host)
  // Nested host shells may inherit an unrelated session's variables. A marker
  // can disqualify a shell but can never supply or replace a native identity.
  const mixed =
    process.env.GEMINI_CLI === "1" ||
    (host === "claude-code"
      ? process.env.CODEX_THREAD_ID !== undefined || process.env.CODEX_SESSION_ID !== undefined
      : process.env.CLAUDE_CODE_SESSION_ID !== undefined || process.env.CLAUDECODE === "1")
  if (
    !native ||
    mixed ||
    relative(project, realpathSync.native(process.cwd())) !== "" ||
    (host === "claude-code" &&
      process.env.CLAUDE_PROJECT_DIR !== undefined &&
      (!isAbsolute(process.env.CLAUDE_PROJECT_DIR) ||
        relative(project, realpathSync.native(process.env.CLAUDE_PROJECT_DIR)) !== ""))
  )
    throw wrongIdentity()
  const registry = projectPinRegistry(project)
  const candidates = registry.pins.filter((p) => p.host === host && p.host_session_id === native)
  const id = candidates[0]?.member_id
  if (
    !id ||
    candidates.length !== 1 ||
    (process.env.OPENCOMMS_MEMBER_ID !== undefined && process.env.OPENCOMMS_MEMBER_ID !== id)
  )
    throw wrongIdentity()
  const legacy = registry.legacy
  if (
    legacy?.member_id.toLowerCase() === id.toLowerCase() &&
    (legacy.member_id !== id ||
      legacy.principal === "operator" ||
      (legacy.host && legacy.host !== host) ||
      (legacy.host_session_id && legacy.host_session_id !== native))
  )
    throw wrongIdentity()
  const path = ".opencomms/pins/" + id + ".json"
  const file = join(project, path)
  const revision = documentRevision(file, 16384)
  if (!revision) throw wrongIdentity()
  const { parsed } = parseJsonDocument(readProjectFile(project, path) ?? "", "OpenComms member pin")
  if (
    documentRevision(file, 16384) !== revision ||
    parsed.project_binding !== projectBinding(project) ||
    parsed.host !== host ||
    parsed.member_id !== id ||
    parsed.host_session_id !== native ||
    (parsed.principal !== undefined && parsed.principal !== "member")
  )
    throw wrongIdentity()
  return { native, id, revision }
}

function checkedState(store: StateStore, request: Request, actor: ReturnType<typeof identity>, settling: boolean) {
  const { host, action, channel: name, args } = request
  const current = identity(store.projectDir, host)
  if (current.id !== actor.id || current.native !== actor.native || current.revision !== actor.revision)
    throw wrongIdentity()
  if (!documentRevision(store.file)) throw unavailable()
  const state = store.load()
  if (state.recovery_required) throw unavailable()
  if (state.project_binding === undefined) throw new Refusal("route_unavailable", REVIEW_PROJECT, 3)
  if (state.project_binding !== projectBinding(store.projectDir)) throw unavailable()
  // A receipt is internal to the exact pinned process and original project.
  // MCP checks each attempt and membership separately, including retirement.
  if (settling && action === "pull") return state
  const channel = state.channels[name]
  if (
    !channel ||
    channel.lifecycle !== "active" ||
    !isAbsolute(channel.worktree) ||
    relative(store.projectDir, channel.worktree) !== ""
  )
    throw unavailable()
  if (action !== "inbox" && (channel.paused || state.coordination_stopped))
    throw new Refusal(
      "temporarily_unavailable",
      "Coordination is stopped or the channel is paused. Inspect the channel before continuing.",
      3,
    )
  const member = channel.members.find((m) => m.session_id === actor.id)
  // The MCP join path permits a new membership. It must not use this as a
  // workaround for a stale or differently bound route on another channel.
  for (const row of Object.values(state.channels)) {
    for (const linked of row.members) {
      if (linked.session_id !== actor.id) continue
      if (
        linked.host !== host ||
        linked.surface !== "mcp" ||
        linked.delivery_mode !== "pull" ||
        linked.host_session_id !== actor.native ||
        linked.stale ||
        !isAbsolute(row.worktree) ||
        relative(store.projectDir, row.worktree) !== ""
      )
        throw unavailable()
    }
  }
  if (!member && action === "join") return state
  if (!member) throw unavailable()
  const endpoint = handoverRecipient(member)
  if (action === "send") {
    // The MCP tool also accepts role names. This narrower command takes an
    // exact member ID only, and never targets process-based delivery.
    const target = channel.members.find((m) => m.session_id === args.to)
    if (!target || target === member || target.stale || !["pull", "push"].includes(target.delivery_mode))
      throw unavailable()
    if (typeof args.reply_to === "string") {
      const parent = state.messages[args.reply_to]
      if (
        !parent ||
        parent.channel_id !== channel.id ||
        parent.delivery_status !== "delivered" ||
        parent.recipient_session_id !== actor.id ||
        parent.delivery_recipient !== endpoint ||
        parent.sender_session_id !== target.session_id ||
        parent.sender_endpoint !== handoverRecipient(target)
      )
        throw new Refusal(
          "reply_mismatch",
          "Reply only to a received message from this exact peer. Inspect the original message and memberships.",
          3,
        )
    }
  } else if (action === "pull" || action === "inbox") {
    for (const id of state.queues[actor.id] ?? []) {
      const message = state.messages[id]
      if (!message || message.channel_id !== channel.id || message.delivery_status !== "pending") continue
      if (
        message.recipient_session_id !== actor.id ||
        (message.message_type !== "system" && !message.delivery_recipient && !message.addressed_membership) ||
        (message.delivery_recipient && message.delivery_recipient !== endpoint) ||
        (message.addressed_membership && message.addressed_membership !== member.membership_id)
      )
        throw new Refusal(
          "route_unavailable",
          "Queued mail lacks matching recipient evidence. Ask the operator to check the original membership and coordinator. No message was shown or delivered.",
          3,
        )
    }
  }
  return state
}

function publicData(action: Action, value: unknown) {
  const data = value as Record<string, unknown>
  if (action === "join") return { role: data.role, channel_id: data.channel_id }
  if (action !== "inbox") return data
  // The MCP preview includes both raw content and a framed copy. Only the
  // framed form belongs in an approved shell result provided to a model.
  const messages = (data.messages as Array<Record<string, unknown>>).map((m) => ({
    message_id: m.message_id,
    from: m.sender_session_id,
    correlation_id: m.correlation_id,
    provenance: m.provenance,
    framed: m.framed,
  }))
  return { pending: data.pending, next_after_id: data.next_after_id, untrusted_notice: UNTRUSTED_NOTE, messages }
}

/** Write exactly one JSON line. Never print a second response or silently
 * repeat a pull following a partial output or an uncertain store update. */
export async function runLinked(tokens: string[], output: NodeJS.WritableStream = process.stdout): Promise<number> {
  let response: unknown
  let receipt: ToolPayload["afterWrite"]
  let exit = 0
  let saving = false
  try {
    if (tokens.length === 1 && ["--help", "-h"].includes(tokens[0]!)) response = { ok: true, usage: LINKED_USAGE }
    else {
      const request = parse(tokens)
      const { action, channel, host } = request
      const project = realpathSync.native(process.cwd())
      const actor = identity(project, host)
      const store = new StateStore(project)
      const env = {
        OPENCOMMS_MEMBER_ID: actor.id,
        OPENCOMMS_NO_SPAWN: "1",
        [host === "codex" ? "CODEX_THREAD_ID" : "CLAUDE_CODE_SESSION_ID"]: actor.native,
      }
      let settling = false
      const snapshot = () => checkedState(store, request, actor, settling)
      const io: McpIo = {
        readState: () => withProjectLockSync(store.dir, snapshot),
        afterPullReceipt: ({ allCurrent }) => {
          if (!allCurrent) exit = 6
        },
        mutate: (fn) =>
          store.withLock(() => {
            const state = snapshot()
            const result = fn(state)
            if (result.ok) {
              saving = true
              store.save(state)
            }
            return result
          }),
      }
      const tool = buildMcpToolDefs(
        store,
        { host, admin: false, worktree: project, projectId: "local-project", env },
        io,
      ).find((t) => t.name === "opencomms_" + action && !t.unavailable)
      if (!tool) throw unavailable()
      const payload = await tool.execute(request.args)
      const afterWrite = payload.afterWrite
      if (afterWrite)
        receipt = async (written) => {
          settling = true
          await afterWrite(written)
        }
      const result = JSON.parse(payload.text) as ToolResult
      if (!result.ok || payload.isError) throw new Refusal("operation_refused", result.message, 3)
      response = {
        ok: true,
        host,
        member_id: actor.id,
        channel,
        message: result.message,
        data: publicData(action, result.data),
      }
    }
  } catch (error) {
    const failure =
      error instanceof Refusal
        ? error
        : saving
          ? new Refusal(
              "outcome_uncertain",
              "The state write is uncertain. Check the original channel and recipient before retrying.",
              6,
            )
          : new Refusal(
              "unavailable",
              "Cannot verify the current project or route. Check the project pin, storage and channel in the original session.",
              6,
            )
    response = { ok: false, code: failure.code, message: failure.message }
    exit = failure.exit
  }
  let written = false
  try {
    await writeFrame(
      output,
      JSON.stringify(response).replace(
        /[\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g,
        (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
      ) + "\n",
    )
    written = exit === 0
  } catch {
    exit = 6
  }
  if (receipt) {
    try {
      await receipt(written)
    } catch {
      exit = 6
    }
  }
  return exit
}
