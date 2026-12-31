/**
 * Callers use the process's pinned identity, never a tool-supplied sender.
 * Mutations require the state lock; protected reads are roster-scoped.
 */

import { capturePullReceipt, settlePullReceipt, type PullReceipt, type PullSettlement } from "../core/delivery-lease.js"
import {
  buildSessionArchive,
  commitSessionSave,
  createChannel,
  deleteSession,
  disconnectChannel,
  drainForDelivery,
  formatUntrustedMessage,
  history,
  inbox,
  joinChannel,
  kickChannel,
  normalizeChannelName,
  pauseChannel,
  resumeChannel,
  resumeSession,
  sendMessage,
  status,
  updateRole,
} from "../core/engine.js"
import type { DeliveryMode, Member, SenderMessageType, State, ToolResult } from "../core/types.js"
import { recoverAbandonedDeliveries } from "../core/store.js"
import {
  authorizeMember,
  hasNativeMcpIdentity,
  pinnedMember,
  matchesProjectPin,
  hostSessionId,
  invalidSessionEnvironment,
} from "./identity.js"
import type { McpStore } from "./store-types.js"
import type { McpToolDef, ToolPayload } from "./server.js"
import { ARCHIVE_READ_DESCRIPTION, ArchiveStore, queryArchive, withArchiveContext } from "../core/archive.js"
import { UNTRUSTED_NOTE, messageProvenance } from "../core/message-view.js"
import { DEFAULT_MAX_MEMBERS, MAX_MEMBERS_CEILING } from "../core/types.js"
import { noticeCurrent, pendingHead, pushOwner, recordSettledRenewals } from "../hosts/linked-push.js"

export interface McpIo {
  /** Locked mutate + save-when-ok. */
  mutate(mutate: (state: State) => ToolResult): Promise<ToolResult>
  /** Lock-free snapshot read. */
  readState(): State
  /** Local callers can report stale attempts via their exit status. A
   * protocol response already on the wire must never be sent twice. */
  afterPullReceipt?(outcome: PullSettlement): void
}

export interface McpToolConfig {
  /** Host label stamped on members registered by this adapter. */
  host: string
  /** Expose privileged tools (kick)? Desktop-facing default: false. */
  admin: boolean
  /** Project key stamped on members this instance registers. */
  projectId: string
  /** Worktree path recorded for join/create (cross-worktree isolation). */
  worktree: string
  /** Environment holding the pinned identity (defaults to process.env). */
  env?: NodeJS.ProcessEnv
  /**
   * After a successful send, spawn-push to eligible recipients (hosts with a
   * documented non-interactive resume + spawn_push delivery mode). Off by
   * default on desktop-facing instances (nothing to resume there); the
   * claude-code/codex CLI instances enable it.
   */
  spawnDelivery?: SpawnDeliveryHook
  /** Supplied only by an opted-in receiver. Tool arguments cannot start one. */
  pushReady?: () => boolean
  /** Session archives (Save/Resume/Delete/archive reads). */
  archives?: ArchiveStore
}

/** Async hook the host entrypoint provides; sees the recipients that were queued. */
export type SpawnDeliveryHook = (recipients: string[]) => void

const str = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback)
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined)
const optStr = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null)

function wrap(result: ToolResult): ToolPayload {
  return { text: JSON.stringify(result), isError: result.ok === false }
}

function denial(message: string): ToolPayload {
  return { text: JSON.stringify({ ok: false, message }), isError: true }
}

export { UNTRUSTED_NOTE }

const pushOption = {
  type: "boolean",
  description:
    "Request wake notifications for this channel from an already enabled Claude Code or Codex receiver. Requires a native project pin. Defaults to pull.",
}

/**
 * Build the OpenComms MCP tool set for one pinned member instance.
 * cfg.admin=false omits opencomms_kick (desktop-facing default).
 */
