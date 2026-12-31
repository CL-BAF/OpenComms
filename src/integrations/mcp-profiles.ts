/** Export read-only configuration fragments. Only install-member can publish the optional local server. */
import { accessSync, constants, lstatSync, statSync } from "node:fs"
import { isAbsolute, relative, resolve } from "node:path"
import { readAdapterResource } from "../cli/adapter-resources.js"
import { DifferentProjectPinError, isValidMemberId, matchesProjectPin, projectPinRegistry } from "../mcp/identity.js"
import { prepareOwnedFiles, projectFile } from "./owned-files.js"
import { MCP_BUNDLE_REL, prepareMcpBundle } from "./shared-artifacts.js"

export const MCP_PROFILE_HOSTS = [
  "goose",
  "cursor",
  "cline",
  "roo",
  "continue",
  "vscode-copilot",
  "windsurf-cascade",
] as const
export type McpProfileHost = (typeof MCP_PROFILE_HOSTS)[number]
export function isMcpProfileHost(host: string): host is McpProfileHost {
  return MCP_PROFILE_HOSTS.includes(host as McpProfileHost)
}

// A linked integration may remove its shared server on uninstall. Profiles
// have no observable host lifecycle, so their copy has separate ownership.
export const PROFILE_BUNDLE_REL = ".opencomms/profiles/opencomms-mcp.mjs"

