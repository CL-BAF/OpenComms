/** Installation binds a member to a project. It never creates a provider session.
 * Explicit rebinding requires the exact old identity and an inactive member. */
import { randomBytes } from "node:crypto"
import { join, resolve, relative as pathRelative } from "node:path"
import { StateStore } from "../core/store.js"
import { withProjectLockSync } from "../core/project-lock.js"
import { normalizeRole } from "../core/engine.js"
import { safeKey } from "../core/identity.js"
import { isValidMemberId, listMemberPins, loadMemberPin, loadProjectPin, pinPayload } from "../mcp/identity.js"
import { prepareClaudePin } from "../adapters/claude-code/config.js"
import { prepareCodexPin } from "../adapters/codex/install.js"
import { prepareGeminiPin } from "./adapters/gemini-cli.js"
import { applyProjectChanges, readProjectFile, type ProjectFileChange } from "./owned-files.js"
import { type PinConfigPlan } from "./shared-artifacts.js"

export interface MemberRegistration {
  host: string
  memberId?: string
  role?: string
  nativeSessionId?: string
  previousSessionId?: string
  confirm?: boolean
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
  if (opts.role !== undefined && !normalizeRole(opts.role))
    return rejected("Invalid role. Use a 1–32 character label beginning with a letter.")
  if (opts.memberId !== undefined && !isValidMemberId(opts.memberId))
    return rejected(
      "Invalid member id. Use 1–64 letters, digits, dash or underscore with an alphanumeric first character.",
    )
  if (native !== undefined && (!safeKey(native) || native.startsWith("-") || native.trim() !== native))
    return rejected("Invalid native session ID.")
  if (opts.previousSessionId !== undefined && (!native || !opts.memberId || opts.confirm !== true))
    return rejected("Changing a binding requires --id, --session, --previous-session and --confirm.")
  try {
    const store = new StateStore(target)
    return withProjectLockSync(store.dir, () => {
      const state = store.load()
      if (state.recovery_required) return rejected("Restore a verified state backup before registering a member.")
      const pins = listMemberPins(target)
      const legacy = loadProjectPin(target)
      if (!opts.memberId && (pins.some((p) => p.host === host) || (legacy && (!legacy.host || legacy.host === host))))
        return rejected(
          "A pin already exists for this host. Pass --id <member> to select an existing or additional member.",
        )
      const memberId = opts.memberId ?? "sess_" + randomBytes(12).toString("hex")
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
        channels.some(
          (c) => c.members.some((m) => m.session_id === memberId) && pathRelative(target, c.worktree) !== "",
        )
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
      const old = [...existing][0]
      if (
        native &&
        (all.some((m) => m.host === host && m.session_id !== memberId && m.host_session_id === native) ||
          pins.some((p) => p.host === host && p.member_id !== memberId && p.host_session_id === native))
      )
        return rejected("This native session already has an OpenComms member.")
      if (native && old && old !== native) {
        if (opts.previousSessionId !== old || opts.confirm !== true || rows.some((m) => !m.stale))
          return rejected(
            "Existing session binding preserved. Only a stale member can be explicitly rebound with its exact previous ID and confirmation.",
          )
        if (
          Object.values(state.messages).some(
            (m) => m.recipient_session_id === memberId && ["in_flight", "uncertain"].includes(m.delivery_status),
          )
        )
          return rejected("Resolve delivery to the prior session before changing the binding.")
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
          applyProjectChanges(
            target,
            changes
              .filter((c) => changed.includes(c.path))
              .reverse()
              .map((c) => ({ path: c.path, before: c.after, after: c.before })),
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