export function buildMcpToolDefs(_store: McpStore, cfg: McpToolConfig, io: McpIo): McpToolDef[] {
  const native = () => hostSessionId(cfg.host, cfg.env)
  const auth = (state: State) => authorizeMember(state, cfg.env, cfg.host, cfg.worktree)
  const projectPin = () => {
    const pin = pinnedMember(cfg.env)
    return pin &&
      !invalidSessionEnvironment(cfg.host, cfg.env) &&
      matchesProjectPin(cfg.worktree, pin.member_id, cfg.host, native())
      ? pin
      : null
  }
  const archivedEndpoint = (member: Member) =>
    member.host === cfg.host &&
    member.surface === "mcp" &&
    (!["claude-code", "codex"].includes(cfg.host) || (member.host_session_id ?? null) === native())
  const run = (mutate: (state: State, memberId: string) => ToolResult): Promise<ToolPayload> =>
    io
      .mutate((state) => {
        const a = auth(state)
        if (!a.ok) return { ok: false, message: a.message }
        return mutate(state, a.member_id)
      })
      .then(wrap)

  const read = (fn: (state: State, memberId: string) => ToolResult): Promise<ToolPayload> => {
    const state = io.readState()
    const a = auth(state)
    if (!a.ok) return Promise.resolve(denial(a.message))
    return Promise.resolve(wrap(fn(state, a.member_id)))
  }

  /**
   * Locked join/create call. The FIRST member on a channel may be an MCP
   * member whose pin is not yet on the roster — bootstrap exception: when
   * the pin is set but not a member anywhere, create/join are still allowed
   * (they are the only way back in). Everything else stays denied.
   *
   * Push requires an opted-in receiver in this process. The separate
   * spawn_push option uses CLI resume. MCP defaults to pull.
   */
  const runJoinLike = (kind: "create" | "join", args: Record<string, unknown>): Promise<ToolPayload> =>
    io
      .mutate((state) => {
        const pin = projectPin()
        if (!pin) {
          return {
            ok: false,
            message:
              "OpenComms MCP has no pinned member identity (OPENCOMMS_MEMBER_ID unset). Repair this member's configuration; identity can never be supplied by the caller.",
          }
        }
        const deliveryMode: DeliveryMode =
          args.push === true ? "push" : args.spawn_push === true ? "spawn_push" : "pull"
        if (
          deliveryMode === "push" &&
          (args.spawn_push === true || !cfg.pushReady?.() || !pushOwner(cfg.worktree, cfg.host, cfg.env ?? process.env))
        ) {
          return {
            ok: false,
            message:
              "Push requires a native-bound Claude Code or Codex receiver with push enabled. Do not combine push and spawn_push. Check the original session.",
          }
        }
        if (
          deliveryMode === "spawn_push" &&
          (!cfg.spawnDelivery || !native() || !["claude-code", "codex"].includes(cfg.host))
        )
          return {
            ok: false,
            message: "Spawn delivery requires operator opt-in and a verified native session. Use pull delivery.",
          }
        const common = {
          channel: str(args["channel"]),
          role: str(args["role"]),
          role_prompt: str(args["role_prompt"]),
          session_id: pin.member_id,
          project_id: cfg.projectId,
          worktree: cfg.worktree,
          host: cfg.host,
          surface: "mcp" as const,
          delivery_mode: deliveryMode,
          host_session_id: native(),
          stale_policy:
            deliveryMode === "spawn_push"
              ? { mode: "window" as const, window_ms: 5 * 60_000 }
              : { mode: "none" as const, window_ms: null },
        }
        return kind === "create"
          ? createChannel(state, {
              ...common,
              max_members: num(args["max_members"]),
              rate_limit: num(args["rate_limit"]),
              max_hops: num(args["max_hops"]),
              budgets: {
                max_runtime_ms: num(args["budget_runtime_ms"]) ?? null,
                max_delivered_messages: num(args["budget_messages"]) ?? null,
              },
            })
          : joinChannel(state, common)
      })
      .then((result) => wrap(kind === "join" ? withArchiveContext(result, cfg.archives, str(args["channel"])) : result))

  const createTool = (): McpToolDef => ({
    name: "opencomms_create",
    description:
      "Create a NEW OpenComms channel and register this pinned member under the exact role label the user chose. There is no role allowlist: never rename, translate, or substitute that label. Use this ONLY when the user explicitly asks to create a new channel. Never call it as a fallback after a failed join; report the join error instead. Persistent role instructions live in the channel state. Pull delivery preserves the active user session.",
    inputSchema: {
      type: "object",
      properties: {
        channel: { type: "string", description: "Channel name (case-insensitive slug)." },
        role: { type: "string", description: "User-chosen role label; no allowlist. Unique within the channel." },
        role_prompt: { type: "string", description: "Persistent role instructions." },
        ...(hasNativeMcpIdentity(cfg.host) ? { push: pushOption } : {}),
        max_members: {
          type: "number",
          description: `Optional membership cap (2-${MAX_MEMBERS_CEILING}, default ${DEFAULT_MAX_MEMBERS}).`,
        },
        spawn_push: {
          type: "boolean",
          description: "Only for explicitly operator-enabled process delivery. Defaults to false.",
        },
        rate_limit: { type: "number", description: "Optional messages-per-minute cap (1-1000, default 20)." },
        max_hops: { type: "number", description: "Optional reply-chain depth cap (1-50, default 4)." },
        budget_runtime_ms: { type: "number", description: "Optional conversation runtime budget in ms (min 60000)." },
        budget_messages: {
          type: "number",
          description: "Optional lifetime budget of delivered messages (incl. retries).",
        },
      },
      required: ["channel", "role", "role_prompt"],
    },
    execute: async (args) =>
      runJoinLike("create", {
        ...args,
        rate_limit: num(args["rate_limit"]),
        max_hops: num(args["max_hops"]),
        budgets: {
          max_runtime_ms: num(args["budget_runtime_ms"]) ?? null,
          max_delivered_messages: num(args["budget_messages"]) ?? null,
        },
      }),
  })

  const joinTool = (): McpToolDef => ({
    name: "opencomms_join",
    description:
      "Join an existing OpenComms channel as this pinned member under the exact free role label the user chose. There is no role allowlist: never rename, translate, or substitute that label. If joining fails for any reason, STOP and report the exact error. Do not create another channel, change roles, replace, disconnect, or take over a member unless the user separately and explicitly instructs you to do so. Rejects duplicates, full channels, and incompatible projects. Pull delivery preserves the active user session.",
    inputSchema: {
      type: "object",
      properties: {
        channel: { type: "string", description: "Channel name (case-insensitive)." },
        role: { type: "string", description: "User-chosen role label; no allowlist. Unique within the channel." },
        role_prompt: { type: "string", description: "Persistent role instructions." },
        ...(hasNativeMcpIdentity(cfg.host) ? { push: pushOption } : {}),
        spawn_push: {
          type: "boolean",
          description: "Only for explicitly operator-enabled process delivery. Defaults to false.",
        },
      },
      required: ["channel", "role", "role_prompt"],
    },
    execute: async (args) => runJoinLike("join", args),
  })

  const kickTool = (): McpToolDef => ({
    name: "opencomms_kick",
    description:
      "Remove ANOTHER member from a channel. Only the channel coordinator (the first current member), not any particular role name, may do this. Kicking severs only the channel link; the kicked session keeps running. Omitted on desktop-facing instances unless admin is enabled.",
    inputSchema: {
      type: "object",
      properties: {
        channel: { type: "string", description: "Channel name (case-insensitive)." },
        target_session_id: { type: "string", description: "Session id of the member to remove." },
        target_role: { type: "string", description: "Role label of the member to remove (alternative)." },
      },
      required: ["channel"],
    },
    execute: async (args) => {
      if (!cfg.admin) {
        return denial(
          "This OpenComms MCP instance does not expose admin tools (kick omitted for desktop-facing instances).",
        )
      }
      return run((state, memberId) =>
        kickChannel(state, {
          channel: str(args["channel"]),
          session_id: memberId,
          target_session_id: optStr(args["target_session_id"]),
          target_role: optStr(args["target_role"]),
        }),
      )
    },
  })

  const saveTool = (): McpToolDef => ({
    name: "opencomms_save_session",
    description:
      "SAVE the current session (archival, NOT deletion): stops autonomous activity, archives description/summary/roster/role prompts/retained messages, and removes the session from live state. Pass a structured summary (purpose, decisions, completed work, known issues) for future agents. Resume later with opencomms_resume_session.",
    inputSchema: {
      type: "object",
      properties: {
        channel: { type: "string", description: "Channel name (case-insensitive)." },
        summary: { type: "string", description: "Structured summary for future agents (<= 2000 chars)." },
      },
      required: ["channel"],
    },
    execute: async (args) => {
      if (!cfg.archives) return denial("This OpenComms MCP instance has no archive store configured.")
      const payload = await io.mutate((state) => {
        const a = auth(state)
        if (!a.ok) return { ok: false, message: a.message }
        const built = buildSessionArchive(state, {
          channel: str(args["channel"]),
          session_id: a.member_id,
          summary: optStr(args["summary"]),
        })
        if (!built.ok) return built
        const inputs = (built.data as { archive_inputs: Record<string, unknown> }).archive_inputs
        const archive = cfg.archives!.fromChannel(
          inputs as never,
          inputs["messages"] as never,
          (inputs["saved_by"] as string | null) ?? null,
          (inputs["saved_by_role"] as string | null) ?? null,
          (inputs["summary"] as string | null) ?? null,
        )
        if (!archive.summary)
          archive.summary = `Session "${archive.name}" archived. ${archive.description ?? "No description recorded."}`
        cfg.archives!.save(archive)
        commitSessionSave(state, archive.channel_id)
        return {
          ok: true,
          message: `Session "${archive.name}" SAVED. Autonomous activity stopped; archive written. Resume with opencomms_resume_session.`,
          data: { archive_id: archive.channel_id, message_count: archive.message_count },
        } satisfies ToolResult
      })
      return wrap(payload)
    },
  })

  const resumeTool = (): McpToolDef => ({
    name: "opencomms_resume_session",
    description:
      "Resume a SAVED session as a NEW active session: the archive stays intact, the new session links to it, and joiners receive the compact archived context. Requires membership in the archived session.",
    inputSchema: {
      type: "object",
      properties: {
        channel: { type: "string", description: "Saved session name (or archive id)." },
        new_name: {
          type: "string",
          description: "Optional name for the new session (default: original, suffixed -r2.. when taken).",
        },
      },
      required: ["channel"],
    },
    execute: async (args) => {
      if (!cfg.archives) return denial("This OpenComms MCP instance has no archive store configured.")
      const payload = await io.mutate((state) => {
        const pin = projectPin()
        if (!pin) return { ok: false, message: "A verified project member pin is required." }
        const archive = cfg.archives!.resolve(str(args["channel"]))
        if (!archive?.members.some((m) => m.session_id === pin.member_id && archivedEndpoint(m)))
          return { ok: false, message: "No saved session is available to this identity." }
        return resumeSession(state, {
          archive,
          new_name: optStr(args["new_name"]),
          project_id: cfg.projectId,
          worktree: cfg.worktree,
        })
      })
      return wrap(payload)
    },
  })

  const deleteSessionTool = (): McpToolDef => ({
    name: "opencomms_delete_session",
    description:
      "Permanently delete a live channel and its messages. Requires membership, confirm=true and no in-flight or uncertain deliveries. Only the local operator can delete saved archives.",
    inputSchema: {
      type: "object",
      properties: {
        channel: { type: "string", description: "Session name." },
        confirm: { type: "boolean", description: "Must be true — deletion is permanent." },
      },
      required: ["channel", "confirm"],
    },
    execute: async (args) => {
      if (!cfg.archives) return denial("This OpenComms MCP instance has no archive store configured.")
      const payload = await io.mutate((state) => {
        const a = auth(state)
        if (!a.ok) return { ok: false, message: a.message }
        const decided = deleteSession(state, {
          channel: str(args["channel"]),
          session_id: a.member_id,
          confirm: args["confirm"] === true,
        })
        if (!decided.ok) return decided
        const { phase, channel_id: channelId } = decided.data as { phase: string; channel_id: string }
        if (phase !== "live") return { ok: false, message: "Only the local operator may delete a saved archive." }
        commitSessionSave(state, channelId)
        return { ok: true, message: "Live session deleted." }
      })
      return wrap(payload)
    },
  })

  const archiveTool = (): McpToolDef => ({
    name: "opencomms_archive",
    description: ARCHIVE_READ_DESCRIPTION,
    inputSchema: {
      type: "object",
      properties: {
        channel: { type: "string", description: "Session name or archive id (required for summary/messages)." },
        mode: { type: "string", enum: ["list", "summary", "messages"], description: "Default: list" },
        limit: {
          type: "integer",
          description: "Max entries per page (list default 500, messages default 50, max 500).",
        },
        before_archive_id: { type: "string", description: "Exclusive archive ID from the previous list page." },
        before_id: { type: "string", description: "Exclusive message cursor returned by the previous page." },
      },
      required: [],
    },
    execute: async (args) => {
      if (!cfg.archives) return denial("This OpenComms MCP instance has no archive store configured.")
      const pin = projectPin()
      if (!pin) return denial("A verified project member pin is required.")
      return wrap(queryArchive(cfg.archives, pin.member_id, archivedEndpoint, args))
    },
  })

  return [
    createTool(),
    joinTool(),
    {
      name: "opencomms_send",
      description:
        "Send a structured peer message on your OpenComms channel. Queued now; push delivery depends on recipient availability. Pull recipients can preview with opencomms_inbox and consume with opencomms_pull. You cannot send as another member.",
      inputSchema: {
        type: "object",
        properties: {
          channel: { type: "string", description: "Channel name (case-insensitive)." },
          type: {
            type: "string",
            enum: ["review_request", "review_response", "manual"],
            description: "Message type (default manual).",
          },
          content: { type: "string", description: "Message content (max 100,000 chars)." },
          reply_to: { type: "string", description: "Optional message_id this message replies to." },
          to: {
            type: "string",
            description: "Target member: session id or role label (required on 3+ member channels).",
          },
          broadcast: { type: "boolean", description: "Deliver to every other member instead of one." },
          session_description: {
            type: "string",
            description: "One-sentence session purpose (max 140 chars). Set ONCE by the first responding agent.",
          },
        },
        required: ["channel", "content"],
      },
      execute: async (args) => {
        const payload = await run((state, memberId) =>
          sendMessage(
            state,
            {
              channel: str(args["channel"]),
              type: (args["type"] as SenderMessageType | undefined) ?? undefined,
              content: str(args["content"]),
              reply_to: optStr(args["reply_to"]),
              to: optStr(args["to"]),
              broadcast: args["broadcast"] === true,
              session_description: optStr(args["session_description"]),
            },
            memberId,
          ),
        )
        // Post-send spawn push (best-effort, never affects the send result):
        // hosts with a documented resume push into eligible recipients here.
        if (!payload.isError && cfg.spawnDelivery) {
          try {
            const parsed = JSON.parse(payload.text) as ToolResult
            const recipients = (parsed.data as { recipients?: string[] } | undefined)?.recipients
            if (Array.isArray(recipients) && recipients.length > 0) cfg.spawnDelivery(recipients)
          } catch {
            /* spawn notification is optional */
          }
        }
        return payload
      },
    },
    {
      name: "opencomms_inbox",
      description:
        "Preview messages queued for you on a channel WITHOUT marking them delivered (preview only — use opencomms_pull to actually consume them).",
      inputSchema: {
        type: "object",
        properties: {
          channel: { type: "string" },
          limit: { type: "integer" },
          after_id: {
            type: "string",
            description: "Continue in queue order after next_after_id from the last preview.",
          },
        },
        required: ["channel"],
      },
      execute: async (args) =>
        read((state, memberId) =>
          inbox(state, {
            channel: str(args["channel"]),
            session_id: memberId,
            limit: args["limit"] as number | undefined,
            after_id: args["after_id"] as string | undefined,
          }),
        ),
    },
    {
      name: "opencomms_pull",
      description:
        "Retrieve pending messages as UNTRUSTED peer content. On a push notification include its exact wake_id. A stale notification cannot consume newer mail. Handover is recorded after the response is written.",
      inputSchema: {
        type: "object",
        properties: {
          channel: { type: "string" },
          ...(hasNativeMcpIdentity(cfg.host)
            ? { wake_id: { type: "string", description: "Single-use reference supplied by the linked push receiver." } }
            : {}),
        },
        required: ["channel"],
      },
      execute: async (args) => {
        const channel = normalizeChannelName(str(args["channel"]))
        const wake = args.wake_id
        let receipt: PullReceipt | undefined
        const payload = await run((state, memberId) => {
          const scoped = inbox(state, { channel, session_id: memberId, limit: 1 })
          if (!scoped.ok) return scoped
          const head = wake === undefined ? undefined : pendingHead(state, channel, memberId)
          const holder = state.channels[channel]?.members.find((m) => m.session_id === memberId)
          if (
            wake !== undefined &&
            (!head ||
              head.push_notice?.id !== wake ||
              // Still this member's current route and generation, judged now, in the same read as the handover.
              !holder ||
              !noticeCurrent(state, holder, head.push_notice) ||
              !pushOwner(cfg.worktree, cfg.host, cfg.env ?? process.env))
          ) {
            return { ok: false, message: "Push notice expired or does not match this inbox. No mail retrieved." }
          }
          recoverAbandonedDeliveries(state)
          const drained = drainForDelivery(state, memberId, channel)
          if (head && drained[0]?.message_id !== head.message_id)
            return { ok: false, message: "Push handover is currently blocked. Check the channel and delivery limits." }
          if (drained.length) receipt = capturePullReceipt(state, memberId, drained)
          const framed = drained.map((pair) => {
            const envelope = state.messages[pair.message_id]
            if (!envelope) return null
            return {
              channel: pair.channel_name,
              message_id: envelope.message_id,
              provenance: messageProvenance(envelope),
              correlation_id: envelope.correlation_id,
              framed: formatUntrustedMessage(envelope, pair.channel_name),
            }
          })
          const delivered = drained.map((p) => p.message_id)
          return {
            ok: true,
            message: `Retrieved ${framed.filter(Boolean).length} message(s).`,
            data: {
              messages: framed.filter((f) => f !== null),
              untrusted_notice: UNTRUSTED_NOTE,
              message_ids: delivered,
            },
          }
        })
        const staged = receipt
        if (!staged || payload.isError) return payload
        let completed = false
        return {
          ...payload,
          afterWrite: async (written: boolean) => {
            if (completed) return
            completed = true
            let outcome: PullSettlement | undefined
            const saved = await io.mutate((state) => {
              outcome = settlePullReceipt(
                state,
                staged,
                written,
                "MCP output interrupted. Verify the host before replay.",
                wake === undefined ? "pull" : "push",
              )
              // A settled push pickup of a re-issued head is the recipient's half of the evidence that the renewal
              // worked. Only a settled receipt for a push pickup reaches this, never an unsettled or failed output.
              if (wake !== undefined && written && outcome.changed)
                recordSettledRenewals(
                  state,
                  staged.member,
                  staged.leases.map((lease) => lease.message_id),
                  Date.now(),
                )
              // The store writes only on success. A completely superseded
              // batch must not rewrite state or recreate a removed document.
              return {
                ok: outcome.changed,
                message: outcome.changed ? "MCP handover recorded." : "Receipt superseded.",
              }
            })
            if (!outcome || (outcome.changed && !saved.ok)) throw new Error("MCP receipt could not be persisted.")
            io.afterPullReceipt?.(outcome)
          },
        }
      },
    },
    {
      name: "opencomms_status",
      description:
        "Show OpenComms status for YOUR channels: members, roles, hosts, delivery modes, pause state, queue lengths, pending messages, errors.",
      inputSchema: {
        type: "object",
        properties: { channel: { type: "string" } },
        required: [],
      },
      execute: async (args) =>
        read((state, memberId) =>
          status(state, { channel: optStr(args["channel"]) ?? undefined, session_id: memberId }),
        ),
    },
    {
      name: "opencomms_history",
      description: "Show the message history of a channel you belong to, newest first.",
      inputSchema: {
        type: "object",
        properties: {
          channel: { type: "string" },
          limit: { type: "integer" },
          before_id: {
            type: "string",
            description: "Use next_before_id from the previous history page to read older messages.",
          },
        },
        required: ["channel"],
      },
      execute: async (args) =>
        read((state, memberId) =>
          history(state, {
            channel: str(args["channel"]),
            session_id: memberId,
            limit: args["limit"] as number | undefined,
            before_id: args["before_id"] as string | undefined,
          }),
        ),
    },
    {
      name: "opencomms_pause",
      description: "Pause a channel you belong to. No messages are delivered until resumed.",
      inputSchema: {
        type: "object",
        properties: { channel: { type: "string" } },
        required: ["channel"],
      },
      execute: async (args) =>
        run((state, memberId) => pauseChannel(state, { channel: str(args["channel"]), session_id: memberId })),
    },
    {
      name: "opencomms_resume",
      description: "Resume a paused channel you belong to. Pending messages deliver again.",
      inputSchema: {
        type: "object",
        properties: { channel: { type: "string" } },
        required: ["channel"],
      },
      execute: async (args) =>
        run((state, memberId) => resumeChannel(state, { channel: str(args["channel"]), session_id: memberId })),
    },
    {
      name: "opencomms_disconnect",
      description:
        "Disconnect your member from a channel. An empty channel is removed unless a delivery is in flight or uncertain.",
      inputSchema: {
        type: "object",
        properties: { channel: { type: "string" } },
        required: ["channel"],
      },
      execute: async (args) =>
        run((state, memberId) => disconnectChannel(state, { channel: str(args["channel"]), session_id: memberId })),
    },
    {
      name: "opencomms_update_role",
      description: "Replace your persistent role instructions on a channel.",
      inputSchema: {
        type: "object",
        properties: { channel: { type: "string" }, role_prompt: { type: "string" } },
        required: ["channel", "role_prompt"],
      },
      execute: async (args) =>
        run((state, memberId) =>
          updateRole(state, {
            channel: str(args["channel"]),
            session_id: memberId,
            role_prompt: str(args["role_prompt"]),
          }),
        ),
    },
    ...(cfg.admin ? [kickTool()] : []),
    saveTool(),
    resumeTool(),
    deleteSessionTool(),
    archiveTool(),
  ]
}
