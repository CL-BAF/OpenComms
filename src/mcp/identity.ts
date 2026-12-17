/** An MCP process serves a single explicit member. A pin is a project-local
 * routing constraint, not proof of provider authentication. */
import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { isMember } from "../core/engine.js"
import { safeKey, validMemberId } from "../core/identity.js"
import {
  checkPrivateDirectory,
  ensurePrivateDirectory,
  createPrivateFile,
  documentRevision,
} from "../core/atomic-file.js"
import { projectBinding } from "../core/document.js"
import type { State } from "../core/types.js"

export const OPENCOMMS_MEMBER_ID_ENV = "OPENCOMMS_MEMBER_ID"
export const OPENCOMMS_MEMBER_ROLE_ENV = "OPENCOMMS_MEMBER_ROLE"
export const OPENCOMMS_CHANNEL_ENV = "OPENCOMMS_CHANNEL"
export const MEMBER_PINS_DIR = "pins"
export const LEGACY_MEMBER_PIN_FILE = "member-pin.json"

export function isValidMemberId(memberId: string): boolean {
  return (
    validMemberId(memberId) &&
    /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(memberId) &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(memberId)
  )
}

export interface PinnedMember {
  member_id: string
  host?: string
  host_session_id?: string
  principal?: "operator" | "member"
}

export function pinnedMember(env: NodeJS.ProcessEnv = process.env): PinnedMember | null {
  const id = env[OPENCOMMS_MEMBER_ID_ENV]?.trim()
  return id && isValidMemberId(id) ? { member_id: id } : null
}

/** Only host-provided identifiers. Never accept a native ID from a peer's tool arguments. */
export function hostSessionId(host: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const id = host === "claude-code" ? env.CLAUDE_CODE_SESSION_ID : host === "codex" ? env.CODEX_THREAD_ID : undefined
  return safeKey(id) && id === id.trim() ? id : null
}

function pinsDir(projectDir: string) {
  return join(projectDir, ".opencomms", MEMBER_PINS_DIR)
}

export function pinPayload(projectDir: string, memberId: string, host: string, sessionId?: string): string {
  if (
    !isValidMemberId(memberId) ||
    !safeKey(host) ||
    !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(host) ||
    (sessionId !== undefined && !safeKey(sessionId))
  )
    throw new Error("Invalid member, host or session ID.")
  return (
    JSON.stringify(
      {
        member_id: memberId,
        host,
        host_session_id: sessionId,
        project_binding: projectBinding(projectDir),
        saved_at: Date.now(),
      },
      null,
      2,
    ) + "\n"
  )
}

export function saveMemberPin(projectDir: string, memberId: string, host: string): boolean {
  try {
    const payload = pinPayload(projectDir, memberId, host)
    ensurePrivateDirectory(join(projectDir, ".opencomms"))
    ensurePrivateDirectory(pinsDir(projectDir))
    const path = join(pinsDir(projectDir), memberId + ".json")
    return createPrivateFile(path, payload) || loadMemberPin(projectDir, memberId)?.host === host
  } catch {
    return false
  }
}

function readPin(projectDir: string, expected?: string): PinnedMember | null {
  try {
    const base = join(projectDir, ".opencomms")
    checkPrivateDirectory(base)
    if (expected !== undefined) checkPrivateDirectory(pinsDir(projectDir))
    const path =
      expected === undefined ? join(base, LEGACY_MEMBER_PIN_FILE) : join(pinsDir(projectDir), expected + ".json")
    if (documentRevision(path, 16_384) === null) return null
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
    const id = parsed.member_id
    if (
      typeof id !== "string" ||
      !isValidMemberId(id) ||
      (expected !== undefined && id !== expected) ||
      (parsed.project_binding !== undefined && parsed.project_binding !== projectBinding(projectDir)) ||
      (parsed.host !== undefined && !safeKey(parsed.host)) ||
      (parsed.host_session_id !== undefined && !safeKey(parsed.host_session_id))
    )
      return null
    return {
      member_id: id,
      ...(parsed.principal === "operator" ? { principal: "operator" as const } : {}),
      ...(parsed.host ? { host: parsed.host } : {}),
      ...(parsed.host_session_id ? { host_session_id: parsed.host_session_id } : {}),
    }
  } catch {
    return null
  }
}

