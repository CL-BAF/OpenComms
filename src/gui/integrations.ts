/** Shared HTTP/stdio integration layer. Only integrationAction can mutate a project. */

import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { diagnosticVersion, inspectProjectDocuments } from "../core/diagnostics.js"
import { LEGACY_STATE_DIR, MIGRATION_MARKER, STATE_FILE, STATE_DIR } from "../core/types.js"
import type { IntegrationManager } from "../integrations/manager.js"
import { projectFile, readProjectFile } from "../integrations/owned-files.js"
import { createDefaultManager } from "../integrations/registry.js"
import { adapterPackageIssue } from "../integrations/package-health.js"
import {
  isMcpRegistrationIssue,
  MCP_REGISTRATION_ADVICE,
  PLACEHOLDER_ISSUE,
  type IntegrationContext,
  type IntegrationDetection,
  type IntegrationReport,
} from "../integrations/types.js"
import { compareVersions, readIntegrationMarkers } from "../integrations/versioning.js"
import {
  inspectIntegrations,
  integrationMetadataIssue,
  type ConnectorVerification,
} from "../integrations/verification.js"
import { VERSION } from "../version.js"

export const LIFECYCLE_ACTIONS = ["install", "update", "repair", "verify", "uninstall"] as const
export type LifecycleAction = (typeof LIFECYCLE_ACTIONS)[number]

export interface IntegrationHostView {
  id: string
  name: string
  scope: string
  status: IntegrationDetection["status"]
  installedVersion: string | null
  currentVersion: string
  details: string[]
  issues: string[]
  requires_member: boolean
  actions: Record<"install" | "update" | "repair" | "verify" | "uninstall", boolean>
  verification: ConnectorVerification
  onboarding: {
    application: "detected" | "not_detected" | "unknown"
    configuration: "configured" | "needs_attention"
    connection: "runtime_contact_observed" | "unknown"
    authentication: "unknown"
    round_trip: "unverified"
    detail: string
  }
}

export interface IntegrationsOverview {
  project: string
  currentVersion: string
  hosts: IntegrationHostView[]
  metadata_issue: string | null
  connectors: ConnectorVerification[]
}

export interface BootstrapDecision {
  connectors: ConnectorVerification[]
  provider: string | null
  integration: "current" | "absent" | "outdated" | "broken" | "migration_required" | "incompatible"
  action: "continue" | "install" | "update" | "repair"
  message: string
}

function ctxFor(projectDir: string): IntegrationContext {
  return { projectDir: resolve(projectDir), currentVersion: VERSION }
}

// Detection exceptions can include parser excerpts, native paths and untrusted
// configuration. Keep only controlled descriptions and never echo those values.
function issuesFor(result: IntegrationDetection): string[] {
  const issues = new Set<string>()
  for (const issue of result.issues) {
    if (issue === PLACEHOLDER_ISSUE) issues.add(PLACEHOLDER_ISSUE)
    else if (isMcpRegistrationIssue(issue)) issues.add(MCP_REGISTRATION_ADVICE)
    else if (/missing|absent/i.test(issue)) issues.add("A required registration, hook or project file is missing.")
    else if (/modified|edited|foreign|unrecognized|local changes|conflict/i.test(issue))
      issues.add("Custom or conflicting files detected. Preserve them before repair.")
    else if (/unsafe|regular file|symlink/i.test(issue))
      issues.add("Check for linked paths and non-regular files. Use the original project directory.")
    else if (/legacy|update/i.test(issue)) issues.add("Check the installed build and update the project files.")
    else issues.add("Check local configuration syntax and access permissions with opencomms doctor.")
  }
  return Array.from(issues)
}

function projectActionState(
  detection: IntegrationDetection,
  marker: string | null,
  projectScope: boolean,
  uninstall: boolean,
) {
  const { status } = detection
  const installedVersion = diagnosticVersion(detection.installedVersion)
  const mismatch = !!detection.installedVersion && (!installedVersion || compareVersions(installedVersion, VERSION) > 0)
  // A mismatched MCP registration blocks both adapter writes and removal.
  const mutable = !mismatch && !marker && projectScope && !detection.issues.some(isMcpRegistrationIssue)
  const issues = issuesFor(detection)
  if (marker) issues.push(marker)
  if (mismatch)
    issues.push("This integration has a newer or incompatible version. Use its matching build to manage it.")
  const memberOnly = issues.length === 1 && issues.includes(PLACEHOLDER_ISSUE)
  return {
    status,
    installedVersion,
    issues,
    requires_member: memberOnly,
    actions: {
      install: mutable && status === "absent",
      update: mutable && status === "outdated",
      repair: mutable && status === "broken" && !memberOnly,
      verify: mutable && status === "installed",
      uninstall: mutable && uninstall && status !== "absent",
    },
  }
}

