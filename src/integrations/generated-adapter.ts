/** Shared lifecycle for project-local generated bundles whose files must remain operator editable. */
import { projectFile, removeEmptyDirectory, type prepareOwnedFiles } from "./owned-files.js"
import {
  failureReport,
  noArtifactRemoval,
  missingInstallation,
  type HostIntegration,
  type IntegrationContext,
  type IntegrationDetection,
  type IntegrationReport,
} from "./types.js"
import { compareVersions, getInstalledVersion, prepareIntegrationMarker } from "./versioning.js"

interface GeneratedIntegration {
  id: "chatgpt" | "claude-desktop"
  name: string
  directory: string
  subdirectories?: string[]
  files: Record<string, string>
  capabilities: Record<string, string>
  details: string[]
  removalAdvice: string
  prepare: (projectDir: string, action: "detect" | "install" | "uninstall") => ReturnType<typeof prepareOwnedFiles>
}

export function generatedAdapter(options: GeneratedIntegration): HostIntegration {
  const { id, name, directory, capabilities } = options

  async function detect(ctx: IntegrationContext): Promise<IntegrationDetection> {
    const details = [...options.details]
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
      const marker = getInstalledVersion(ctx.projectDir, id)
      result.installedVersion = marker
      const plan = options.prepare(ctx.projectDir, "detect")
      const files = Object.entries(options.files)
      if (plan.missing.length === files.length) {
        // A recorded Desktop bundle already required an explicit repair on older clients.
        return missingInstallation(result, plan.recorded, id !== "claude-desktop" || !plan.recorded)
      }
      for (const [relativePath, label] of files) {
        const path = `${directory}/${relativePath}`
        if (plan.missing.includes(path)) issues.push(`${label} missing (${path})`)
        else if (plan.modified.includes(path))
          issues.push(`${label} contains local changes or unrecognized content. Preserve ${path} before retrying.`)
        else details.push(`${label} present (${path})`)
      }
      if (!issues.length) {
        if (plan.outdated.length || (marker && compareVersions(marker, ctx.currentVersion) < 0)) {
          result.status = "outdated"
          issues.push("Update the generated files to match this build.")
        } else result.status = "installed"
      }
    } catch (error) {
      issues.push((error as Error).message)
    }
    return result
  }

  function install(ctx: IntegrationContext, action: string): IntegrationReport {
    try {
      const marker = prepareIntegrationMarker(ctx.projectDir, id, {
        version: ctx.currentVersion,
        host_meta: { via: action },
      })
      const changedFiles = options.prepare(ctx.projectDir, "install").install(marker.changes)
      const actions = [changedFiles.length ? `Generated ${changedFiles.join(", ")}` : `${directory} already current.`]
      return { ok: true, actions, warnings: [...options.details], capabilities, changedFiles }
    } catch (error) {
      return failureReport((error as Error).message, capabilities)
    }
  }

  return {
    id,
    name,
    scope: "project",
    detect,
    install: async (ctx) => install(ctx, "install"),
    update: async (ctx) => install(ctx, "update"),
    repair: async (ctx) => install(ctx, "repair"),
    async verify(ctx) {
      const result = await detect(ctx)
      if (result.status !== "installed")
        return failureReport(`File verification failed (${result.status}). ${result.issues.join(" ")}`, capabilities)
      return {
        ok: true,
        actions: result.details,
        warnings: ["Only local files verified. Runtime, login and model behavior remain unverified."],
        capabilities,
        changedFiles: [],
      }
    },
    async uninstall(ctx) {
      try {
        const marker = prepareIntegrationMarker(ctx.projectDir, id, null)
        const plan = options.prepare(ctx.projectDir, "uninstall")
        const changedFiles = plan.uninstall(marker.changes)
        const warnings = [options.removalAdvice, "Shared project state and pins were NOT removed."]
        if (changedFiles.length > 0 && plan.recorded) {
          try {
            for (const subdir of options.subdirectories ?? [])
              removeEmptyDirectory(ctx.projectDir, `${directory}/${subdir}`)
            if (removeEmptyDirectory(ctx.projectDir, directory))
              changedFiles.splice(0, changedFiles.length, `${directory}/`)
            else warnings.push(`Additional files in ${directory} were preserved.`)
          } catch {
            warnings.push(
              `Generated files removed. Inspect ${directory} before deleting the remaining directories manually.`,
            )
          }
        }
        const actions = [
          changedFiles.length > 0
            ? `Removed ${changedFiles.join(", ")}`
            : noArtifactRemoval(plan.recorded || marker.changes.length > 0),
        ]
        return { ok: true, actions, warnings, capabilities, changedFiles }
      } catch (error) {
        return failureReport((error as Error).message, capabilities)
      }
    },
  }
}
