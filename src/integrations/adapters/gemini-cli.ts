import { readAdapterResource } from "../../cli/adapter-resources.js"
import { matchesProjectPin } from "../../mcp/identity.js"
import { compareVersions, getInstalledVersion, prepareIntegrationMarker } from "../versioning.js"
import {
  parseProjectJson,
  prepareOwnedFiles,
  projectFile,
  readProjectFile,
  type ProjectFileChange,
} from "../owned-files.js"
import {
  checkProjectMcp,
  MEMBER_PLACEHOLDER,
  prepareMcpBundle,
  projectMcpServer,
  validateMcpPin,
  type PinConfigPlan,
} from "../shared-artifacts.js"
import {
  PLACEHOLDER_ISSUE,
  failureReport,
  noArtifactRemoval,
  missingInstallation,
  type HostIntegration,
  type IntegrationContext,
  type IntegrationDetection,
  type IntegrationReport,
} from "../types.js"

const capabilities = {
  mode: "LINKED (existing user-run Gemini CLI session)",
  delivery: "SessionStart / BeforeAgent context and explicit MCP pull",
  identity: "Documented session_id hook field. MCP identity remains pinned.",
  managedCreation: "UNSUPPORTED by this integration",
  autonomousPush: "UNSUPPORTED by this integration",
  verification: "Local configuration and artifacts only. Check a live round trip separately.",
}
const events = ["SessionStart", "BeforeAgent", "SessionEnd"] as const
const file = ".gemini/settings.json"
const hookFile = ".opencomms/gemini-cli-hooks.mjs"
const hook = {
  name: "opencomms-linked-session",
  type: "command",
  // Gemini runs hooks from the project working directory. Keep shell input constant on every platform.
  command: `node ${hookFile}`,
  timeout: 15_000,
}
const oldCommand = `node $GEMINI_PROJECT_DIR/${hookFile}`

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