async function integrationScan(projectDir: string, managedAgents?: unknown) {
  const project = resolve(projectDir)
  const result = await inspectIntegrations(project, managedAgents)
  const marker = result.marker
  const affected = new Map<string, string>()
  const hosts = result.hosts.map(
    ({ id, name, scope, detection, verification, uninstall, packageIssue }): IntegrationHostView => {
      const state = projectActionState(detection, marker, scope === "project", uninstall)
      if (packageIssue) {
        // Repair would copy from this broken package. Independent removal can
        // still be safe, so let the selected adapter check it on request.
        state.actions.repair = false
        state.requires_member = false
        state.issues = [packageIssue]
        affected.set(id, name)
      }
      // The adapter issue doubles as an instruction to register a member.
      // Keep it out of the operator's next steps until the project is ready.
      if (
        state.issues.includes(PLACEHOLDER_ISSUE) &&
        (!state.requires_member || ((id === "codex" || id === "claude-code") && !verification.binding_guidance))
      ) {
        state.requires_member = false
        state.issues = state.issues.map((issue) =>
          issue === PLACEHOLDER_ISSUE ? "Member registration pending. Review other integration issues first." : issue,
        )
      }
      return {
        id,
        name,
        scope,
        ...state,
        currentVersion: VERSION,
        details: detection.details,
        verification,
        onboarding: {
          application: verification.application,
          configuration: verification.stages.configuration_validated === true ? "configured" : "needs_attention",
          connection: "unknown",
          authentication: "unknown",
          round_trip: "unverified",
          detail: verification.detail,
        },
      }
    },
  )
  const overview = { project, currentVersion: VERSION, hosts, metadata_issue: marker, connectors: result.connectors }
  return { overview, affected }
}

export async function integrationsOverview(projectDir: string, managedAgents?: unknown): Promise<IntegrationsOverview> {
  return (await integrationScan(projectDir, managedAgents)).overview
}

/** A marker alone cannot verify files, runtime reachability or sign-in. */
export function integrationsListSync(projectDir: string | null) {
  if (!projectDir) return []
  const project = resolve(projectDir)
  const markers = readIntegrationMarkers(project)
  return createDefaultManager()
    .list()
    .map((adapter) => {
      const installedVersion = diagnosticVersion(markers?.integrations[adapter.id]?.version)
      return {
        id: adapter.id,
        name: adapter.name,
        status: "unknown",
        installedVersion,
        currentVersion: VERSION,
        issues: [
          installedVersion
            ? "A version marker exists. Check the files in Integrations."
            : "Use Integrations for a full configuration check.",
        ],
      }
    })
}

// Keep short option names useful while excluding pasted command lines, paths or credentials.
function optionLabel(input: string): string {
  return /^[a-z][a-z-]{0,15}$/.test(input) && !/^(?:sk-|token|secret|password|bearer)/.test(input)
    ? JSON.stringify(input)
    : "[invalid]"
}

/** Validate host and lifecycle action before invoking adapter code. */
export async function integrationAction(
  projectDir: string,
  id: string,
  action: string,
  expected?: unknown,
): Promise<IntegrationReport> {
  if (!(LIFECYCLE_ACTIONS as readonly string[]).includes(action)) {
    return {
      ok: false,
      actions: [],
      warnings: [`Unknown action ${optionLabel(action)}. Choose ${LIFECYCLE_ACTIONS.join(", ")}.`],
      capabilities: {},
      changedFiles: [],
    }
  }
  const manager: IntegrationManager = createDefaultManager()
  const adapter = manager.get(id)
  if (!adapter) {
    return {
      ok: false,
      actions: [],
      warnings: [`Unknown integration ${optionLabel(id)}. Select an installable host.`],
      capabilities: {},
      changedFiles: [],
    }
  }
  const ctx = ctxFor(projectDir)
  const verb = action as LifecycleAction
  if (verb === "install" || verb === "update" || verb === "repair") {
    const damaged = adapterPackageIssue(id)
    if (damaged) return { ok: false, actions: [], warnings: [damaged], capabilities: {}, changedFiles: [] }
  }
  const changed =
    "The selected integration changed. Refresh Integrations and review the current project files before continuing."
  const report = await manager.runProjectAction(ctx, id, verb, (detection) => {
    const state = projectActionState(
      detection,
      integrationMetadataIssue(ctx.projectDir),
      adapter.scope === "project",
      !!adapter.uninstall,
    )
    // Older callers could install when only a record survived. Keep this
    // limited to those states under the same project and version checks.
    const legacyInstall =
      verb === "install" &&
      expected === undefined &&
      detection.recordOnly &&
      detection.legacyInstall &&
      state.actions.repair
    if (
      expected !== undefined &&
      (!expected ||
        typeof expected !== "object" ||
        Array.isArray(expected) ||
        !("status" in expected) ||
        expected.status !== state.status ||
        !("installed_version" in expected) ||
        expected.installed_version !== state.installedVersion)
    )
      return changed
    if (!state.actions[verb] && !legacyInstall) return detection.issues.find(isMcpRegistrationIssue) ?? changed
    return null
  })
  if (report.ok) return report
  // Some hosts can remove their entries even when the package is damaged.
  // Check package health only after a failed removal and preserve the stale-view guard.
  const packageIssue = verb === "uninstall" ? adapterPackageIssue(id) : null
  // Adapter failures may include parser excerpts, machine paths or arbitrary user configuration.
  const reason = report.warnings.includes(changed)
    ? changed
    : packageIssue ||
      issuesFor({ status: "broken", details: [], issues: report.warnings }).join(" ") ||
      "Check opencomms doctor before retrying."
  return { ok: false, actions: [], warnings: [reason], capabilities: {}, changedFiles: [] }
}

