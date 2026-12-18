import { join, resolve } from "node:path"
import { parseProjectJson, readProjectFile, type ProjectFileChange } from "../../integrations/owned-files.js"
import {
  MEMBER_PLACEHOLDER,
  ROLE_PLACEHOLDER,
  MCP_BUNDLE_REL,
  validateMcpPin,
  type PinConfigPlan,
} from "../../integrations/shared-artifacts.js"
const SETTINGS = ".claude/settings.json"
const MCP = ".mcp.json"
export const RUNNER = ".opencomms/claude-code-hooks.mjs"
const COMMAND = 'node "${CLAUDE_PROJECT_DIR}/.opencomms/claude-code-hooks.mjs"'
const events = {
  SessionStart: "session-start",
  UserPromptSubmit: "user-prompt-submit",
  Stop: "stop",
  SessionEnd: "session-end",
}
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)
const stable = (obj: unknown) => JSON.stringify(obj, null, 2) + "\n"

export function hooksConfiguration(dir: string) {
  const raw = readProjectFile(dir, SETTINGS)
  const settings = raw === null ? {} : parseProjectJson(raw, SETTINGS)
  if (settings.hooks !== undefined && !record(settings.hooks)) throw new Error("Invalid hooks object in " + SETTINGS)
  const hooks = record(settings.hooks) ? settings.hooks : {}
  const matches = new Map<string, number>()
  const owned = (action: unknown, sub: string) =>
    record(action) &&
    action.type === "command" &&
    (action.command === COMMAND || action.command === COMMAND + " " + sub) &&
    (action.timeout === undefined || action.timeout === 15) &&
    Object.keys(action).every((k) => ["type", "command", "timeout"].includes(k))
  for (const [event, sub] of Object.entries(events)) {
    const groups = hooks[event]
    if (groups === undefined) continue
    if (!Array.isArray(groups)) throw new Error("Expected a hook array for " + event + ". Review " + SETTINGS)
    for (const group of groups) {
      if (!record(group) || !Array.isArray(group.hooks))
        throw new Error("Invalid hook group for " + event + ". Review " + SETTINGS)
      for (const action of group.hooks) {
        if (!record(action)) throw new Error("Invalid hook in " + SETTINGS)
        if (owned(action, sub) && Object.keys(group).length === 1) matches.set(event, (matches.get(event) ?? 0) + 1)
        else if (action.command === COMMAND || action.command === COMMAND + " " + sub)
          throw new Error("Custom OpenComms hook settings for " + event + ". Review them before installing.")
      }
    }
  }
  const missing = Object.keys(events).filter((e) => !matches.has(e))
  const duplicates = [...matches].some(([, n]) => n > 1)
  function change(install: boolean): ProjectFileChange {
    const next = structuredClone(settings)
    const target = structuredClone(hooks)
    let changed = false
    for (const [event, sub] of Object.entries(events)) {
      const count = matches.get(event) ?? 0
      if ((install && count === 1) || (!install && !count)) continue
      const groups = Array.isArray(target[event]) ? (target[event] as Record<string, unknown>[]) : []
      const cleaned = groups.flatMap((group) => {
        const actions = group.hooks as unknown[]
        const kept = actions.filter((a) => !owned(a, sub))
        return kept.length === actions.length ? [group] : kept.length ? [{ ...group, hooks: kept }] : []
      })
      if (install) cleaned.push({ hooks: [{ type: "command", command: COMMAND, timeout: 15 }] })
      if (cleaned.length) target[event] = cleaned
      else delete target[event]
      changed = true
    }
    if (Object.keys(target).length) next.hooks = target
    else delete next.hooks
    return { path: SETTINGS, before: raw, after: changed ? stable(next) : raw }
  }
  return { missing, duplicates, hasAny: matches.size > 0, change }
}

export function serverConfiguration(dir: string) {
  const raw = readProjectFile(dir, MCP)
  const document = raw === null ? {} : parseProjectJson(raw, MCP)
  if (document.mcpServers !== undefined && !record(document.mcpServers))
    throw new Error("Invalid mcpServers object in " + MCP)
  const servers = record(document.mcpServers) ? document.mcpServers : {}
  const old = servers.opencomms
  const args = [join(resolve(dir), MCP_BUNDLE_REL), resolve(dir), "--host", "claude-code"]
  let member = MEMBER_PLACEHOLDER,
    role = ROLE_PLACEHOLDER,
    noSpawn = false
  if (old !== undefined) {
    const conflict = new Error(
      "Custom or mismatched OpenComms entry in .mcp.json. Review its host, path, command and environment.",
    )
    if (
      !record(old) ||
      Object.keys(old).some((k) => !["type", "command", "args", "env"].includes(k)) ||
      old.command !== "node" ||
      old.type !== "stdio" ||
      JSON.stringify(old.args) !== JSON.stringify(args) ||
      !record(old.env) ||
      Object.keys(old.env).some(
        (k) => !["OPENCOMMS_MEMBER_ID", "OPENCOMMS_MEMBER_ROLE", "OPENCOMMS_NO_SPAWN"].includes(k),
      ) ||
      typeof old.env.OPENCOMMS_MEMBER_ID !== "string" ||
      (old.env.OPENCOMMS_MEMBER_ROLE !== undefined && typeof old.env.OPENCOMMS_MEMBER_ROLE !== "string") ||
      (old.env.OPENCOMMS_NO_SPAWN !== undefined && old.env.OPENCOMMS_NO_SPAWN !== "1")
    )
      throw conflict
    member = old.env.OPENCOMMS_MEMBER_ID
    role = old.env.OPENCOMMS_MEMBER_ROLE ?? ROLE_PLACEHOLDER
    if (member !== MEMBER_PLACEHOLDER) validateMcpPin(member, role)
    noSpawn = old.env.OPENCOMMS_NO_SPAWN === "1"
  }
  const change = (install: boolean, id = member, label = role): ProjectFileChange => {
    const next = { ...servers }
    if (install)
      next.opencomms = {
        type: "stdio",
        command: "node",
        args,
        env: { OPENCOMMS_MEMBER_ID: id, OPENCOMMS_MEMBER_ROLE: label, OPENCOMMS_NO_SPAWN: "1" },
      }
    else delete next.opencomms
    const updated = { ...document }
    if (Object.keys(next).length) updated.mcpServers = next
    else delete updated.mcpServers
    return {
      path: MCP,
      before: raw,
      after: JSON.stringify(updated) === JSON.stringify(document) ? raw : stable(updated),
    }
  }
  return { member, role, exists: old !== undefined, noSpawn, change }
}
export function prepareClaudePin(projectDir: string, memberId: string, role?: string): PinConfigPlan {
  validateMcpPin(memberId, role)
  const server = serverConfiguration(projectDir)
  if (!server.exists) return { status: "absent" }
  if (server.member !== MEMBER_PLACEHOLDER && server.member !== memberId) return { status: "other-member" }
  const change = server.change(true, memberId, role)
  if (change.before === change.after) return { status: "already-bound" }
  return { status: "ready", change }
}
