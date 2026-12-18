/** Detection checks local configuration and bundle integrity. No host is launched. */
import { installCodex, codexConfiguration, CODEX_CAPABILITIES as capabilities } from "../../adapters/codex/install.js"
import { compareVersions, getInstalledVersion, prepareIntegrationMarker } from "../versioning.js"
import { applyProjectChanges, isIntegrationArtifact, projectFile } from "../owned-files.js"
import { MEMBER_PLACEHOLDER, prepareMcpBundle, sharedMcpRemoval } from "../shared-artifacts.js"
import {
  PLACEHOLDER_ISSUE,
  failureReport,
  type HostIntegration,
  type IntegrationContext,
  type IntegrationDetection,
  type IntegrationReport,
} from "../types.js"

async function detect(ctx: IntegrationContext): Promise<IntegrationDetection> {
  const { projectDir, currentVersion } = ctx
  const installedVersion = getInstalledVersion(projectDir, "codex")
  const result: IntegrationDetection = {
    status: "broken",
    installedVersion,
    currentVersion,
    details: ["Local project configuration only. Project trust, authentication and model communication unverified."],
    issues: [],
  }
  try {
    projectFile(projectDir, ".opencomms/integration.json")
    const { settings } = codexConfiguration(projectDir)
    if (!settings) {
      if (installedVersion) result.issues.push("[mcp_servers.opencomms] missing in .codex/config.toml")
      else result.status = "absent"
      return result
    }
    if (settings.orphan)
      result.issues.push(
        "[mcp_servers.opencomms.env] present but [mcp_servers.opencomms] parent absent (partial install)",
      )
    else result.details.push("Codex MCP server registered in .codex/config.toml.")
    if (settings.member === MEMBER_PLACEHOLDER) result.issues.push(PLACEHOLDER_ISSUE)
    if (settings.oldCwd || !settings.noSpawn)
      result.issues.push("Repair legacy Codex configuration to pin the working directory and disable process launches.")
    const bundle = prepareMcpBundle(projectDir)
    if (bundle.missing.length) result.issues.push("MCP bundle missing (.opencomms/opencomms-mcp.mjs)")
    if (bundle.modified.length)
      result.issues.push("MCP bundle edited or unrecognized. Review it before starting Codex.")
    if (!result.issues.length) {
      if (bundle.outdated.length || (installedVersion && compareVersions(installedVersion, currentVersion) < 0)) {
        result.status = "outdated"
        result.issues.push("Update the Codex MCP installation to match this build.")
      } else result.status = "installed"
    }
  } catch (error) {
    result.issues.push((error as Error).message)
  }
  return result
}

function install(ctx: IntegrationContext, action: string): IntegrationReport {
  try {
    const marker = prepareIntegrationMarker(ctx.projectDir, "codex", {
      version: ctx.currentVersion,
      host_meta: { via: action },
    })
    const { ok, patches, warnings, changedFiles } = installCodex(ctx.projectDir, {}, marker.changes)
    return { ok, actions: patches, warnings, capabilities, changedFiles }
  } catch (error) {
    return failureReport((error as Error).message, capabilities)
  }
}

export function uninstallCodex(projectDir: string): IntegrationReport {
  const warnings = ["Shared project state and pins were NOT removed."]
  try {
    const config = codexConfiguration(projectDir)
    const marker = prepareIntegrationMarker(projectDir, "codex", null)
    const shared = config.settings ? sharedMcpRemoval(projectDir, "codex") : []
    const changedFiles = applyProjectChanges(projectDir, [config.change(false), ...shared, ...marker.changes]).filter(
      isIntegrationArtifact,
    )
    if (config.settings && !shared.length) warnings.push("Shared or unrecognized MCP bundle preserved.")
    const actions = [changedFiles.length ? "Removed OpenComms Codex registration." : "uninstall: nothing to remove"]
    return { ok: true, actions, warnings, capabilities, changedFiles }
  } catch (error) {
    return failureReport((error as Error).message, capabilities)
  }
}

export const codexAdapter: HostIntegration = {
  id: "codex",
  name: "Codex",
  scope: "project",
  detect,
  install: async (ctx) => install(ctx, "install"),
  update: async (ctx) => install(ctx, "update"),
  repair: async (ctx) => install(ctx, "repair"),
  async verify(ctx) {
    const result = await detect(ctx)
    if (result.status !== "installed")
      return failureReport(`Verification failed (${result.status}). ${result.issues.join(" ")}`, capabilities)
    return { ok: true, actions: result.details, warnings: [], capabilities, changedFiles: [] }
  },
  uninstall: async (ctx) => uninstallCodex(ctx.projectDir),
}
