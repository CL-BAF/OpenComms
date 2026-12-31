import { accessSync, constants, statSync } from "node:fs"
import { delimiter, isAbsolute, join, resolve } from "node:path"
import toml from "toml"
import { readAdapterResource } from "../cli/adapter-resources.js"
import { validMemberId } from "../core/identity.js"
import { matchesLiveWorktree } from "../core/project-path.js"
import { isValidMemberId } from "../mcp/identity.js"
import { parseProjectJson, prepareOwnedFiles, readProjectFile, type ProjectFileChange } from "./owned-files.js"

export const MCP_BUNDLE_REL = ".opencomms/opencomms-mcp.mjs"
export const MEMBER_PLACEHOLDER = "<set by: opencomms install-member>"
export const ROLE_PLACEHOLDER = "<role label>"

export type PinConfigPlan =
  { status: "absent" | "already-bound" | "other-member" } | { status: "ready"; change: ProjectFileChange }

/** A project-wide config can only supply one default. Never reassign another session's default. */
export function validateMcpPin(memberId: unknown, role?: unknown): void {
  if (!validMemberId(memberId) || !isValidMemberId(memberId))
    throw new Error("Invalid or reserved OpenComms member ID.")
  if (
    role !== undefined &&
    (typeof role !== "string" || !role.trim() || role.length > 256 || /[\x00-\x1f\x7f]/.test(role))
  )
    throw new Error("Member role must be a single line of up to 256 characters.")
}

type LinkedHost = "codex" | "gemini-cli"

/** A Windows shell can keep the spelling typed by the operator. Only reuse
 * the recorded project prefix after verifying the same live directories.
 * The runner suffix, host, flags and working directory must still match
 * one generated command exactly, even on a case-insensitive volume. */
export function projectMcpArgs(
  projectDir: string,
  host: LinkedHost | "claude-code",
  server?: unknown,
): [string, string, string, string] {
  const absolute = (path: string) =>
    process.platform === "win32" && host === "codex" ? path.replace(/\\/g, "/") : path
  const live = absolute(resolve(projectDir))
  const saved = record(server) && Array.isArray(server.args) ? server.args[1] : undefined
  const root =
    process.platform === "win32" &&
    typeof saved === "string" &&
    saved !== live &&
    saved.length === live.length &&
    saved.toLowerCase() === live.toLowerCase() &&
    matchesLiveWorktree(live, saved)
      ? saved
      : live
  return [absolute(join(root, MCP_BUNDLE_REL)), root, "--host", host]
}

export function projectMcpServer(projectDir: string, host: LinkedHost, server?: unknown) {
  const args = projectMcpArgs(projectDir, host, server)
  return {
    command: "node",
    args,
    cwd: args[1],
    env: { OPENCOMMS_MEMBER_ID: MEMBER_PLACEHOLDER, OPENCOMMS_MEMBER_ROLE: ROLE_PLACEHOLDER, OPENCOMMS_NO_SPAWN: "1" },
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Reject redirects, privilege changes and custom fields before editing any host-owned configuration. */
export function checkProjectMcp(projectDir: string, host: LinkedHost, server: unknown) {
  const expected = projectMcpServer(projectDir, host, server)
  const conflict = new Error(
    `Custom or mismatched OpenComms MCP settings in ${host}. Review the command, project, host and environment. A copied or moved project may still point to the original folder.`,
  )
  if (!record(server) || Object.keys(server).some((key) => !Object.hasOwn(expected, key))) throw conflict
  const orphan = host === "codex" && Object.keys(server).length === 1 && record(server.env)
  const oldCwd = host === "codex" && server.cwd === "."
  if (
    !orphan &&
    (server.command !== expected.command ||
      JSON.stringify(server.args) !== JSON.stringify(expected.args) ||
      (!oldCwd && server.cwd !== expected.cwd))
  )
    throw conflict
  const env = server.env
  if (
    !record(env) ||
    Object.keys(env).some((key) => !Object.hasOwn(expected.env, key)) ||
    (env.OPENCOMMS_NO_SPAWN !== undefined && env.OPENCOMMS_NO_SPAWN !== "1")
  )
    throw conflict
  const member = env.OPENCOMMS_MEMBER_ID
  const role = env.OPENCOMMS_MEMBER_ROLE
  if (typeof member !== "string" || (role !== undefined && typeof role !== "string")) throw conflict
  if (member !== MEMBER_PLACEHOLDER) validateMcpPin(member, role)
  return { member, role, orphan, oldCwd, root: expected.cwd, noSpawn: env.OPENCOMMS_NO_SPAWN === "1" }
}

/** Check for executable files only. Do not run provider code, read credentials or follow relative PATH entries. */
export function executableOnPath(command: string, pathEnv = process.env.PATH ?? ""): boolean {
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(command)) return false
  const extensions = process.platform === "win32" ? [".exe", ".cmd", ".bat", ".com"] : [""]
  for (const entry of pathEnv.split(delimiter)) {
    const dir = entry.replace(/^"(.*)"$/, "$1")
    if (!isAbsolute(dir)) continue
    for (const extension of extensions) {
      try {
        const filename = join(dir, command + extension)
        if (!statSync(filename).isFile()) continue
        accessSync(filename, constants.X_OK)
        return true
      } catch {
        // Missing, unreadable or inaccessible entry.
      }
    }
  }
  return false
}

/** All project MCP providers share one ownership receipt so they can upgrade the same file. */
export function prepareMcpBundle(projectDir: string, sourcePath?: string) {
  return prepareOwnedFiles(projectDir, "shared-mcp", {
    [MCP_BUNDLE_REL]: () => readAdapterResource("opencomms-mcp", sourcePath),
  })
}

/** Keep the shared stdio bundle whenever another project integration refers to it. */
export function sharedMcpBundleInUse(projectDir: string, removingHost: string): boolean {
  for (const [host, path] of [
    ["claude-code", ".mcp.json"],
    ["codex", ".codex/config.toml"],
    ["gemini-cli", ".gemini/settings.json"],
  ] as const) {
    try {
      const source = readProjectFile(projectDir, path)
      if (source === null) continue
      if (Buffer.byteLength(source) > 4 * 1024 * 1024) return true
      const parsed =
        host === "codex" ? toml.parse(source.replace(/^\uFEFF/, ""), { maxDepth: 128 }) : parseProjectJson(source, path)
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return true
      const servers = parsed[host === "codex" ? "mcp_servers" : "mcpServers"]
      if (servers !== undefined) {
        if (!record(servers)) return true
        if (host === removingHost) delete servers.opencomms
        else if (Object.hasOwn(servers, "opencomms")) return true
      }
      // An operator can also reference the bundle under a custom server name.
      if (JSON.stringify(parsed).toLowerCase().includes("opencomms-mcp.mjs")) return true
    } catch {
      return true // unreadable or malformed configuration: preserve its recovery artifact
    }
  }
  return false
}

export function sharedMcpRemoval(projectDir: string, removingHost: string): ProjectFileChange[] {
  if (sharedMcpBundleInUse(projectDir, removingHost)) return []
  try {
    return prepareMcpBundle(projectDir).uninstallChanges()
  } catch {
    // Never block removal of a config entry on a modified, unavailable or unsafe shared artifact.
    return []
  }
}