// Gemini expands settings at load time. Keep the checked absolute project
// path and role identical to what the runner will receive.
function checkLiterals(projectDir: string, role?: string) {
  const variable = /\$[A-Za-z_{]|%[^%]+%/
  if (variable.test(projectMcpServer(projectDir, "gemini-cli").cwd) || (role && variable.test(role)))
    throw new Error("Gemini expands environment variables in settings. Use a literal project path and role label.")
}

/** Inspect project policy only. Never change a user's allowlist or enable hooks on repair. */
function checkSettings(
  projectDir: string,
  config: Record<string, unknown>,
  server: ReturnType<typeof checkProjectMcp> | null,
) {
  checkLiterals(projectDir, server?.role)
  if (
    server &&
    server.member !== MEMBER_PLACEHOLDER &&
    !matchesProjectPin(projectDir, server.member, "gemini-cli", null)
  )
    throw new Error("Mismatched Gemini project pin. Run opencomms doctor and review the member ID before repair.")
  const mcp = config.mcp === undefined ? {} : config.mcp
  const hooks = config.hooksConfig === undefined ? {} : config.hooksConfig
  if (!record(mcp) || !record(hooks) || (hooks.enabled !== undefined && typeof hooks.enabled !== "boolean"))
    throw new Error("Invalid Gemini mcp or hooksConfig. Review the project policy manually.")
  function list(value: unknown, name: string): string[] {
    if (value === undefined) return []
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string"))
      throw new Error("Invalid Gemini " + name + ". Expected a list of names.")
    return value
  }
  const allowed = list(mcp.allowed, "mcp.allowed")
  const excluded = list(mcp.excluded, "mcp.excluded")
  const disabled = list(hooks.disabled, "hooksConfig.disabled")
  const restrictions = []
  if (allowed.length && !allowed.includes("opencomms")) restrictions.push("mcp.allowed omits opencomms")
  if (excluded.includes("opencomms")) restrictions.push("mcp.excluded blocks opencomms")
  if (hooks.enabled === false) restrictions.push("hooksConfig.enabled is false")
  if (disabled.includes(hook.name)) restrictions.push("hooksConfig.disabled includes " + hook.name)
  if (restrictions.length)
    throw new Error(
      "Custom Gemini policy limits this integration. " +
        restrictions.join(". ") +
        ". Review the project policy with its owner. OpenComms will not change these settings.",
    )
}

/** Operate on individual hook definitions. An operator may have added other hooks to the same group. */
function editHooks(hooks: Record<string, unknown>, action: "inspect" | "install" | "remove") {
  let present = 0
  let legacy = false
  for (const event of events) {
    const entries = hooks[event] === undefined ? [] : hooks[event]
    if (!Array.isArray(entries)) throw new Error(`hooks.${event} must be an array. No settings changed.`)
    let found = false
    const groups = []
    for (const group of entries) {
      if (!record(group) || !Array.isArray(group.hooks)) throw new Error(`Invalid hook group for ${event}.`)
      const updated = []
      for (const candidate of group.hooks) {
        if (!record(candidate)) throw new Error(`Invalid hook definition for ${event}.`)
        if (
          candidate.name !== hook.name &&
          !(typeof candidate.command === "string" && candidate.command.includes(hookFile))
        ) {
          updated.push(candidate)
          continue
        }
        if (
          (group.matcher !== undefined &&
            (typeof group.matcher !== "string" || !["", "*"].includes(group.matcher.trim()))) ||
          found ||
          candidate.name !== hook.name ||
          candidate.type !== hook.type ||
          candidate.timeout !== hook.timeout ||
          (candidate.command !== hook.command && candidate.command !== oldCommand) ||
          Object.keys(candidate).some((key) => !Object.hasOwn(hook, key))
        ) {
          throw new Error(
            `Custom or duplicate OpenComms hook in ${event}. Preserve your changes and review it manually.`,
          )
        }
        found = true
        present++
        if (candidate.command === oldCommand) legacy = true
        if (action !== "remove") updated.push(action === "install" ? hook : candidate)
      }
      if (updated.length || group.hooks.length === 0 || Object.keys(group).length > 1)
        groups.push({ ...group, hooks: updated })
    }
    if (action === "install" && !found) groups.push({ hooks: [hook] })
    if (action === "install" || (action === "remove" && found)) hooks[event] = groups
  }
  return { present, legacy }
}

function settings(projectDir: string) {
  const before = readProjectFile(projectDir, file)
  const config = parseProjectJson(before ?? "{}", file)
  const original = JSON.stringify(config)
  const hooks = config.hooks === undefined ? {} : config.hooks
  const servers = config.mcpServers === undefined ? {} : config.mcpServers
  if (!record(hooks) || !record(servers)) throw new Error("Gemini hooks and mcpServers must be objects.")
  const server = servers.opencomms === undefined ? null : checkProjectMcp(projectDir, "gemini-cli", servers.opencomms)
  function change(): ProjectFileChange {
    if (original === JSON.stringify(config)) return { path: file, before, after: before }
    const after = JSON.stringify(config, null, 2) + "\n"
    parseProjectJson(after, file)
    return { path: file, before, after }
  }
  return { config, hooks, servers, server, change }
}

/** Read only the validated project MCP default. Never expose arbitrary host settings to diagnostics. */
export function geminiDefaultMember(projectDir: string): string | undefined {
  return settings(projectDir).server?.member
}

export function prepareGeminiPin(projectDir: string, memberId: string, role?: string): PinConfigPlan {
  validateMcpPin(memberId, role)
  const { servers, server, change } = settings(projectDir)
  if (!server) return { status: "absent" }
  if (server.member !== MEMBER_PLACEHOLDER)
    return { status: server.member === memberId ? "already-bound" : "other-member" }
  checkLiterals(projectDir, role ?? server.role)
  const config = projectMcpServer(server.root, "gemini-cli")
  config.env.OPENCOMMS_MEMBER_ID = memberId
  config.env.OPENCOMMS_MEMBER_ROLE = role ?? server.role ?? config.env.OPENCOMMS_MEMBER_ROLE
  servers.opencomms = config
  return { status: "ready", change: change() }
}

function hookPlan(projectDir: string) {
  return prepareOwnedFiles(projectDir, "gemini-cli", {
    [hookFile]: () => readAdapterResource("gemini-hook"),
  })
}

async function install(ctx: IntegrationContext): Promise<IntegrationReport> {
  try {
    const { projectDir, currentVersion } = ctx
    const { config, hooks, servers, server, change } = settings(projectDir)
    checkSettings(projectDir, config, server)
    if (!server || !server.noSpawn) {
      const fresh = projectMcpServer(server?.root ?? projectDir, "gemini-cli")
      if (server) {
        fresh.env.OPENCOMMS_MEMBER_ID = server.member
        fresh.env.OPENCOMMS_MEMBER_ROLE = server.role ?? fresh.env.OPENCOMMS_MEMBER_ROLE
      }
      servers.opencomms = fresh
    }
    config.mcpServers = servers
    editHooks(hooks, "install")
    config.hooks = hooks
    const marker = prepareIntegrationMarker(projectDir, "gemini-cli", { version: currentVersion })
    const changedFiles = hookPlan(projectDir).install([
      ...prepareMcpBundle(projectDir).installChanges(),
      change(),
      ...marker.changes,
    ])
    return {
      ok: true,
      actions: [
        changedFiles.length
          ? "Gemini MCP and SessionStart/BeforeAgent/SessionEnd hooks configured."
          : "Gemini files already current.",
      ],
      warnings: [
        "Review project hook and MCP trust in Gemini CLI. Authentication and live round trips remain unverified.",
        ...(!server || server.member === MEMBER_PLACEHOLDER
          ? ["Register an explicit gemini-cli pin with opencomms install-member before connecting."]
          : []),
      ],
      capabilities,
      changedFiles,
    }
  } catch (error) {
    return failureReport((error as Error).message, capabilities)
  }
}

async function detect({ projectDir, currentVersion }: IntegrationContext): Promise<IntegrationDetection> {
  const installedVersion = getInstalledVersion(projectDir, "gemini-cli")
  const result: IntegrationDetection = {
    status: "broken",
    installedVersion,
    currentVersion,
    details: ["Local configuration only. Gemini runtime, authentication and model communication are unverified."],
    issues: [],
  }
  try {
    projectFile(projectDir, ".opencomms/integration.json")
    const { config, hooks, server } = settings(projectDir)
    const { present, legacy } = editHooks(hooks, "inspect")
    const runner = hookPlan(projectDir)
    if (!server && !present && runner.missing.length)
      return missingInstallation(result, runner.recorded, !installedVersion)
    checkSettings(projectDir, config, server)
    const bundle = prepareMcpBundle(projectDir)
    if (!server) result.issues.push("Missing Gemini MCP registration.")
    if (server?.member === MEMBER_PLACEHOLDER) result.issues.push(PLACEHOLDER_ISSUE)
    if (legacy || (server && !server.noSpawn))
      result.issues.push("Repair legacy Gemini settings to update hook commands and disable process launches.")
    if (present !== events.length) result.issues.push("One or more Gemini hook events are missing.")
    if (runner.missing.length || bundle.missing.length) result.issues.push("A Gemini hook or MCP artifact is missing.")
    if (runner.modified.length || bundle.modified.length)
      result.issues.push("Edited or unrecognized Gemini hook or MCP artifact. Review before starting Gemini.")
    if (!result.issues.length) {
      if (
        runner.outdated.length ||
        bundle.outdated.length ||
        (installedVersion && compareVersions(installedVersion, currentVersion) < 0)
      ) {
        result.status = "outdated"
        result.issues.push("Update the Gemini installation to match this build.")
      } else result.status = "installed"
    }
  } catch (error) {
    result.issues.push((error as Error).message)
  }
  return result
}

export const geminiCliAdapter: HostIntegration = {
  id: "gemini-cli",
  name: "Gemini CLI",
  scope: "project",
  install,
  update: install,
  repair: install,
  detect,
  async verify(ctx) {
    const result = await detect(ctx)
    return result.status === "installed"
      ? {
          ok: true,
          actions: result.details,
          warnings: ["Live Gemini authentication and round trip remain unverified."],
          capabilities,
          changedFiles: [],
        }
      : failureReport(`Configuration verification failed (${result.status}). ${result.issues.join(" ")}`, capabilities)
  },
  async uninstall({ projectDir }) {
    try {
      const { hooks, servers, server, change } = settings(projectDir)
      if (server) delete servers.opencomms
      editHooks(hooks, "remove")
      const marker = prepareIntegrationMarker(projectDir, "gemini-cli", null)
      const runner = hookPlan(projectDir)
      const changedFiles = runner.uninstall([change(), ...marker.changes])
      return {
        ok: true,
        actions: [
          changedFiles.length
            ? "Removed Gemini OpenComms entries."
            : noArtifactRemoval(runner.recorded || marker.changes.length > 0),
        ],
        warnings: ["Project state, pins, archives and shared MCP adapter bundle were preserved."],
        capabilities,
        changedFiles,
      }
    } catch (error) {
      return failureReport((error as Error).message, capabilities)
    }
  },
}
