/** Project scope permits file changes; machine scope is detection-only in the GUI. */

export type IntegrationScope = "project" | "machine"

export type IntegrationStatus = "absent" | "installed" | "outdated" | "broken"

export interface IntegrationContext {
  projectDir: string
  /** Current package version (e.g. "1.3.1") — compared against the marker. */
  currentVersion: string
}

export interface IntegrationDetection {
  status: IntegrationStatus
  /** No host files or registration survive. Restoration requires an explicit choice. */
  recordOnly?: true
  /** Older clients offered Install on a subset of these states. */
  legacyInstall?: true
  installedVersion?: string | null
  currentVersion?: string | null
  details: string[]
  issues: string[]
}

export interface IntegrationReport {
  ok: boolean
  actions: string[]
  warnings: string[]
  capabilities: Record<string, string>
  changedFiles: string[]
}

export interface HostIntegration {
  id: string
  name: string
  scope: IntegrationScope
  detect(ctx: IntegrationContext): Promise<IntegrationDetection>
  install(ctx: IntegrationContext): Promise<IntegrationReport>
  update(ctx: IntegrationContext): Promise<IntegrationReport>
  repair(ctx: IntegrationContext): Promise<IntegrationReport>
  verify(ctx: IntegrationContext): Promise<IntegrationReport>
  /**
   * Remove ONLY OpenComms-owned entries (never state.json, pins/, or
   * unrelated user config). Idempotent: already-absent => ok:true no-op.
   * Report.changedFiles[] = exactly what was removed; Report.warnings[]
   * carries the standing caveat that state.json and pins/ are shared project
   * state and intentionally survive. Optional: adapters without it report
   * "uninstall unsupported by <id>" at the manager layer.
   */
  uninstall?(ctx: IntegrationContext): Promise<IntegrationReport>
}

/**
 * The ENTIRE issue string adapters emit for the unreplaced member-env
 * placeholder (structural contract): doctor checks
 * `issues.includes(PLACEHOLDER_ISSUE)` — never text matching against
 * arbitrary content. Adapters MUST emit this constant verbatim; doctor's
 * /placeholder/i test survives only as a legacy fallback.
 */
export const PLACEHOLDER_ISSUE = "member env placeholder not replaced — run opencomms install-member"

/** Classify the adapter's registration warning without exposing its settings or file paths. */
export function isMcpRegistrationIssue(issue: string): boolean {
  return /^Custom or mismatched OpenComms (?:MCP settings|entry) in /.test(issue)
}
export const MCP_REGISTRATION_ADVICE =
  "Check the project path, host, command and environment in the MCP registration. A copied or moved project may still point to the original folder. Preserve your changes."

export function emptyDetection(overrides: Partial<IntegrationDetection> = {}): IntegrationDetection {
  return {
    status: "absent",
    installedVersion: null,
    currentVersion: null,
    details: [],
    issues: [],
    ...overrides,
  }
}

/** Use only when detection found no host-specific files or registrations.
 * A shared server or receipt alone cannot identify an installed host. */
export function missingInstallation(
  result: IntegrationDetection,
  recorded: boolean,
  legacyInstall: boolean,
): IntegrationDetection {
  if (!recorded && !result.installedVersion) return { ...result, status: "absent" }
  return {
    ...result,
    status: "broken",
    recordOnly: true,
    ...(legacyInstall ? { legacyInstall: true as const } : {}),
    issues: ["The recorded integration files are missing."],
  }
}

/** Marker and receipt files are internal metadata, excluded from changedFiles. */
export function noArtifactRemoval(recorded: boolean): string {
  return recorded ? "Removed the saved integration record. No host files remained." : "uninstall: nothing to remove"
}

export function failureReport(message: string, capabilities: Record<string, string> = {}): IntegrationReport {
  return {
    ok: false,
    actions: [],
    warnings: [message],
    capabilities,
    changedFiles: [],
  }
}