type Advice = Omit<BootstrapDecision, "connectors">

function projectAdvice({ project, hosts, metadata_issue: marker }: IntegrationsOverview): Advice {
  const documents = inspectProjectDocuments(project)
  if (
    !documents ||
    ![documents.state.status, documents.orchestration.status].every((value) => value === "ok" || value === "absent")
  )
    return {
      provider: null,
      integration: "incompatible",
      action: "continue",
      message:
        "Project state could not be validated. Preserve the original files and run opencomms doctor before changing integrations.",
    }
  if (documents.state.status === "absent") {
    try {
      if (!existsSync(projectFile(project, STATE_DIR + "/" + MIGRATION_MARKER))) {
        const legacy = readProjectFile(project, LEGACY_STATE_DIR + "/" + STATE_FILE)
        if (legacy !== null) {
          const parsed: unknown = JSON.parse(legacy)
          if (!parsed || typeof parsed !== "object" || !("schema_version" in parsed) || parsed.schema_version !== 1)
            throw new Error("Unsupported legacy schema")
          return {
            provider: null,
            integration: "migration_required",
            action: "continue",
            message:
              "Legacy v1 state detected. Back it up and verify migration eligibility before the next normal coordinator load.",
          }
        }
      }
    } catch {
      return {
        provider: null,
        integration: "incompatible",
        action: "continue",
        message:
          "The legacy state is unreadable, unsafe or incompatible. Preserve the original and inspect it with opencomms doctor.",
      }
    }
  }
  if (marker) return { provider: null, integration: "incompatible", action: "repair", message: marker }

  // Select an existing usable provider before suggesting an optional install.
  const configured = hosts.find((h) => h.verification.stages.configuration_validated === true)
  if (configured)
    return {
      provider: configured.id,
      integration: "current",
      action: "continue",
      message: configured.name + " project files are current. " + configured.verification.detail,
    }
  // Prefer actionable registrations over an old record for a removed host.
  const attention =
    hosts.find((h) => h.status !== "absent" && h.verification.stages.configuration_detected) ??
    hosts.find((h) => h.status !== "absent")
  if (!attention)
    return {
      provider: null,
      integration: "absent",
      action: "install",
      message:
        "Project integrations are not installed. Select the host you use, review project trust and confirm a targeted exchange.",
    }
  if (attention.installedVersion && compareVersions(attention.installedVersion, VERSION) > 0)
    return {
      provider: attention.id,
      integration: "incompatible",
      action: "continue",
      message: "Use the matching build for the newer " + attention.name + " integration.",
    }
  const update = attention.status === "outdated"
  return {
    provider: attention.id,
    integration: update ? "outdated" : "broken",
    action: update ? "update" : attention.actions.repair ? "repair" : "continue",
    message: attention.name + " needs attention. " + attention.verification.detail,
  }
}

/** Offer provider-specific choices without installing, migrating or starting a coordinator. */
export async function projectBootstrap(projectDir: string, managedAgents?: unknown): Promise<BootstrapDecision> {
  const { overview, affected } = await integrationScan(projectDir, managedAgents)
  const advice = projectAdvice(overview)
  // Keep a working choice available. Mention shared package damage once, without
  // repeating the per-host diagnostics or hiding migration and version warnings.
  if (affected.size && advice.provider && ["current", "broken", "outdated"].includes(advice.integration)) {
    const selectedAffected = affected.has(advice.provider)
    if (!selectedAffected || affected.size > 1) {
      const notice = "Rebuild or reinstall OpenComms to restore setup for " + [...affected.values()].join(", ") + "."
      advice.message = selectedAffected ? notice : advice.message + " " + notice
    }
  }
  return { ...advice, connectors: overview.connectors }
}
