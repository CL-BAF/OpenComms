/** Configuration and file verification for the linked OpenCode V1 plugin. */
import {
  OPENCODE_PLUGIN_REL,
  opencodeInstallReport,
  pluginBundleOptions,
  prepareOpencodeInstall,
} from "../../cli/install-opencode.js"
import { projectFile } from "../owned-files.js"
import { compareVersions, getInstalledVersion, prepareIntegrationMarker } from "../versioning.js"
import {
  failureReport,
  noArtifactRemoval,
  missingInstallation,
  type HostIntegration,
  type IntegrationContext,
  type IntegrationDetection,
  type IntegrationReport,
} from "../types.js"

export { OPENCODE_PLUGIN_REL }

const capabilities = {
  delivery: "Linked OpenCode V1 plugin. Prompt acceptance and model response require runtime checks.",
  roleInjection: "system-prompt",
  installation: "Project plugin and configuration. V2 requires a separate plugin API.",
}

async function detect(ctx: IntegrationContext): Promise<IntegrationDetection> {
  const details: string[] = []
  const issues: string[] = []
  const result: IntegrationDetection = {
    status: "broken",
    installedVersion: null,
    currentVersion: ctx.currentVersion,
    details,
    issues,
  }
  try {
    projectFile(ctx.projectDir, ".opencomms/integration.json")
    const plan = prepareOpencodeInstall(ctx.projectDir)
    const marker = getInstalledVersion(ctx.projectDir, "opencode")
    result.installedVersion = marker
    const present = !plan.missing.length
    details.push(`OpenCode V1 plugin ${present ? "present" : "missing"} (${OPENCODE_PLUGIN_REL})`)
    details.push(`Registration ${plan.registered ? "present" : "missing"}. Runtime and authentication unverified.`)
    if (plan.modified.length) {
      issues.push(
        "Edited or unrecognized OpenComms plugin (foreign plugin.js clobber guard). Preserve it before reinstalling.",
      )
    } else if (!present && !plan.registered) {
      return missingInstallation(result, plan.recorded, true)
    } else if (!present || !plan.registered) {
      issues.push(present ? "Plugin registration missing." : "Registered plugin file missing.")
    } else if (plan.outdated.length || (marker && compareVersions(marker, ctx.currentVersion) < 0)) {
      result.status = "outdated"
      issues.push("Update the project plugin to match this build.")
    } else result.status = "installed"
  } catch (error) {
    issues.push((error as Error).message)
  }
  return result
}

function install(ctx: IntegrationContext, action: string): IntegrationReport {
  try {
    const marker = prepareIntegrationMarker(ctx.projectDir, "opencode", {
      version: ctx.currentVersion,
      host_meta: { via: action },
    })
    const outcome = opencodeInstallReport({ targetProject: ctx.projectDir, ...pluginBundleOptions() }, marker.changes)
    if (!outcome.ok) return failureReport(outcome.lines.join("\n"), capabilities)
    return { ok: true, actions: outcome.lines, warnings: [], capabilities, changedFiles: outcome.changedFiles }
  } catch (error) {
    return failureReport((error as Error).message, capabilities)
  }
}

export const opencodeAdapter: HostIntegration = {
  id: "opencode",
  name: "OpenCode",
  scope: "project",
  detect,
  install: async (ctx) => install(ctx, "install"),
  update: async (ctx) => install(ctx, "update"),
  repair: async (ctx) => install(ctx, "repair"),
  async verify(ctx) {
    const result = await detect(ctx)
    if (result.status !== "installed")
      return failureReport(`Verification failed (${result.status}): ${result.issues.join(" ")}`, capabilities)
    return { ok: true, actions: result.details, warnings: [], capabilities, changedFiles: [] }
  },
  async uninstall(ctx) {
    const warnings = ["Shared project state and pins were NOT removed."]
    try {
      projectFile(ctx.projectDir, ".opencomms/integration.json")
      const plan = prepareOpencodeInstall(ctx.projectDir)
      if (plan.modified.length) {
        const message = "Preserved foreign file or edited .opencode/plugins/plugin.js and its registration."
        if (plan.registered || plan.recorded) return failureReport(message, capabilities)
        warnings.push(message)
        return { ok: true, actions: ["uninstall: nothing to remove"], warnings, capabilities, changedFiles: [] }
      }
      if (plan.missing.length && plan.registered && !plan.recorded) {
        return failureReport(
          "Plugin registration has no matching plugin or ownership record. Review the configuration manually.",
          capabilities,
        )
      }
      const marker = prepareIntegrationMarker(ctx.projectDir, "opencode", null)
      const changedFiles = plan.uninstall(marker.changes)
      const actions = changedFiles.length
        ? ["Removed the OpenComms plugin and registration."]
        : [noArtifactRemoval(plan.recorded || marker.changes.length > 0)]
      return { ok: true, actions, warnings, capabilities, changedFiles }
    } catch (error) {
      return failureReport((error as Error).message, capabilities)
    }
  },
}
