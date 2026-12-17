/**
 * Linked OpenCode plugin: provider sessions remain user-owned.
 * Mutations use the cross-process state lock; atomic saves keep reads lock-free.
 */

import { tool, type Plugin, type ToolContext } from "@opencode-ai/plugin"
import type { Event } from "@opencode-ai/sdk"
import { StateStore } from "./core/store.js"
import { documentRevision } from "./core/atomic-file.js"
import { resolve } from "node:path"
import { createDeliveryController, linkedEndpoint, linkedRoutes } from "./hosts/opencode/delivery.js"
import { createSpawnDeliveryHook } from "./hosts/spawn-delivery.js"
import { ArchiveStore, buildArchiveContext } from "./core/archive.js"
import {
  buildSessionArchive,
  clearStale,
  commitSessionSave,
  createChannel,
  deleteSession,
  disconnectChannel,
  history,
  inbox,
  joinChannel,
  kickChannel,
  markStale,
  normalizeChannelName,
  uniqueTarget,
  normalizeRole,
  pauseChannel,
  REJECT_REASON_INVALID_MESSAGE_TYPE,
  resumeChannel,
  resumeSession,
  sendMessage,
  status,
  timerAction,
  updateRole,
  assertNotChildSession,
} from "./core/engine.js"
import type { SenderMessageType, State, TimerInput, ToolResult } from "./core/types.js"

const ROLE_PROMPT_HEADER = "## OpenComms role instructions"
const ROLE_RULES =
  'Role labels are user-defined; there is no allowed-role list. Preserve the user\'s label exactly (apart from surrounding whitespace). It must be 1-32 characters: letters first, then letters, digits, spaces, "-" or "_".'

function buildRolePrompt(role: string, prompt: string, channelName?: string): string {
  const scope = channelName ? ` on OpenComms channel "${channelName}"` : " on an OpenComms channel"
  return `${ROLE_PROMPT_HEADER}\n\nYou are the ${role}${scope}.\n\n${prompt.trim()}`
}

/** Slash-command keys we recognize. Unknown `key=value` pairs stay in the prompt text. */
const SLASH_KEYS = [
  "Channel",
  "As",
  "RolePrompt",
  "Action",
  "LimitMs",
  "LimitRole",
  "To",
  "Broadcast",
  "Target",
] as const

interface SlashArgs {
  params: Record<string, string>
  rest: string
}

function extractSlashArgs(raw: string): SlashArgs {
  const params: Record<string, string> = {}
  let rest = raw
  for (const key of SLASH_KEYS) {
    const valuePattern = String.raw`(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|(\S+))`
    const re = new RegExp(String.raw`(^|\s)(${key})\s*=\s*${valuePattern}`, "i")
    const m = re.exec(rest)
    if (m) {
      const quotedDouble = m[3]
      const quotedSingle = m[4]
      const bare = m[5]
      params[key.toLowerCase()] = quotedDouble ?? quotedSingle ?? bare ?? ""
      rest = rest.slice(0, m.index) + m[1] + rest.slice(m.index + m[0].length)
    }
  }
  return { params, rest: rest.trim() }
}

function slashSub(raw: string): string {
  const first = raw.trim().split(/\s+/)[0] ?? ""
  return first.replace(/[_-]/g, "").toLowerCase()
}

