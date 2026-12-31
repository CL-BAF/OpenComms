/** Project-scoped MCP pull registration. The host decides whether to trust the project. */
import { join, resolve } from "node:path"
import { isDeepStrictEqual } from "node:util"
import toml from "toml"
import { readProjectFile, type ProjectFileChange } from "../../integrations/owned-files.js"
import {
  checkProjectMcp,
  executableOnPath,
  MEMBER_PLACEHOLDER,
  prepareMcpBundle,
  projectMcpServer,
  ROLE_PLACEHOLDER,
  validateMcpPin,
  type PinConfigPlan,
} from "../../integrations/shared-artifacts.js"

export interface CodexInstallReport {
  ok: boolean
  codexDetected: boolean
  codexVersion: string | null
  configPath: string
  patches: string[]
  warnings: string[]
  capabilities: Record<string, string>
  changedFiles: string[]
}

export function detectCodex(): { detected: boolean; version: string | null } {
  return { detected: executableOnPath("codex"), version: null }
}

const file = ".codex/config.toml"
const conflict = () =>
  new Error(
    "Cannot safely edit the OpenComms TOML sections. Preserve custom settings and review .codex/config.toml manually.",
  )

function parse(source: string) {
  if (Buffer.byteLength(source) > 4 * 1024 * 1024) throw new Error("Codex config exceeds the 4 MiB edit limit.")
  try {
    const data = toml.parse(source.replace(/^\uFEFF/, ""), { maxDepth: 128 })
    const servers = data.mcp_servers
    if (servers !== undefined && (!servers || typeof servers !== "object" || Array.isArray(servers))) throw conflict()
    const server: unknown = servers?.opencomms
    if (servers) {
      delete servers.opencomms
      if (Object.keys(servers).length === 0) delete data.mcp_servers
    }
    return { server, unrelated: data }
  } catch {
    // Never relay TOML exceptions containing configuration values or credentials.
    throw new Error("Invalid .codex/config.toml. Check TOML syntax and mcp_servers before retrying.")
  }
}

/**
 * Only edit the generated plain tables and single-line fields. TOML strings can
 * contain header-like lines, so a candidate header must start at a complete
 * document boundary. Reparse and compare all unrelated settings afterwards.
 */
