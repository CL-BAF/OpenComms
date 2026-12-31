/** Lifecycle hooks serve the project that installed this runner. Hook input
 * identifies an existing native session. It never selects another project. */
import { realpathSync } from "node:fs"
import { isAbsoluteProjectPath, sameWorktree } from "../../core/project-path.js"
import { StateStore, recoverAbandonedDeliveries } from "../../core/store.js"
import { capturePullReceipt, settlePullReceipt, type PullReceipt } from "../../core/delivery-lease.js"
import { validNativeSession } from "../../core/identity.js"
import { readBoundedInput, writeFrame } from "../../core/transport.js"
import {
  matchesProjectPin,
  projectPinRegistry,
  pinnedMember,
  hostSessionId,
  invalidSessionEnvironment,
} from "../../mcp/identity.js"
import { clearStale, drainQueue, formatUntrustedMessage, markStale } from "../../core/engine.js"
import type { Member, State } from "../../core/types.js"

export interface ClaudeHookInput {
  session_id?: string
  cwd?: string
  hook_event_name?: string
  source?: string
  [key: string]: unknown
}
export interface ClaudeHookOutput {
  hookSpecificOutput?: { hookEventName: string; additionalContext?: string }
  systemMessage?: string
  suppressOutput?: boolean
}
type Receipt = { store: StateStore; staged: PullReceipt }
const receipts = new WeakMap<ClaudeHookOutput, Receipt | null>()

/** The receipt is deliberately absent from JSON and is consumed once. */
export async function flushHookOutput(
  output: ClaudeHookOutput,
  stream: NodeJS.WritableStream = process.stdout,
): Promise<void> {
  const receipt = receipts.get(output)
  if (receipt === null) return
  // Consume before awaiting the pipe, including a failed or partial write.
  if (receipt) receipts.set(output, null)
  let written = false
  try {
    await writeFrame(stream, JSON.stringify(output))
    written = true
  } finally {
    if (receipt) {
      const { store, staged } = receipt
      await store.withLock(() => {
        const state = store.load()
        const result = settlePullReceipt(
          state,
          staged,
          written,
          "Hook output interrupted. Verify the receiving host before replay.",
        )
        if (result.changed) store.save(state)
      })
    }
  }
}

function locateMember(
  state: State,
  dir: string,
  host: string,
  native: string,
  canBind: boolean,
): { id: string; rows: Member[]; changed: boolean } | { guidance?: string } {
  const envPin = process.env.OPENCOMMS_MEMBER_ID
  const explicit = pinnedMember()?.member_id
  const invalid = "OpenComms could not verify this session. Check the project pin and native session ID."
  if (envPin !== undefined && !explicit) return { guidance: invalid }
  const all = Object.values(state.channels)
  const entries = all.flatMap((c) => c.members)
  const bound = [
    ...new Set(entries.filter((m) => m.host === host && m.host_session_id === native).map((m) => m.session_id)),
  ]
  if (bound.length > 1 || (bound.length === 1 && explicit && explicit !== bound[0])) return { guidance: invalid }
  let id = bound[0]
  if (!id && canBind) {
    let registry
    try {
      registry = projectPinRegistry(dir)
    } catch {
      return { guidance: invalid }
    }
    const pins = registry.pins.filter((p) => p.host === host)
    const legacy = registry.legacy
    if (legacy && (!legacy.host || legacy.host === host) && !pins.some((p) => p.member_id === legacy.member_id))
      pins.push(legacy)
    const candidates = pins.filter(
      (pin) =>
        (!explicit || pin.member_id === explicit) &&
        (!pin.host_session_id || pin.host_session_id === native) &&
        entries.some((m) => m.host === host && m.session_id === pin.member_id && !m.host_session_id),
    )
    const exact = candidates.filter((p) => p.host_session_id === native)
    const ids = exact.length ? exact : candidates
    if (ids.length > 1)
      return { guidance: "OpenComms member binding is ambiguous. Register this session with an explicit member ID." }
    id = ids[0]?.member_id
    if (!id && entries.some((m) => m.host === host && m.stale && pins.some((p) => p.member_id === m.session_id)))
      return {
        guidance:
          "A stale pin is bound to another native session. Resume the original session or have the operator explicitly rebind it.",
      }
  }
  if (!id) return {}
  if (!matchesProjectPin(dir, id, host, native)) return { guidance: invalid }
  const rows = entries.filter((m) => m.session_id === id)
  if (
    !rows.length ||
    rows.some(
      (m) =>
        m.host !== host ||
        m.surface !== "mcp" ||
        (!["pull", "spawn_push"].includes(m.delivery_mode) &&
          !(host === "claude-code" && m.delivery_mode === "push" && m.host_session_id === native)) ||
        (m.host_session_id && m.host_session_id !== native),
    ) ||
    all.some((c) => c.members.some((m) => m.session_id === id) && !sameWorktree(dir, c.worktree))
  )
    return { guidance: invalid }
  const changed = rows.some((m) => !m.host_session_id)
  if (changed && !canBind) return { guidance: invalid }
  for (const row of rows) row.host_session_id = native
  return { id, rows, changed }
}