export function loadMemberPin(projectDir: string, memberId: string): PinnedMember | null {
  return isValidMemberId(memberId) ? readPin(projectDir, memberId) : null
}

/** Return false for a missing or invalid host binding when an on-disk
 * constraint exists. Environment-only installations remain supported. */
export function matchesProjectPin(projectDir: string, member: string, host: string, native: string | null): boolean {
  if (!isValidMemberId(member)) return false
  try {
    checkPrivateDirectory(join(projectDir, ".opencomms"))
    checkPrivateDirectory(pinsDir(projectDir))
    if (documentRevision(join(pinsDir(projectDir), member + ".json"), 16_384) === null) {
      if (documentRevision(join(projectDir, ".opencomms", LEGACY_MEMBER_PIN_FILE), 16_384) === null) return true
      const legacy = loadProjectPin(projectDir)
      return (
        !!legacy &&
        (legacy.member_id !== member ||
          ((!legacy.host || legacy.host === host) && (!legacy.host_session_id || legacy.host_session_id === native)))
      )
    }
    const pin = loadMemberPin(projectDir, member)
    return !!pin && pin.host === host && (!pin.host_session_id || pin.host_session_id === native)
  } catch {
    return false
  }
}

export function listMemberPins(projectDir: string, host?: string): PinnedMember[] {
  try {
    checkPrivateDirectory(join(projectDir, ".opencomms"))
    checkPrivateDirectory(pinsDir(projectDir))
    const entries = readdirSync(pinsDir(projectDir), { withFileTypes: true })
    return entries.flatMap((entry) => {
      if (!entry.isFile() || !entry.name.endsWith(".json")) return []
      const p = loadMemberPin(projectDir, entry.name.slice(0, -5))
      return p && (!host || p.host === host) ? [p] : []
    })
  } catch {
    return []
  }
}

export function loadProjectPin(projectDir: string): PinnedMember | null {
  return readPin(projectDir)
}

export type MemberAuth = { ok: true; member_id: string } | { ok: false; message: string }

export function authorizeMember(
  state: State,
  env: NodeJS.ProcessEnv = process.env,
  host?: string,
  projectDir?: string,
): MemberAuth {
  const pin = pinnedMember(env)
  if (!pin)
    return {
      ok: false,
      message:
        "OpenComms MCP has no pinned member identity or the identifier is invalid (OPENCOMMS_MEMBER_ID). Run install-member and reconnect this MCP server.",
    }
  if (!isMember(state, pin.member_id))
    return {
      ok: false,
      message:
        "This pinned member is not a member of any channel (removed, disconnected, or state reset). Rejoin a channel to reactivate.",
    }
  const rows = Object.values(state.channels).flatMap((c) => c.members.filter((m) => m.session_id === pin.member_id))
  if (host) {
    const native = hostSessionId(host, env)
    if (
      (projectDir &&
        (!matchesProjectPin(projectDir, pin.member_id, host, native) ||
          Object.values(state.channels).some(
            (c) => c.members.some((m) => m.session_id === pin.member_id) && relative(projectDir, c.worktree) !== "",
          ))) ||
      rows.some(
        (m) =>
          m.host !== host ||
          m.surface !== "mcp" ||
          // Gemini hooks can supply a session ID, but its MCP transport does
          // not expose one. It remains a member-pinned transport only.
          (["claude-code", "codex"].includes(host) && (m.host_session_id ?? null) !== native),
      )
    )
      return {
        ok: false,
        message: "Member and native host identity differ. Verify the project pin and reconnect this MCP server.",
      }
    if (rows.some((m) => m.stale))
      return { ok: false, message: "The bound session is stale. Verify or rebind the original host before continuing." }
  }
  return { ok: true, member_id: pin.member_id }
}
