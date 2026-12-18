/** Installation binds a member to a project. It never creates a provider session.
 * Explicit rebinding requires the exact old identity and an inactive member. */
import { randomBytes } from "node:crypto"
import { join, resolve } from "node:path"
import { sameWorktree } from "../core/project-path.js"
import { StateStore } from "../core/store.js"
import { withProjectLockSync } from "../core/project-lock.js"
import { normalizeRole } from "../core/engine.js"
import { safeKey, validNativeSession } from "../core/identity.js"
import {
  isValidMemberId,
  projectPinRegistry,
  reservedByAnother,
  hasNativeMcpIdentity,
  loadMemberPin,
  pinPayload,
} from "../mcp/identity.js"
import { prepareClaudePin } from "../adapters/claude-code/config.js"
import { prepareCodexPin } from "../adapters/codex/install.js"
import { prepareGeminiPin } from "./adapters/gemini-cli.js"
import { isMcpProfileHost, prepareProfileBundle } from "./mcp-profiles.js"
import { applyProjectChanges, readProjectFile, type ProjectFileChange } from "./owned-files.js"
import { type PinConfigPlan } from "./shared-artifacts.js"

export interface MemberRegistration {
  host: string
  memberId?: string
  role?: string
  nativeSessionId?: string
  previousSessionId?: string
  confirm?: boolean
  /** Explicitly stage the self-contained server used by manual stdio profiles. */
  withMcp?: boolean
}
export type MemberRegistrationResult =
  | { ok: true; memberId: string; pinFile: string; config: PinConfigPlan["status"]; binding: "bound" | "unbound" }
  | { ok: false; reason: string }
function rejected(reason: string): MemberRegistrationResult {
  return { ok: false, reason }
}