export async function hookFromInput(
  input: ClaudeHookInput,
  host: string,
  projectDir = process.cwd(),
): Promise<ClaudeHookOutput> {
  if (
    !input ||
    typeof input !== "object" ||
    !validNativeSession(input.session_id) ||
    invalidSessionEnvironment(host) ||
    input.agent_id ||
    input.agent_type ||
    !isAbsoluteProjectPath(projectDir) ||
    !isAbsoluteProjectPath(input.cwd)
  )
    return {}
  const event = input.hook_event_name
  const native = input.session_id
  const expected = hostSessionId(host)
  if (expected && native !== expected) return {}
  if (host === "claude-code") {
    if (!["SessionStart", "UserPromptSubmit", "Stop", "SessionEnd"].includes(event ?? "")) return {}
    if (event === "Stop" && input.stop_hook_active === true) return {}
  } else if (host !== "gemini-cli" || !["SessionStart", "BeforeAgent", "SessionEnd"].includes(event ?? "")) return {}
  try {
    const dir = realpathSync.native(projectDir)
    if (!sameWorktree(dir, realpathSync.native(input.cwd))) return {}
    if (
      host === "claude-code" &&
      process.env.CLAUDE_PROJECT_DIR !== undefined &&
      (!isAbsoluteProjectPath(process.env.CLAUDE_PROJECT_DIR) ||
        !sameWorktree(dir, realpathSync.native(process.env.CLAUDE_PROJECT_DIR)))
    )
      return {}
    const store = new StateStore(dir)
    return await store.withLock(() => {
      const state = store.load()
      if (state.recovery_required)
        return { systemMessage: "OpenComms storage needs recovery. Check local diagnostics." }
      const match = locateMember(state, dir, host, native, event === "SessionStart")
      if (!("id" in match)) return match.guidance ? { systemMessage: match.guidance } : {}
      const { id, rows } = match
      if (event === "SessionEnd") {
        markStale(state, id)
        store.save(state)
        return {}
      }
      // A late Stop or prompt following SessionEnd cannot reactivate a dead binding.
      const stale = rows.some((m) => m.stale)
      if (stale && event !== "SessionStart") return {}
      if (stale) clearStale(state, id)
      const recovered = recoverAbandonedDeliveries(state)
      const before = state.queues[id]?.length ?? 0
      const names = new Map(Object.values(state.channels).map((c) => [c.id, c.name]))
      // A hook boundary must not race the receiver for a push channel or
      // accidentally turn a wake into an unrelated pull receipt.
      const pushed = new Set(
        Object.values(state.channels)
          .filter((c) => c.members.some((m) => m.session_id === id && m.delivery_mode === "push"))
          .map((c) => c.id),
      )
      const parts: string[] = []
      let bytes = 0
      let oversized = false
      const drained = drainQueue(state, id, {
        limit: 20,
        canDeliver: (msg) => {
          if (pushed.has(msg.channel_id)) return false
          const frame = formatUntrustedMessage(msg, names.get(msg.channel_id)!)
          // Reserve space for framing. Large messages stay available via explicit MCP pull.
          const cost = Buffer.byteLength(JSON.stringify(frame)) + 16
          if (bytes + cost > 48 * 1024) {
            oversized = true
            return false
          }
          bytes += cost
          return true
        },
      })
      const staged = drained.length ? capturePullReceipt(state, id, drained) : undefined
      if (recovered.length || match.changed || stale || staged || before !== (state.queues[id]?.length ?? 0))
        store.save(state)
      if (!staged)
        return oversized ? { systemMessage: "OpenComms has a large message. Use opencomms_pull for the channel." } : {}
      for (const msg of drained) parts.push(formatUntrustedMessage(msg, names.get(msg.channel_id)!))
      const output: ClaudeHookOutput = {
        hookSpecificOutput: { hookEventName: event!, additionalContext: parts.join("\n\n---\n\n") },
      }
      receipts.set(output, { store, staged })
      return output
    })
  } catch {
    return { systemMessage: "OpenComms could not access the project or verify its session. Inspect local diagnostics." }
  }
}

async function fromStdin(event: string | undefined, dir?: string): Promise<ClaudeHookOutput> {
  try {
    const input = (await readBoundedInput(process.stdin)) as ClaudeHookInput
    if (event && input.hook_event_name && event !== input.hook_event_name) return {}
    return hookFromInput(
      event ? { ...input, hook_event_name: event } : input,
      "claude-code",
      dir ?? process.env.CLAUDE_PROJECT_DIR ?? process.cwd(),
    )
  } catch {
    return {}
  }
}
export const hookAutomatic = (dir?: string) => fromStdin(undefined, dir)
export const hookSessionStart = (dir?: string) => fromStdin("SessionStart", dir)
export const hookUserPromptSubmit = (dir?: string) => fromStdin("UserPromptSubmit", dir)
export const hookStop = (dir?: string) => fromStdin("Stop", dir)
export const hookSessionEnd = (dir?: string) => fromStdin("SessionEnd", dir)