export const OpenCommsPlugin: Plugin = async ({ client, project, directory, worktree }) => {
  const store = new StateStore(directory)
  const archives = new ArchiveStore(directory)
  const projectId = project.id
  const worktreePath = worktree || directory
  const scope = { projectId, worktree: worktreePath }
  const canonical = (path: string) => (process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path))
  let disposed = false
  // Keep only outstanding lookups. Deletion, disposal or a subsequent
  // lifecycle event can invalidate a response while the SDK or lock waits.
  const recovering = new Map<string, symbol>()
  const registering = new Map<string, { pending: number }>()

  // Read-only loads need no lock: state.json is replaced atomically, so a
  // reader never observes a torn write.
  const load = (): State => store.load()

  const visibleRoutes = (state: State, id: string) =>
    disposed ? [] : linkedRoutes(state, id, scope).filter(({ member }) => !member.stale)
  const matchesHost = (state: State, id: string, name?: string) =>
    visibleRoutes(state, id).some(({ channel }) => name === undefined || channel.name === normalizeChannelName(name))
  const hostStatus = (state: State, id: string, name?: string) => {
    const channels = Object.fromEntries(visibleRoutes(state, id).map(({ channel }) => [channel.name, channel]))
    return status({ ...state, channels }, { channel: name, session_id: id })
  }
  const recordError = (message: string): void => {
    void store
      .withLock(() => {
        const state = load()
        state.errors.push({ at: Date.now(), message })
        if (state.errors.length > 200) state.errors = state.errors.slice(-200)
        store.save(state)
      })
      .catch(() => {
        /* diagnostics must not take down a provider host */
      })
  }

  const spawnPush =
    process.env.OPENCOMMS_ALLOW_SPAWN === "1" && process.env.OPENCOMMS_NO_SPAWN !== "1"
      ? createSpawnDeliveryHook(store, recordError)
      : undefined
  const delivery = createDeliveryController({
    scope,
    store,
    load,
    client,
    recordError,
    ...(spawnPush ? { spawnDelivery: (recipientSessionId: string) => spawnPush([recipientSessionId]) } : {}),
  })
  void delivery
    .startupSweep()
    .catch((error) => recordError(`Startup in-flight sweep failed: ${(error as Error).message}`))

  const withLockedState = async (
    mutate: (state: State) => ToolResult,
    shouldSave: (result: ToolResult) => boolean,
  ): Promise<ToolResult> => {
    return store.withLock(() => {
      const state = load()
      const result = mutate(state)
      if (shouldSave(result)) store.save(state)
      return result
    })
  }

  const requireMember = (state: State, sessionId: string, channel?: string): ToolResult | null => {
    if (!matchesHost(state, sessionId, channel)) {
      return {
        ok: false,
        message: "No active link for this session. Check the channel and current native session before continuing.",
      }
    }
    return null
  }

  /**
   * Invariant #1: OpenComms only links root OpenCode sessions. FAIL CLOSED:
   * if the SDK lookup errors we cannot verify root status, so we refuse to
   * mutate channel membership and report the refusal. A transient
   * server hiccup must not open the door to child-session linking.
   */
  const requireRootSession = async (sessionId: string): Promise<string | null> => {
    try {
      const res = await client.session.get({ path: { id: sessionId }, signal: AbortSignal.timeout(8000) })
      if (
        res.error != null ||
        !res.data ||
        res.data.id !== sessionId ||
        res.data.projectID !== projectId ||
        !res.data.directory ||
        canonical(res.data.directory) !== canonical(directory)
      ) {
        return "Root-session verification failed. Check the native session, project and working directory before linking."
      }
      const parentID = res.data.parentID
      return assertNotChildSession(parentID, sessionId)
    } catch {
      const msg = "Root-session lookup failed. Retry when the root session can be verified."
      if (disposed) return msg
      await store.withLock(() => {
        if (disposed) return
        const state = load()
        state.errors.push({ at: Date.now(), message: msg })
        if (state.errors.length > 200) state.errors = state.errors.slice(-200)
        store.save(state)
      })
      return msg
    }
  }

  const registerRoot = async (id: string, mutate: (state: State) => ToolResult): Promise<ToolResult> => {
    const refused = {
      ok: false,
      message: "Root session changed. Check the current session before retrying.",
    }
    if (disposed) return refused
    // Independent registrations for different channels can run concurrently.
    // A single deletion invalidates every lookup for the old root.
    const group = registering.get(id) ?? { pending: 0 }
    group.pending++
    registering.set(id, group)
    try {
      const rejection = await requireRootSession(id)
      if (rejection) return { ok: false, message: rejection }
      return await withLockedState(
        (state) => (registering.get(id) === group ? mutate(state) : refused),
        (r) => r.ok,
      )
    } finally {
      if (--group.pending === 0 && registering.get(id) === group) registering.delete(id)
    }
  }

  const tools = {
    opencomms_create: tool({
      description:
        "Create a NEW OpenComms channel and register the CURRENT session under the exact role label the user chose. There is no role allowlist: never rename, translate, or substitute that label. Use this ONLY when the user explicitly asks to create a new channel. Never call it as a fallback after a failed join; report the join error instead. The current session's real session id is taken from the tool execution context — no new session is created. Role instructions in `role_prompt` become the persistent per-session system instructions.",
      args: {
        channel: tool.schema.string().describe("Channel name (case-insensitive slug)."),
        role: tool.schema.string().describe(`User-chosen role label, unique within the channel. ${ROLE_RULES}`),
        role_prompt: tool.schema.string().describe("Persistent role instructions for this session."),
        max_members: tool.schema.number().optional().describe(`Optional membership cap (default ${8}).`),
        rate_limit: tool.schema
          .number()
          .optional()
          .describe("Optional messages-per-minute cap (1-1000, default 20). Autonomous-loop safeguard."),
        max_hops: tool.schema
          .number()
          .optional()
          .describe("Optional reply-chain depth cap (1-50, default 4). Autonomous-loop safeguard."),
        budget_runtime_ms: tool.schema
          .number()
          .optional()
          .describe("Optional conversation runtime budget in ms (min 60000). Sends are rejected past it."),
        budget_messages: tool.schema
          .number()
          .optional()
          .describe("Optional lifetime budget of delivered messages (incl. retries)."),
      },
      async execute(args, ctx: ToolContext) {
        const role = normalizeRole(args.role)
        if (!role) return ROLE_RULES
        const result = await registerRoot(ctx.sessionID, (state) =>
          createChannel(state, {
            channel: args.channel,
            role,
            role_prompt: args.role_prompt,
            session_id: ctx.sessionID,
            project_id: projectId,
            worktree: worktreePath,
            max_members: args.max_members,
            rate_limit: args.rate_limit,
            max_hops: args.max_hops,
            budgets: {
              max_runtime_ms: args.budget_runtime_ms ?? null,
              max_delivered_messages: args.budget_messages ?? null,
            },
            host: "opencode",
            host_session_id: ctx.sessionID,
          }),
        )
        return JSON.stringify(result)
      },
    }),

    opencomms_join: tool({
      description:
        "Join an existing OpenComms channel with the CURRENT session under the exact free role label the user chose. There is no role allowlist: never rename, translate, or substitute that label. The current session's real session id is taken from the tool execution context — no new session is created. If joining fails for any reason, STOP and report the exact error. Do not create another channel, change roles, replace, disconnect, or take over a member unless the user separately and explicitly instructs you to do so. Rejects joining the same session twice, using one session for two roles, replacing an existing member, full channels, child sessions, and sessions from incompatible projects or worktrees.",
      args: {
        channel: tool.schema.string().describe("Channel name (case-insensitive)."),
        role: tool.schema.string().describe(`User-chosen role label, unique within the channel. ${ROLE_RULES}`),
        role_prompt: tool.schema.string().describe("Persistent role instructions for this session."),
      },
      async execute(args, ctx: ToolContext) {
        const role = normalizeRole(args.role)
        if (!role) return ROLE_RULES
        const result = await registerRoot(ctx.sessionID, (state) =>
          joinChannel(state, {
            channel: args.channel,
            role,
            role_prompt: args.role_prompt,
            session_id: ctx.sessionID,
            project_id: projectId,
            worktree: worktreePath,
            host: "opencode",
            host_session_id: ctx.sessionID,
          }),
        )
        // Resumed sessions hand the joiner the COMPACT archived context
        // (purpose/summary/roster) — never the full transcript.
        if (result.ok) {
          const parentId = (result.data as { parent_channel_id?: string | null } | undefined)?.parent_channel_id
          if (parentId) {
            const archive = archives.get(parentId)
            if (archive) {
              const enriched: ToolResult = {
                ...result,
                message: `${result.message}\n\n${buildArchiveContext(archive, String((result.data as { name?: string }).name ?? args.channel))}`,
              }
              return JSON.stringify(enriched)
            }
          }
        }
        return JSON.stringify(result)
      },
    }),

    opencomms_send: tool({
      description:
        "Send a structured peer message on the current session's OpenComms channel. Queued and delivered when recipients are idle. On channels with more than one other member, target one member with `to` (session id or role label) or fan out with broadcast=true. Never auto-forwards assistant responses — only explicit calls to this tool cross sessions.",
      args: {
        channel: tool.schema.string().describe("Channel name (case-insensitive)."),
        type: tool.schema
          .string()
          .optional()
          .describe("Message type: review_request, review_response, or manual. Defaults to manual."),
        content: tool.schema.string().describe("Message content."),
        reply_to: tool.schema.string().optional().nullable().describe("Optional message_id this message replies to."),
        to: tool.schema
          .string()
          .optional()
          .nullable()
          .describe("Recipient on multi-member channels: another member's session id or role label."),
        broadcast: tool.schema
          .boolean()
          .optional()
          .describe("Deliver to every other member of the channel instead of one recipient."),
        session_description: tool.schema
          .string()
          .optional()
          .describe(
            "One-sentence session purpose (max 140 chars). Set ONCE by the first responding agent; later values are ignored.",
          ),
      },
      async execute(args, ctx: ToolContext) {
        let invalidType = false
        let notifyRecipients: string[] = []
        const result = await withLockedState(
          (state) => {
            const blocked = requireMember(state, ctx.sessionID, args.channel)
            if (blocked) return blocked
            const requestedType = (args.type ?? undefined) as SenderMessageType | undefined
            const sendResult = sendMessage(
              state,
              {
                channel: args.channel,
                type: requestedType,
                content: args.content,
                reply_to: args.reply_to ?? null,
                to: args.to ?? null,
                broadcast: args.broadcast,
                session_description: args.session_description ?? null,
              },
              ctx.sessionID,
            )
            // Branch on the structured reason code, never on error text.
            if (!sendResult.ok) {
              const reason = (sendResult.data as { reason?: string } | undefined)?.reason
              if (reason === REJECT_REASON_INVALID_MESSAGE_TYPE) invalidType = true
            }
            return sendResult
          },
          (r) => r.ok === true,
        )
        // Fire deliveries only AFTER the state lock is released —
        // deliverPending acquires the lock itself and must never nest.
        if (result.ok) {
          notifyRecipients = ((result.data as { recipients?: string[] } | undefined)?.recipients ?? []).slice()
        }
        for (const rid of notifyRecipients) delivery.notifyRecipient(rid)
        if (invalidType) return "Invalid message type. Valid types: review_request, review_response, manual."
        return JSON.stringify(result)
      },
    }),

    opencomms_status: tool({
      description:
        "Show members, roles, pause state, queue lengths and pending messages for the current session's active channels.",
      args: {
        channel: tool.schema.string().optional().describe("Optional channel name to inspect."),
      },
      async execute(args, ctx: ToolContext) {
        return JSON.stringify(hostStatus(load(), ctx.sessionID, args.channel))
      },
    }),

    opencomms_inbox: tool({
      description: "List messages currently queued for the current session on a channel, without delivering them.",
      args: {
        channel: tool.schema.string().describe("Channel name (case-insensitive)."),
        limit: tool.schema.number().optional().describe("Max messages to list (default 20, max 100)."),
      },
      async execute(args, ctx: ToolContext) {
        const state = load()
        const blocked = requireMember(state, ctx.sessionID, args.channel)
        if (blocked) return blocked.message
        return JSON.stringify(inbox(state, { channel: args.channel, session_id: ctx.sessionID, limit: args.limit }))
      },
    }),

    opencomms_history: tool({
      description:
        "Show the message history of a channel you belong to, newest first, including delivery status. Member-only: sessions outside the channel cannot read its transcript.",
      args: {
        channel: tool.schema.string().describe("Channel name (case-insensitive)."),
        limit: tool.schema.number().optional().describe("Max messages to list (default 20, max 100)."),
      },
      async execute(args, ctx: ToolContext) {
        const state = load()
        if (!matchesHost(state, ctx.sessionID, args.channel))
          return JSON.stringify({ ok: false, message: "This session is not a member." })
        return JSON.stringify(history(state, { channel: args.channel, session_id: ctx.sessionID, limit: args.limit }))
      },
    }),

    opencomms_update_role: tool({
      description:
        "Replace the persistent role instructions for the current session on a channel. Applies to all subsequent turns, including peer messages.",
      args: {
        channel: tool.schema.string().describe("Channel name (case-insensitive)."),
        role_prompt: tool.schema.string().describe("New persistent role instructions."),
      },
      async execute(args, ctx: ToolContext) {
        const result = await withLockedState(
          (state) => {
            const blocked = requireMember(state, ctx.sessionID, args.channel)
            if (blocked) return blocked
            return updateRole(state, {
              channel: args.channel,
              session_id: ctx.sessionID,
              role_prompt: args.role_prompt,
            })
          },
          (r) => r.ok,
        )
        return JSON.stringify(result)
      },
    }),

    opencomms_pause: tool({
      description: "Pause a channel. No messages are delivered to any member until the channel is resumed.",
      args: {
        channel: tool.schema.string().describe("Channel name (case-insensitive)."),
      },
      async execute(args, ctx: ToolContext) {
        const result = await withLockedState(
          (state) => {
            const blocked = requireMember(state, ctx.sessionID, args.channel)
            if (blocked) return blocked
            return pauseChannel(state, { channel: args.channel, session_id: ctx.sessionID })
          },
          (r) => r.ok,
        )
        return JSON.stringify(result)
      },
    }),

    opencomms_resume: tool({
      description: "Resume a paused channel. Pending messages are delivered to idle members again.",
      args: {
        channel: tool.schema.string().describe("Channel name (case-insensitive)."),
      },
      async execute(args, ctx: ToolContext) {
        const result = await withLockedState(
          (state) => {
            const blocked = requireMember(state, ctx.sessionID, args.channel)
            if (blocked) return blocked
            return resumeChannel(state, { channel: args.channel, session_id: ctx.sessionID })
          },
          (r) => r.ok,
        )
        return JSON.stringify(result)
      },
    }),

    opencomms_disconnect: tool({
      description:
        "Disconnect the current session from a channel. The channel remains for other members, or is removed if empty. No OpenCode sessions are ever deleted.",
      args: {
        channel: tool.schema.string().describe("Channel name (case-insensitive)."),
      },
      async execute(args, ctx: ToolContext) {
        const result = await withLockedState(
          (state) => {
            const blocked = requireMember(state, ctx.sessionID, args.channel)
            if (blocked) return blocked
            return disconnectChannel(state, { channel: args.channel, session_id: ctx.sessionID })
          },
          (r) => r.ok,
        )
        return JSON.stringify(result)
      },
    }),

    opencomms_kick: tool({
      description:
        "Remove ANOTHER member from a channel. Only the channel coordinator (the first current member), not any particular role name, may do this. Kicking only severs the channel link — the kicked OpenCode session keeps running; it just stops receiving this channel's traffic and gets clean 'not a member' errors. Remaining members are notified with a system message. The channel survives even with one member and can be rejoined.",
      args: {
        channel: tool.schema.string().describe("Channel name (case-insensitive)."),
        target_session_id: tool.schema.string().optional().nullable().describe("Session id of the member to remove."),
        target_role: tool.schema
          .string()
          .optional()
          .nullable()
          .describe("Role label of the member to remove (alternative to target_session_id)."),
      },
      async execute(args, ctx: ToolContext) {
        let notifyRecipients: string[] = []
        const result = await withLockedState(
          (state) => {
            const blocked = requireMember(state, ctx.sessionID, args.channel)
            if (blocked) return blocked
            const kickResult = kickChannel(state, {
              channel: args.channel,
              session_id: ctx.sessionID,
              target_session_id: args.target_session_id ?? null,
              target_role: args.target_role ?? null,
            })
            if (kickResult.ok) {
              notifyRecipients = (
                (kickResult.data as { remaining_session_ids?: string[] } | undefined)?.remaining_session_ids ?? []
              ).slice()
            }
            return kickResult
          },
          (r) => r.ok,
        )
        for (const rid of notifyRecipients) delivery.notifyRecipient(rid)
        return JSON.stringify(result)
      },
    }),

    opencomms_timer: tool({
      description:
        "Manage the chess-clock timer for a channel. Tracks cumulative active time PER MEMBER. Use 'status' to read elapsed time and check a hard limit. The timer auto-switches on send (sender stops, primary recipient starts), but can also be manually started, stopped, switched, reset, or given a limit via set_limit/clear_limit.",
      args: {
        channel: tool.schema.string().describe("Channel name (case-insensitive)."),
        action: tool.schema.string().describe("start | stop | switch | reset | status | set_limit | clear_limit"),
        limit_ms: tool.schema.number().optional().nullable().describe("For set_limit: the hard cap in milliseconds."),
        to: tool.schema
          .string()
          .optional()
          .nullable()
          .describe("For set_limit/switch on multi-member channels: target member by session id or role label."),
      },
      async execute(args, ctx: ToolContext) {
        const result = await withLockedState(
          (state) => {
            const blocked = requireMember(state, ctx.sessionID, args.channel)
            if (blocked) return blocked
            return timerAction(state, {
              channel: args.channel,
              session_id: ctx.sessionID,
              action: args.action as TimerInput["action"],
              limit_ms: args.limit_ms ?? null,
              to: args.to ?? null,
            })
          },
          (r) => r.ok,
        )
        return JSON.stringify(result)
      },
    }),

    opencomms_save_session: tool({
      description:
        "SAVE the current session (archival, NOT deletion): stops autonomous activity, preserves an ARCHIVE (description, summary, final roster, role prompts, full message history) and removes the session from live state. Pass a short structured `summary` of decisions/completed work/known issues for future agents. Resume later with opencomms_resume_session (creates a NEW session linked to this archive).",
      args: {
        channel: tool.schema.string().describe("Channel name (case-insensitive)."),
        summary: tool.schema
          .string()
          .optional()
          .describe(
            "Structured summary for future agents: purpose, decisions, completed work, known issues (<= 2000 chars).",
          ),
      },
      async execute(args, ctx: ToolContext) {
        // Phase A (locked): build + persist the archive, then purge live state.
        const result = await store.withLock(() => {
          const state = load()
          const blocked = requireMember(state, ctx.sessionID, args.channel)
          if (blocked) return blocked
          const built = buildSessionArchive(state, {
            channel: args.channel,
            session_id: ctx.sessionID,
            summary: args.summary ?? null,
          })
          if (!built.ok) return built
          const inputs = (built.data as { archive_inputs: Record<string, unknown> }).archive_inputs
          const archive = archives.fromChannel(
            inputs as never,
            inputs["messages"] as never,
            (inputs["saved_by"] as string | null) ?? null,
            (inputs["saved_by_role"] as string | null) ?? null,
            (inputs["summary"] as string | null) ?? null,
          )
          if (!archive.summary)
            archive.summary = `Session "${archive.name}" archived. ${archive.description ?? "No description recorded."}`
          archives.save(archive)
          commitSessionSave(state, archive.channel_id)
          store.save(state)
          return {
            ok: true,
            message: `Session "${archive.name}" SAVED. Autonomous activity stopped; archive written (id ${archive.channel_id}). Resume with opencomms_resume_session.`,
            data: {
              archive_id: archive.channel_id,
              message_count: archive.message_count,
              summary: archive.summary,
            },
          } satisfies ToolResult
        })
        return JSON.stringify(result)
      },
    }),

    opencomms_resume_session: tool({
      description:
        "Resume a SAVED session as a NEW active session: the archive stays intact, the new session is linked to it (parent_channel_id), and joiners receive the compact archived context. Requires membership in the archived session. Agents then join the new session normally.",
      args: {
        channel: tool.schema.string().describe("Saved session name (or archive id)."),
        new_name: tool.schema
          .string()
          .optional()
          .describe("Name for the new session (default: original, suffixed -r2.. when taken)."),
      },
      async execute(args, ctx: ToolContext) {
        let result: ToolResult | null = null
        await store.withLock(() => {
          const state = load()
          const byName = archives.findByName(args.channel)
          const archive = byName ?? archives.get(args.channel)
          if (!archive) {
            result = { ok: false, message: `No saved session matches "${args.channel}".` }
            return
          }
          if (!archive.members.some((m) => linkedEndpoint(m, ctx.sessionID))) {
            result = {
              ok: false,
              message: `Only archived members may resume "${archive.name}" (you are not in the archived roster). Ask an archived member or the operator (opencomms session resume via CLI).`,
            }
            return
          }
          result = resumeSession(state, {
            archive,
            new_name: args.new_name ?? null,
            project_id: projectId,
            worktree: worktreePath,
          })
          if (result.ok) store.save(state)
        })
        return JSON.stringify(result)
      },
    }),

    opencomms_delete_session: tool({
      description:
        "DELETE a session permanently (destructive: live state AND archive; no future context). Active sessions require membership; saved sessions are operator-managed via the CLI. Requires confirm=true.",
      args: {
        channel: tool.schema.string().describe("Session name (or archive id for saved sessions via CLI only)."),
        confirm: tool.schema.boolean().describe("Must be true — deletion is permanent."),
      },
      async execute(args, ctx: ToolContext) {
        const result = await store.withLock(() => {
          const state = load()
          const blocked = requireMember(state, ctx.sessionID, args.channel)
          if (blocked) return blocked
          const decided = deleteSession(state, {
            channel: args.channel,
            session_id: ctx.sessionID,
            confirm: args.confirm === true,
          })
          if (!decided.ok) return decided
          const { phase, channel_id } = decided.data as { phase: string; channel_id: string }
          if (phase !== "live") return { ok: false, message: "Only the local operator may delete a saved archive." }
          commitSessionSave(state, channel_id)
          store.save(state)
          return { ok: true, message: "Live session deleted." }
        })
        return JSON.stringify(result)
      },
    }),

    opencomms_archive: tool({
      description:
        "Read SAVED session archives (queries, never auto-dumps): mode=list shows all archives; mode=summary gives the COMPACT context (purpose/summary/roster); mode=messages returns the archived message history (bounded). Archives are readable by archived members; operators use the opencomms CLI.",
      args: {
        channel: tool.schema
          .string()
          .optional()
          .describe("Session name or archive id (required for summary/messages)."),
        mode: tool.schema.string().optional().describe("list (default) | summary | messages"),
        limit: tool.schema.number().optional().describe("Max messages for mode=messages (default 50, max 500)."),
      },
      async execute(args, ctx: ToolContext) {
        const mode = args.mode ?? "list"
        if (mode === "list") {
          const all = archives
            .list(ctx.sessionID)
            .filter((item) => archives.get(item.channel_id)?.members.some((m) => linkedEndpoint(m, ctx.sessionID)))
          return JSON.stringify({
            ok: true,
            message: `${all.length} archived session(s).`,
            data: { archives: all },
          })
        }
        const byName = archives.findByName(args.channel ?? "")
        const archive = byName ?? archives.get(args.channel ?? "")
        if (!archive) return JSON.stringify({ ok: false, message: `No saved session matches "${args.channel ?? ""}".` })
        if (!archive.members.some((m) => linkedEndpoint(m, ctx.sessionID))) {
          return JSON.stringify({
            ok: false,
            message: `Only archived members may read "${archive.name}" (you are not in the archived roster).`,
          })
        }
        if (mode === "summary") {
          return JSON.stringify({
            ok: true,
            message: `Compact archived context for "${archive.name}".`,
            data: { compact_context: buildArchiveContext(archive, archive.name), archive_id: archive.channel_id },
          })
        }
        const limit = args.limit && args.limit > 0 ? Math.min(args.limit, 500) : 50
        const messages = [...archive.messages].sort((a, b) => b.timestamp - a.timestamp).slice(0, limit)
        return JSON.stringify({
          ok: true,
          message: `${messages.length} of ${archive.message_count} archived messages (newest first).`,
          data: {
            messages: messages.map((m) => ({
              message_id: m.message_id,
              sender_role: m.sender_role,
              recipient_role: m.recipient_role,
              message_type: m.message_type,
              content: m.content,
              timestamp: m.timestamp,
              reply_to: m.reply_to,
              hop_count: m.hop_count,
              delivery_status: m.delivery_status,
            })),
          },
        })
      },
    }),
  }

  return {
    tool: tools,

    "experimental.chat.system.transform": async (input, output) => {
      if (!input.sessionID || disposed) return
      recovering.delete(input.sessionID)
      const routes = visibleRoutes(load(), input.sessionID)
      if (!routes.length) return
      delivery.markBusy(input.sessionID)
      for (const { channel, member } of routes) {
        output.system.push(buildRolePrompt(member.role, member.role_prompt, channel.name))
      }
    },

    event: async ({ event }) => {
      if (disposed) return
      const e = event as Event
      if (e.type === "server.instance.disposed") {
        if (canonical(e.properties.directory) !== canonical(directory)) return
        disposed = true
        recovering.clear()
        registering.clear()
        delivery.dispose()
        return
      }
      if (e.type === "session.deleted") {
        const info = e.properties.info
        if (info.projectID !== projectId || !info.directory || canonical(info.directory) !== canonical(directory))
          return
        const sessionId = info.id
        recovering.delete(sessionId)
        registering.delete(sessionId)
        delivery.forget(sessionId)
        const retired = new Set(linkedRoutes(load(), sessionId, scope).map((route) => route.fingerprint))
        if (!retired.size) return
        await store.withLock(() => {
          const state = load()
          const matches = linkedRoutes(state, sessionId, scope).filter((route) => retired.has(route.fingerprint))
          if (!matches.length) return
          // A concurrent rejoin must not be marked stale by the older deletion.
          const channels = Object.fromEntries(matches.map(({ channel }) => [channel.name, channel]))
          markStale({ ...state, channels }, sessionId)
          store.save(state)
        })
        return
      }
      if (e.type !== "session.idle" && e.type !== "session.status") return
      const sessionId = e.properties.sessionID
      recovering.delete(sessionId)
      const current = load()
      const routes = linkedRoutes(current, sessionId, scope)
      if (!routes.length) return delivery.forget(sessionId)
      if (e.type === "session.status" && e.properties.status.type !== "idle") {
        delivery.markBusy(sessionId)
        return
      }
      // An idle event is an opportunity for this exact set of memberships.
      // Keep watchers inactive until a stale native identity is verified.
      if (routes.some(({ member }) => member.stale)) {
        delivery.forget(sessionId)
        const token = Symbol()
        recovering.set(sessionId, token)
        try {
          // A second controller can record another deletion of an already
          // stale session without changing stale_at. Reject any intervening
          // document replacement and wait for the next idle event.
          const version = documentRevision(store.file)
          const prior = new Map(routes.map(({ fingerprint, member }) => [fingerprint, member]))
          if (await requireRootSession(sessionId)) return
          const verified = await store.withLock(() => {
            if (recovering.get(sessionId) !== token || documentRevision(store.file) !== version) return false
            const state = load()
            const fresh = linkedRoutes(state, sessionId, scope)
            if (
              fresh.length !== prior.size ||
              !fresh.every(({ fingerprint, member }) => {
                const previous = prior.get(fingerprint)
                return previous && previous.stale === member.stale && previous.stale_at === member.stale_at
              })
            )
              return false
            const channels = Object.fromEntries(fresh.map(({ channel }) => [channel.name, channel]))
            clearStale({ ...state, channels }, sessionId)
            store.save(state)
            delivery.markIdle(sessionId, state)
            return true
          })
          if (!verified) return
        } finally {
          if (recovering.get(sessionId) === token) recovering.delete(sessionId)
        }
      } else delivery.markIdle(sessionId, current)
      await delivery.deliverPending(sessionId)
    },

    "command.execute.before": async (input, output) => {
      if (input.command !== "OpenComms") return
      const sub = slashSub(input.arguments)
      const { params, rest } = extractSlashArgs(input.arguments)
      const channel = params["channel"]
      const snapshot = load()
      if (!["create", "join"].includes(sub) && !matchesHost(snapshot, input.sessionID, channel)) {
        output.parts.push({ type: "text", text: "OpenComms: Join a channel with this host session first." } as never)
        return
      }
      const roleRaw = params["as"]
      // Free-form prompt: recognized keys removed, then drop the leading
      // subcommand word; explicit RolePrompt wins when present.
      const remainder = rest.replace(/^\S+\s*/, "")
      const rolePrompt = params["roleprompt"] ?? remainder

      let result: { ok: boolean; message: string; data?: unknown }

      switch (sub) {
        case "create":
        case "join": {
          const isCreate = sub === "create"
          const usage = isCreate
            ? "Usage: /OpenComms Create Channel=<name> As=<role> [role instructions]"
            : "Usage: /OpenComms Join Channel=<name> As=<role> [role instructions]"
          const role = roleRaw ? normalizeRole(roleRaw) : null
          if (!role) {
            result = { ok: false, message: `${ROLE_RULES} ${usage}` }
            break
          }
          result = await registerRoot(input.sessionID, (state) =>
            isCreate
              ? createChannel(state, {
                  channel: channel ?? "",
                  role,
                  role_prompt: rolePrompt,
                  session_id: input.sessionID,
                  project_id: projectId,
                  worktree: worktreePath,
                  host: "opencode",
                  host_session_id: input.sessionID,
                })
              : joinChannel(state, {
                  channel: channel ?? "",
                  role,
                  role_prompt: rolePrompt,
                  session_id: input.sessionID,
                  project_id: projectId,
                  worktree: worktreePath,
                  host: "opencode",
                  host_session_id: input.sessionID,
                }),
          )
          break
        }
        case "status":
          result = hostStatus(snapshot, input.sessionID, channel)
          break
        case "pause":
        case "resume":
        case "disconnect":
        case "inbox": {
          result = await store.withLock(() => {
            const state = load()
            const blocked = requireMember(state, input.sessionID, channel)
            if (blocked) return blocked
            let r: ToolResult
            if (sub === "pause") r = pauseChannel(state, { channel: channel ?? "", session_id: input.sessionID })
            else if (sub === "resume") r = resumeChannel(state, { channel: channel ?? "", session_id: input.sessionID })
            else if (sub === "disconnect")
              r = disconnectChannel(state, { channel: channel ?? "", session_id: input.sessionID })
            else r = inbox(state, { channel: channel ?? "", session_id: input.sessionID })
            const shouldSave = r.ok && sub !== "inbox"
            if (shouldSave) store.save(state)
            return r
          })
          break
        }
        case "kick": {
          let notifyRecipients: string[] = []
          result = await store.withLock(() => {
            const state = load()
            const blocked = requireMember(state, input.sessionID, channel)
            if (blocked) return blocked
            const target = uniqueTarget(
              Object.values(state.channels).find((c) => c.name === channel?.toLowerCase())?.members ?? [],
              params.target ?? "",
            )
            const r = kickChannel(state, {
              channel: channel ?? "",
              session_id: input.sessionID,
              target_session_id: target?.session_id ?? null,
            })
            if (r.ok) {
              notifyRecipients = (
                (r.data as { remaining_session_ids?: string[] } | undefined)?.remaining_session_ids ?? []
              ).slice()
            }
            if (r.ok) store.save(state)
            return r
          })
          for (const rid of notifyRecipients) delivery.notifyRecipient(rid)
          break
        }
        case "history":
          result = history(snapshot, { channel: channel ?? "", session_id: input.sessionID })
          break
        case "updaterole": {
          result = await store.withLock(() => {
            const state = load()
            const blocked = requireMember(state, input.sessionID, channel)
            if (blocked) return blocked
            const r = updateRole(state, {
              channel: channel ?? "",
              session_id: input.sessionID,
              role_prompt: rolePrompt,
            })
            if (r.ok) store.save(state)
            return r
          })
          break
        }
        case "timer": {
          const action = (params["action"] ?? "status").toLowerCase() as TimerInput["action"]
          const limitMsRaw = params["limitms"]
          const toRaw = params["to"] ?? params["limitrole"] // legacy LimitRole alias
          result = await store.withLock(() => {
            const state = load()
            const blocked = requireMember(state, input.sessionID, channel)
            if (blocked) return blocked
            const r = timerAction(state, {
              channel: channel ?? "",
              session_id: input.sessionID,
              action,
              limit_ms: limitMsRaw !== undefined ? Number(limitMsRaw) : null,
              to: toRaw ?? null,
            })
            if (r.ok) store.save(state)
            return r
          })
          break
        }
        default:
          result = {
            ok: false,
            message:
              "Unknown /OpenComms subcommand. Supported: Create, Join, Status, Pause, Resume, Disconnect, Kick, UpdateRole, Inbox, History, Timer.",
          }
      }

      output.parts.push({
        type: "text",
        text: `OpenComms: ${result.message}`,
        id: `ocm_${Date.now()}`,
        sessionID: input.sessionID,
        messageID: input.sessionID,
      } as never)
    },
  }
}

export default OpenCommsPlugin