function removeTables(source: string): string {
  const header = /^\[mcp_servers\.opencomms(?:\.env)?\]\s*(?:#.*)?$/
  const key = /^(?:command|args|cwd|OPENCOMMS_MEMBER_(?:ID|ROLE)|OPENCOMMS_NO_SPAWN)\s*=/
  const result: string[] = []
  let offset = 0
  let inside = false
  let candidates = 0
  const bom = source.startsWith("\uFEFF") ? "\uFEFF" : ""
  source = source.slice(bom.length)
  for (const line of source.split(/(?<=\n)/)) {
    const text = line.trim()
    if (text.startsWith("[")) {
      inside = false
      if (header.test(text)) {
        if (++candidates > 16) throw conflict()
        try {
          parse(source.slice(0, offset))
          inside = true
        } catch {
          // Multiline string, array or inline table in an unrelated section.
        }
      }
    }
    if (!inside || !text || text.startsWith("#")) result.push(line)
    else {
      if (!header.test(text)) {
        if (!key.test(text)) throw conflict()
        parse(text) // Reject multiline and otherwise ambiguous values.
      }
      const comment = [...line.matchAll(/"(?:[^"\\]|\\.)*"|'[^']*'|#/g)].find((match) => match[0] === "#")
      if (comment) result.push(line.slice(comment.index))
    }
    offset += line.length
  }
  return bom + result.join("")
}

export function codexConfiguration(projectDir: string) {
  const before = readProjectFile(projectDir, file)
  const source = before ?? ""
  const { server, unrelated } = parse(source)
  const settings = server === undefined ? null : checkProjectMcp(projectDir, "codex", server)

  const change = (install: boolean, memberId?: string, role?: string): ProjectFileChange => {
    if (!settings && !install) return { path: file, before, after: before }
    if (install && !memberId && settings?.noSpawn && !settings.orphan && !settings.oldCwd)
      return { path: file, before, after: before }
    let after = settings ? removeTables(source) : source
    if (install) {
      const block = projectMcpServer(settings?.root ?? projectDir, "codex")
      block.env.OPENCOMMS_MEMBER_ID = memberId ?? settings?.member ?? MEMBER_PLACEHOLDER
      block.env.OPENCOMMS_MEMBER_ROLE = role ?? settings?.role ?? ROLE_PLACEHOLDER
      const newline = source.includes("\r\n") ? "\r\n" : "\n"
      if (after && !after.endsWith("\n")) after += newline
      after += [
        "[mcp_servers.opencomms]",
        'command = "node"',
        `args = ${JSON.stringify(block.args)}`,
        `cwd = ${JSON.stringify(block.cwd)}`,
        "[mcp_servers.opencomms.env]",
        ...Object.entries(block.env).map(([name, value]) => `${name} = ${JSON.stringify(value)}`),
        "",
      ].join(newline)
    }
    const next = parse(after)
    if (!isDeepStrictEqual(next.unrelated, unrelated) || install !== (next.server !== undefined)) throw conflict()
    if (install) {
      const result = checkProjectMcp(projectDir, "codex", next.server)
      if (result.orphan || !result.noSpawn || result.oldCwd || (memberId && result.member !== memberId))
        throw conflict()
    }
    return { path: file, before, after }
  }
  return { settings, change }
}

export function prepareCodexPin(projectDir: string, memberId: string, role?: string): PinConfigPlan {
  validateMcpPin(memberId, role)
  const { settings, change } = codexConfiguration(projectDir)
  if (!settings) return { status: "absent" }
  if (settings.orphan) throw new Error("Repair the incomplete Codex MCP section before registering a member.")
  if (settings.member !== MEMBER_PLACEHOLDER)
    return { status: settings.member === memberId ? "already-bound" : "other-member" }
  return { status: "ready", change: change(true, memberId, role) }
}

/** Optional source paths are explicit test/packaging overrides. Normal installs use the packaged MCP server. */
export function installCodex(
  projectDir: string,
  opts: { bundleDir?: string; distMain?: string } = {},
  extra: ProjectFileChange[] = [],
): CodexInstallReport {
  const detection = detectCodex()
  const target = resolve(projectDir)
  const common = {
    codexDetected: detection.detected,
    codexVersion: detection.version,
    configPath: join(target, file),
    capabilities: CODEX_CAPABILITIES,
  }
  try {
    const config = codexConfiguration(target)
    const change = config.change(true)
    const source = opts.distMain ?? (opts.bundleDir ? join(opts.bundleDir, "mcp", "main.js") : undefined)
    const changedFiles = prepareMcpBundle(target, source).install([change, ...extra])
    return {
      ...common,
      ok: true,
      changedFiles,
      patches: [
        changedFiles.length ? "Registered project MCP pull in .codex/config.toml." : "Codex MCP files already current.",
      ],
      warnings: [
        ...(detection.detected ? [] : ["Codex executable not found on PATH. Install Codex before testing."]),
        ...(!config.settings || config.settings.member === MEMBER_PLACEHOLDER
          ? ["Run opencomms install-member for codex before connecting."]
          : []),
        "Codex reads project settings only for TRUSTED projects. Review the configuration before enabling it.",
        "MCP defaults to pull. For opt-in push use linked watch and an approved native Codex queue binary. No host hooks were installed.",
      ],
    }
  } catch (error) {
    return { ...common, ok: false, changedFiles: [], patches: [], warnings: [(error as Error).message] }
  }
}

export const CODEX_CAPABILITIES: Record<string, string> = {
  installation: "Project-scoped MCP registration, subject to project trust",
  delivery: "PULL (explicit MCP tool calls)",
  existingSessionPush:
    "Opt-in codex queue wake for a native-bound thread. Requires a running receiver and a compatible local Codex session.",
  managedThreads: "UNSUPPORTED by this linked MCP connector",
  roleInjection: "UNSUPPORTED by the MCP installer",
  memberIdentity: "One default member per project configuration. Use separate explicit pins for concurrent sessions.",
}