function literal(value: string): string {
  if (/[\x00-\x1f\x7f]|\$\{|\{\{|%[a-zA-Z_][a-zA-Z_\d]*%/.test(value))
    throw new Error("Use a literal path without host variable references or control characters.")
  return value
}

export function prepareProfileBundle(projectDir: string) {
  const project = literal(resolve(projectDir))
  const contents = readAdapterResource("opencomms-mcp")
  return prepareOwnedFiles(project, "manual-mcp", { [PROFILE_BUNDLE_REL]: contents })
}

/** This describes the stock project-local export path only. No editor, external
 * --server path, member name or provider session is read from a client. */
export interface ProfilePreparation {
  status: "absent" | "incomplete" | "ready" | "repair_required" | "review_required"
  member: "absent" | "registered" | "conflict" | "unknown"
  server: "absent" | "staged" | "shared" | "missing" | "outdated" | "modified" | "unknown"
}

function bundleStatus(
  plan: ReturnType<typeof prepareProfileBundle>,
  current: "staged" | "shared",
): ProfilePreparation["server"] {
  if (plan.modified.length) return "modified"
  if (plan.outdated.length) return "outdated"
  if (plan.missing.length) return plan.recorded ? "missing" : "absent"
  return current
}

type Registry = ReturnType<typeof projectPinRegistry>

export function inspectProjectPins(projectDir: string): { registry: Registry | null; issue?: string } {
  try {
    return { registry: projectPinRegistry(projectDir) }
  } catch (error) {
    if (error instanceof DifferentProjectPinError) return { registry: null, issue: error.message }
    return { registry: null }
  }
}

/** Inspect each server at most once for all profiles. A dedicated server or
 * its receipt takes precedence over a copy shared with linked integrations. */
function localServer(projectDir: string): { server: ProfilePreparation["server"]; dedicated: boolean } {
  let dedicated = false
  try {
    const project = literal(resolve(projectDir))
    const present = (path: string) => !!lstatSync(projectFile(project, path), { throwIfNoEntry: false })
    // A fresh checkout should not need a packaged adapter just to report absence.
    dedicated = true
    if (present(PROFILE_BUNDLE_REL) || present(".opencomms/owned-files/manual-mcp.json")) {
      const server = bundleStatus(prepareProfileBundle(project), "staged")
      return { server: server === "absent" ? "unknown" : server, dedicated }
    }
    dedicated = false
    if (present(MCP_BUNDLE_REL) || present(".opencomms/owned-files/shared-mcp.json"))
      return { server: bundleStatus(prepareMcpBundle(project), "shared"), dedicated }
    return { server: "absent", dedicated }
  } catch {
    return { server: "unknown", dedicated }
  }
}

function profileMembers({ pins, legacy }: Registry) {
  const members = new Map<McpProfileHost, ProfilePreparation["member"]>()
  const overlap = legacy && pins.find((p) => p.member_id.toLowerCase() === legacy.member_id.toLowerCase())
  const conflict =
    legacy &&
    overlap &&
    (overlap.member_id !== legacy.member_id ||
      (legacy.host && legacy.host !== overlap.host) ||
      legacy.host_session_id ||
      overlap.host_session_id)
  for (const pin of legacy ? [...pins, legacy] : pins) {
    if (!pin.host || !isMcpProfileHost(pin.host) || members.get(pin.host) === "conflict") continue
    // An environment-only profile can export successfully but cannot prove a
    // registered member. Native reservations do not work on this transport.
    const incompatible = pin.host_session_id || (conflict && (pin === legacy || pin === overlap))
    members.set(pin.host, incompatible ? "conflict" : "registered")
  }
  return members
}

export function inspectProfilePreparation(projectDir: string, registry = inspectProjectPins(projectDir).registry) {
  const { server, dedicated } = localServer(projectDir)
  const profiles = new Map<McpProfileHost, ProfilePreparation>()
  const members = registry && profileMembers(registry)
  for (const host of MCP_PROFILE_HOSTS) {
    const member = members ? (members.get(host) ?? "absent") : "unknown"
    let status: ProfilePreparation["status"] = "incomplete"
    if (member === "conflict" || member === "unknown" || server === "unknown" || server === "modified")
      status = "review_required"
    else if (server === "missing" || server === "outdated") status = "repair_required"
    else if (server === "absent" && member === "absent") status = "absent"
    else if (member === "registered" && (server === "staged" || server === "shared")) status = "ready"
    profiles.set(host, { member, server, status })
  }
  return { profiles, server, dedicated }
}

/** Never silently fall through from a damaged profile server to a different build. */
function profileServer(project: string, serverPath?: string) {
  const profile = resolve(project, PROFILE_BUNDLE_REL)
  const shared = resolve(project, MCP_BUNDLE_REL)
  const selected = serverPath === undefined ? undefined : literal(resolve(serverPath))
  const retry = "Run install-member with the same --host and --id plus --with-mcp."
  if (!selected || relative(profile, selected) === "") {
    const status = bundleStatus(prepareProfileBundle(project), "staged")
    if (status === "modified")
      throw new Error("Edited or unrelated profile server. Preserve it and inspect the project before retrying.")
    if (status === "outdated") throw new Error("The managed profile server differs from this build. " + retry)
    if (status === "staged") return profile
    if (status !== "absent" || selected) throw new Error("The local profile server is missing. " + retry)
  }
  if (!selected || relative(shared, selected) === "") {
    if (bundleStatus(prepareMcpBundle(project), "shared") !== "shared")
      throw new Error(
        "No matching shared MCP server. " + retry + " Alternatively pass --server with a reviewed standalone bundle.",
      )
    return shared
  }
  // An explicit operator-selected bundle may be installed outside the
  // project. Check the file type only. Do not load or execute its contents.
  try {
    const stats = lstatSync(selected)
    if (stats.isFile() && stats.size > 0) return selected
  } catch {
    // Never echo a caller-supplied path or OS diagnostic into profile output.
  }
  throw new Error("Choose a non-empty regular MCP server file with --server. Review its contents before use.")
}

function nodeExecutable(value: string) {
  const command = literal(value)
  if (/^[a-z0-9_][a-z0-9_.-]*$/i.test(command)) return command
  if (isAbsolute(command)) {
    try {
      accessSync(command, constants.X_OK)
      if (statSync(command).isFile()) return command
    } catch {
      // An absolute path must resolve to one executable, including when it contains spaces.
    }
  }
  throw new Error("Use one executable name or an absolute Node executable path without shell arguments.")
}

export interface McpProfile {
  host: McpProfileHost
  format: "json" | "yaml"
  /** Merge the fragment into the user-selected file; never overwrite it. */
  destination: string
  content: string
}

const destinations: Record<McpProfileHost, string> = {
  goose: "Goose config.yaml, extensions section (see official config location)",
  cursor: ".cursor/mcp.json",
  cline:
    "Cline IDE Configure MCP Servers, or CLI ~/.cline/data/settings/cline_mcp_settings.json (CLINE_MCP_SETTINGS_PATH override)",
  roo: ".roo/mcp.json",
  continue: ".continue/mcpServers/opencomms.json",
  "vscode-copilot": ".mcp.json (portable workspace configuration)",
  "windsurf-cascade": "Legacy Cascade: Actions > Open MCP config file",
}

/**
 * The member pin identifies an OpenComms member, never a native conversation.
 * Profiles grant no automatic tool approval, admin mode, resume or push.
 */
export function createMcpProfile(opts: {
  host: string
  projectDir: string
  memberId: string
  serverPath?: string
  nodeCommand?: string
}): McpProfile {
  if (!isMcpProfileHost(opts.host)) throw new Error(`Unknown MCP profile; choose ${MCP_PROFILE_HOSTS.join(" | ")}.`)
  if (!isValidMemberId(opts.memberId))
    throw new Error(
      "Use a non-reserved member ID of 1–64 letters, digits, underscores or hyphens starting with a letter or digit.",
    )
  const host = opts.host
  const project = literal(resolve(opts.projectDir))
  const command = nodeExecutable(opts.nodeCommand ?? "node")
  if (!matchesProjectPin(project, opts.memberId, host, null))
    throw new Error("Incompatible project pin. Check the host, exact member ID and project with opencomms doctor.")
  const args = [profileServer(project, opts.serverPath), project, "--host", host]
  const env = { OPENCOMMS_MEMBER_ID: opts.memberId, OPENCOMMS_NO_SPAWN: "1" }
  if (host === "goose") {
    // JSON-quoted scalars and flow arrays/maps are valid YAML; paths stay argv.
    return {
      host,
      format: "yaml",
      destination: destinations[host],
      content: [
        "extensions:",
        "  opencomms:",
        "    type: stdio",
        "    name: opencomms",
        "    enabled: true",
        `    cmd: ${JSON.stringify(command)}`,
        `    args: ${JSON.stringify(args)}`,
        `    envs: ${JSON.stringify(env)}`,
        "    env_keys: []",
        "    timeout: 300",
        "",
      ].join("\n"),
    }
  }
  const server: Record<string, unknown> = { command, args, env }
  if (host === "cursor" || host === "vscode-copilot") server.type = "stdio"
  if (host === "cline") Object.assign(server, { disabled: false, autoApprove: [] })
  if (host === "roo") Object.assign(server, { disabled: false, alwaysAllow: [] })
  return {
    host,
    format: "json",
    destination: destinations[host],
    content: JSON.stringify({ mcpServers: { opencomms: server } }, null, 2) + "\n",
  }
}
