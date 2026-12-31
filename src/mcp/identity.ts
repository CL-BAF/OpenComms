/** An MCP process serves a single explicit member. A pin is a project-local
 * routing constraint, not proof of provider authentication. */
import { lstatSync, opendirSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { sameWorktree } from "../core/project-path.js"
import { isMember } from "../core/engine.js"
import { parseJsonDocument } from "../core/json-document.js"
import { safeKey, validMemberId, validNativeSession } from "../core/identity.js"
import {
  checkPrivateDirectory,
  ensurePrivateDirectory,
  createPrivateFile,
  documentRevision,
} from "../core/atomic-file.js"
import { projectBinding } from "../core/document.js"
import { readProjectFile } from "../integrations/owned-files.js"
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

export function hasNativeMcpIdentity(host: string): boolean {
  return host === "claude-code" || host === "codex"
}

function reportedSession(host: string, env: NodeJS.ProcessEnv) {
  return host === "claude-code" ? env.CLAUDE_CODE_SESSION_ID : host === "codex" ? env.CODEX_THREAD_ID : undefined
}

/** Missing may indicate member-only transport. Invalid must never downgrade to missing. */
export function invalidSessionEnvironment(host: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = reportedSession(host, env)
  return raw !== undefined && !validNativeSession(raw)
}

/** Only host-provided identifiers. Never accept a native ID from a peer's tool arguments. */
export function hostSessionId(host: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const id = reportedSession(host, env)
  return validNativeSession(id) ? id : null
}

function pinsDir(projectDir: string) {
  return join(projectDir, ".opencomms", MEMBER_PINS_DIR)
}

export function pinPayload(projectDir: string, memberId: string, host: string, sessionId?: string): string {
  if (
    !isValidMemberId(memberId) ||
    !safeKey(host) ||
    !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(host) ||
    (sessionId !== undefined && !validNativeSession(sessionId))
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

function inspectPin(projectDir: string, expected?: string): PinnedMember | "different_project" | null {
  try {
    const base = join(projectDir, ".opencomms")
    checkPrivateDirectory(base)
    if (expected !== undefined) checkPrivateDirectory(pinsDir(projectDir))
    const path =
      expected === undefined ? join(base, LEGACY_MEMBER_PIN_FILE) : join(pinsDir(projectDir), expected + ".json")
    const before = documentRevision(path, 16_384)
    if (before === null || lstatSync(path).nlink !== 1) return null
    const text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path))
    const { parsed } = parseJsonDocument(text, "OpenComms pin")
    if (documentRevision(path, 16_384) !== before || lstatSync(path).nlink !== 1) return null
    const id = parsed.member_id
    if (
      typeof id !== "string" ||
      !isValidMemberId(id) ||
      (expected !== undefined && id !== expected) ||
      (parsed.project_binding !== undefined &&
        (typeof parsed.project_binding !== "string" || !/^[a-f0-9]{64}$/.test(parsed.project_binding))) ||
      (parsed.host !== undefined && (!safeKey(parsed.host) || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(parsed.host))) ||
      (parsed.host_session_id !== undefined && !validNativeSession(parsed.host_session_id))
    )
      return null
    if (parsed.project_binding !== undefined && parsed.project_binding !== projectBinding(projectDir))
      return "different_project"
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

function readPin(projectDir: string, expected?: string): PinnedMember | null {
  const result = inspectPin(projectDir, expected)
  return result === "different_project" ? null : result
}

export function loadMemberPin(projectDir: string, memberId: string): PinnedMember | null {
  return isValidMemberId(memberId) ? readPin(projectDir, memberId) : null
}

/** A valid project binding can outlive a folder move. Diagnostics may share this
 * fixed advice without exposing pin contents or underlying filesystem errors. */
export class DifferentProjectPinError extends Error {
  constructor() {
    super(
      "A member pin belongs to a different project. If this project was copied or moved, verify the original folder. Keep the existing pins private and register fresh identities in a clean copy.",
    )
  }
}

/** Inspect the complete project registry while holding the shared lock on
 * writes. An unreadable reservation must not look like a free native ID. */
export function projectPinRegistry(projectDir: string): { pins: PinnedMember[]; legacy: PinnedMember | null } {
  const base = join(projectDir, ".opencomms")
  const dir = pinsDir(projectDir)
  checkPrivateDirectory(base)
  checkPrivateDirectory(dir)
  const invalid = () =>
    new Error("The pin registry is invalid or ambiguous. Inspect per-member and legacy pins before continuing.")
  const checked = (id?: string) => {
    if (id !== undefined && !isValidMemberId(id)) throw invalid()
    const pin = inspectPin(projectDir, id)
    if (pin === "different_project") throw new DifferentProjectPinError()
    return pin
  }
  const legacy = checked()
  if (!legacy && documentRevision(join(base, LEGACY_MEMBER_PIN_FILE), 16384) !== null) throw invalid()
  const pins: PinnedMember[] = []
  if (lstatSync(dir, { throwIfNoEntry: false })) {
    const stream = opendirSync(dir)
    const names = new Set<string>()
    try {
      let entry
      while ((entry = stream.readSync())) {
        if (!/\.json$/i.test(entry.name)) continue
        const id = entry.name.slice(0, -5)
        const normalized = id.toLowerCase()
        if (pins.length >= 2048 || !entry.isFile() || names.has(normalized) || !entry.name.endsWith(".json"))
          throw invalid()
        const pin = checked(id)
        if (!pin || !pin.host) throw invalid()
        names.add(normalized)
        pins.push(pin)
      }
    } finally {
      stream.closeSync()
    }
  }
  return { pins, legacy }
}

/** Native IDs are host scoped. A legacy pin without a host reserves the
 * native ID across hosts until the owner migrates it. */
export function reservedByAnother(
  registry: ReturnType<typeof projectPinRegistry>,
  member: string,
  host: string,
  native: string,
): boolean {
  return [...registry.pins, registry.legacy].some(
    (pin) => !!pin && pin.member_id !== member && (!pin.host || pin.host === host) && pin.host_session_id === native,
  )
}

/** Pin lookup for this command is stricter than generic MCP. Never infer a
 * member from the current directory, a role, an environment-only ID, or a
 * legacy registration without the project binding. */
export function boundNativePin(project: string, host: string, native: string, memberHint?: string) {
  const registry = projectPinRegistry(project)
  const candidates = registry.pins.filter((p) => p.host === host && p.host_session_id === native)
  const id = candidates[0]?.member_id
  if (
    !id ||
    candidates.length !== 1 ||
    reservedByAnother(registry, id, host, native) ||
    (memberHint !== undefined && memberHint !== id)
  )
    return null
  const legacy = registry.legacy
  if (
    legacy?.member_id.toLowerCase() === id.toLowerCase() &&
    (legacy.member_id !== id ||
      legacy.principal === "operator" ||
      (legacy.host && legacy.host !== host) ||
      (legacy.host_session_id && legacy.host_session_id !== native))
  )
    return null
  const path = ".opencomms/pins/" + id + ".json"
  const file = join(project, path)
  const revision = documentRevision(file, 16384)
  if (!revision) return null
  const { parsed } = parseJsonDocument(readProjectFile(project, path) ?? "", "OpenComms member pin")
  if (
    documentRevision(file, 16384) !== revision ||
    parsed.project_binding !== projectBinding(project) ||
    parsed.host !== host ||
    parsed.member_id !== id ||
    parsed.host_session_id !== native ||
    (parsed.principal !== undefined && parsed.principal !== "member")
  )
    return null
  return { native, id, revision }
}

export function matchesProjectPin(projectDir: string, member: string, host: string, native: string | null): boolean {
  if (!isValidMemberId(member) || !safeKey(host) || (native !== null && !validNativeSession(native))) return false
  try {
    const registry = projectPinRegistry(projectDir)
    if (native !== null && reservedByAnother(registry, member, host, native)) return false
    const selected = registry.pins.find((p) => p.member_id.toLowerCase() === member.toLowerCase())
    const legacy = registry.legacy?.member_id.toLowerCase() === member.toLowerCase() ? registry.legacy : null
    const pin = selected ?? legacy
    if (!pin) return true // environment-only installation
    if (pin.member_id !== member || (pin.host && pin.host !== host) || (legacy?.host && legacy.host !== host))
      return false
    const bound = pin.host_session_id ?? legacy?.host_session_id
    return !bound || bound === native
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
      invalidSessionEnvironment(host, env) ||
      (native !== null &&
        Object.values(state.channels).some((c) =>
          c.members.some((m) => m.host === host && m.session_id !== pin.member_id && m.host_session_id === native),
        )) ||
      (projectDir &&
        (!matchesProjectPin(projectDir, pin.member_id, host, native) ||
          Object.values(state.channels).some(
            (c) => c.members.some((m) => m.session_id === pin.member_id) && !sameWorktree(projectDir, c.worktree),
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
