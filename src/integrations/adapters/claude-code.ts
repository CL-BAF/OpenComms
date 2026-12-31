/** Inspect local installation state without launching or contacting Claude. */
import {
  CLAUDE_CAPABILITIES as capabilities,
  claudeConfiguration,
  claudeRegistration,
  installClaudeCode,
} from "../../adapters/claude-code/install.js"
import { prepareIntegrationMarker, compareVersions, getInstalledVersion } from "../versioning.js"
import { MEMBER_PLACEHOLDER, prepareMcpBundle, sharedMcpRemoval } from "../shared-artifacts.js"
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

async function detect(ctx: IntegrationContext): Promise<IntegrationDetection> {
  const { projectDir, currentVersion } = ctx
  const installedVersion = getInstalledVersion(projectDir, "claude-code")
  const details: string[] = [],
    issues: string[] = []
  const result: IntegrationDetection = { status: "broken", details, issues, currentVersion, installedVersion }
  try {
    const { hooks, server, runner } = claudeRegistration(projectDir)
    if (!hooks.hasAny && !server.exists && runner.missing.length)
      return missingInstallation(result, runner.recorded, !installedVersion)
    const bundle = prepareMcpBundle(projectDir)
    if (hooks.missing.length) issues.push("Missing Claude Code hooks for " + hooks.missing.join(", ") + ".")
    if (hooks.duplicates) issues.push("Repair duplicate lifecycle hooks.")
    if (!server.exists) issues.push("OpenComms is missing from .mcp.json.")
    else {
      if (server.member === MEMBER_PLACEHOLDER) issues.push(PLACEHOLDER_ISSUE)
      if (!server.noSpawn) issues.push("Repair the MCP configuration to disable child process delivery.")
    }
    for (const artifact of [runner, bundle]) {
      if (artifact.missing.length) issues.push("Missing files in .opencomms. Run repair.")
      if (artifact.modified.length)
        issues.push("Modified adapter files. Inspect them before allowing the host to run them.")
    }
    if (!issues.length) {
      result.status =
        runner.outdated.length ||
        bundle.outdated.length ||
        (installedVersion && compareVersions(installedVersion, currentVersion) < 0)
          ? "outdated"
          : "installed"
      details.push(
        "Claude hooks and project MCP settings found. Host trust, reachability and model communication unverified.",
      )
    }
  } catch (error) {
    issues.push((error as Error).message)
  }
  return result
}

async function install(ctx: IntegrationContext): Promise<IntegrationReport> {
  const r = installClaudeCode(ctx.projectDir, { version: ctx.currentVersion })
  return { ok: r.ok, actions: r.configPatches, warnings: r.warnings, changedFiles: r.filesInstalled, capabilities }
}

export function uninstallClaudeCode(projectDir: string): IntegrationReport {
  try {
    const { hooks, server, runner } = claudeConfiguration(projectDir)
    const marker = prepareIntegrationMarker(projectDir, "claude-code", null)
    const shared = server.exists ? sharedMcpRemoval(projectDir, "claude-code") : []
    const changes = runner.uninstall([hooks.change(false), server.change(false), ...shared, ...marker.changes])
    const warnings = ["Shared state and pins were preserved."]
    if (server.exists && !shared.length) warnings.push("Shared or unrecognized MCP files were preserved.")
    return {
      ok: true,
      capabilities,
      warnings,
      changedFiles: changes,
      actions: [
        changes.length
          ? "Removed OpenComms hooks and project MCP registration."
          : noArtifactRemoval(runner.recorded || marker.changes.length > 0),
      ],
    }
  } catch (error) {
    return failureReport((error as Error).message, capabilities)
  }
}

export const claudeCodeAdapter: HostIntegration = {
  id: "claude-code",
  name: "Claude Code",
  scope: "project",
  detect,
  install,
  update: install,
  repair: install,
  uninstall: async (ctx) => uninstallClaudeCode(ctx.projectDir),
  async verify(ctx) {
    const r = await detect(ctx)
    if (r.status !== "installed")
      return failureReport("Configuration verification failed. " + r.issues.join(" "), capabilities)
    return { ok: true, actions: r.details, warnings: [], changedFiles: [], capabilities }
  },
}