export function registerProjectMember(projectDir: string, opts: MemberRegistration): MemberRegistrationResult {
  const target = resolve(projectDir)
  const { nativeSessionId: native, host } = opts
  if (!safeKey(host) || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(host)) return rejected("Provide a valid host identifier.")
  if (opts.withMcp === true && !isMcpProfileHost(host))
    return rejected("--with-mcp is only available for manual profile hosts. See opencomms mcp-profile in help.")
  if (opts.role !== undefined && !normalizeRole(opts.role))
    return rejected("Invalid role. Use a 1–32 character label beginning with a letter.")
  if (opts.memberId !== undefined && !isValidMemberId(opts.memberId))
    return rejected(
      "Invalid member id. Use 1–64 letters, digits, dash or underscore with an alphanumeric first character.",
    )
  if (native !== undefined && !hasNativeMcpIdentity(host))
    return rejected(
      "This host cannot report its native session to MCP. Register a member without --session. Hook identity remains separate.",
    )
  if (native !== undefined && !validNativeSession(native)) return rejected("Invalid native session ID.")
  if (opts.previousSessionId !== undefined && (!native || !opts.memberId || opts.confirm !== true))
    return rejected("Changing a binding requires --id, --session, --previous-session and --confirm.")
  try {
    const store = new StateStore(target)
    return withProjectLockSync(store.dir, () => {
      const state = store.load()
      if (state.recovery_required) return rejected("Restore a verified state backup before registering a member.")
      const registry = projectPinRegistry(target)
      const { pins, legacy } = registry
      if (!opts.memberId && (pins.some((p) => p.host === host) || (legacy && (!legacy.host || legacy.host === host))))
        return rejected(
          "A pin already exists for this host. Pass --id <member> to select an existing or additional member.",
        )
      const memberId = opts.memberId ?? "sess_" + randomBytes(12).toString("hex")
      if (
        [...pins, legacy].some(
          (p) => p && p.member_id !== memberId && p.member_id.toLowerCase() === memberId.toLowerCase(),
        )
      )
        return rejected("This member ID differs only in case from another pin. Use its exact spelling.")
      const relative = ".opencomms/pins/" + memberId + ".json"
      const before = readProjectFile(target, relative)
      const prior = loadMemberPin(target, memberId)
      if (
        (before !== null && (!prior || prior.host !== host)) ||
        (legacy?.member_id === memberId && legacy.host && legacy.host !== host)
      )
        return rejected("This pin belongs to a different host or is invalid. Inspect it before registration.")
      const channels = Object.values(state.channels)
      const all = channels.flatMap((c) => c.members)
      const rows = all.filter((m) => m.session_id === memberId)
      if (
        rows.some((m) => m.host !== host || m.surface === "api") ||
        channels.some((c) => c.members.some((m) => m.session_id === memberId) && !sameWorktree(target, c.worktree))
      )
        return rejected("The member ID is already used by another host, managed agent or worktree.")
      const existing = new Set(
        [
          prior?.host_session_id,
          !prior && legacy?.member_id === memberId ? legacy.host_session_id : undefined,
          ...rows.map((m) => m.host_session_id),
        ].filter((v): v is string => !!v),
      )
      if (existing.size > 1)
        return rejected("Conflicting native session IDs. Inspect every membership before changing this pin.")
      const old = hasNativeMcpIdentity(host) ? [...existing][0] : undefined
      const intended = native ?? old
      if (
        intended &&
        (all.some((m) => m.host === host && m.session_id !== memberId && m.host_session_id === intended) ||
          reservedByAnother(registry, memberId, host, intended))
      )
        return rejected("This native session already has an OpenComms member.")
      if (
        !hasNativeMcpIdentity(host) &&
        (prior?.host_session_id || (legacy?.member_id === memberId && legacy.host_session_id))
      )
        return rejected(
          "An existing native pin cannot be verified by this MCP host. Inspect it before changing the registration.",
        )
      if (opts.previousSessionId !== undefined && opts.previousSessionId !== old)
        return rejected("The previous session does not match this member's current binding.")
      if (native && old && old !== native) {
        if (opts.previousSessionId !== old || opts.confirm !== true || rows.some((m) => !m.stale))
          return rejected(
            "Existing session binding preserved. Only a stale member can be explicitly rebound with its exact previous ID and confirmation.",
          )
        if (
          Object.values(state.messages).some(
            (m) =>
              m.recipient_session_id === memberId && ["pending", "in_flight", "uncertain"].includes(m.delivery_status),
          )
        )
          return rejected(
            "Resolve delivery to the prior session before changing the binding. Drain pending mail there or explicitly remove the stale membership.",
          )
      }
      const plan: PinConfigPlan =
        host === "claude-code"
          ? prepareClaudePin(target, memberId, opts.role)
          : host === "codex"
            ? prepareCodexPin(target, memberId, opts.role)
            : host === "gemini-cli"
              ? prepareGeminiPin(target, memberId, opts.role)
              : { status: "absent" }
      const changes: ProjectFileChange[] = [
        // The same project lock and rollback cover the server, receipt and pin.
        ...(opts.withMcp === true ? prepareProfileBundle(target).installChanges() : []),
        {
          path: relative,
          before,
          after:
            before && prior?.host_session_id === (native ?? old)
              ? before
              : pinPayload(target, memberId, host, native ?? old),
        },
      ]
      if (plan.status === "ready") changes.push(plan.change)
      const changed = applyProjectChanges(target, changes)
      if (native && rows.length) {
        try {
          for (const m of rows) {
            m.host_session_id = native
            m.stale = false
            m.stale_at = null
          }
          store.save(state)
        } catch (error) {
          const conflicts: string[] = []
          for (const change of changes.slice().reverse()) {
            if (!changed.includes(change.path)) continue
            try {
              applyProjectChanges(target, [{ path: change.path, before: change.after, after: change.before }])
            } catch {
              conflicts.push(change.path)
            }
          }
          if (conflicts.length)
            throw new Error(
              "Binding failed. Other edits were preserved. Inspect these files before retrying — " +
                conflicts.join(", "),
            )
          throw error
        }
      }
      return {
        ok: true,
        memberId,
        pinFile: join(target, relative),
        config: plan.status,
        binding: native || old ? "bound" : "unbound",
      } as const
    })
  } catch (error) {
    return rejected((error as Error).message)
  }
}
