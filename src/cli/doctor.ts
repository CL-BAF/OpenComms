/**
 * CLI and GUI diagnostics share IntegrationManager. Checks describe pre-repair
 * state; absent integrations and unbound identities require explicit installation.
 * The manager owns locking.
 */

import { createServer } from "node:net"
import { diagnosticVersion } from "../core/diagnostics.js"
import { createDefaultManager } from "../integrations/registry.js"
import { connectorRows, inspectConnectorHosts, inspectIntegrations } from "../integrations/verification.js"
import { compareVersions } from "../integrations/versioning.js"
import { isMcpRegistrationIssue, MCP_REGISTRATION_ADVICE, PLACEHOLDER_ISSUE } from "../integrations/types.js"
import type { IntegrationManager } from "../integrations/manager.js"
import type { IntegrationContext, IntegrationDetection } from "../integrations/types.js"
import { check, failOf, inspectDoctor, type DoctorCheck, type DoctorReport } from "./doctor-read.js"
import { doctorArgumentIssue } from "./project-options.js"
export {
  commandPathCheck,
  runtimeNodeCheck,
  type DoctorCheckStatus,
  type DoctorCheck,
  type DoctorReport,
} from "./doctor-read.js"

export interface DoctorOptions {
  fix: boolean
  /** Only an explicit port is tested. No client traffic or vendor process is involved. */
  port?: number
}

const PLACEHOLDER_PATTERN = /placeholder/i

function isPlaceholderBroken(detection: IntegrationDetection): boolean {
  // Prefer shared issue constants; retain regex matching for legacy issue records.
  if (detection.issues.includes(PLACEHOLDER_ISSUE)) return true
  return PLACEHOLDER_PATTERN.test([...detection.issues, ...detection.details].join(" "))
}

function hostCheck(id: string, label: string, detection: IntegrationDetection, currentVersion: string): DoctorCheck {
  const row = "host:" + id
  const version = diagnosticVersion(detection.installedVersion)
  if (detection.installedVersion && !version)
    return failOf(row, label, "Invalid integration version. Inspect the project marker before repair.", false)
  if (version && compareVersions(version, currentVersion) > 0)
    return check(row, label, "warn", "Newer integration detected. Use a matching OpenComms build to avoid downgrading.")
  if (detection.recordOnly)
    return check(
      row,
      label,
      "warn",
      `Only an installation record remains. Choose Repair in Integrations or run opencomms install ${id} to restore the files. Choose Uninstall or run opencomms uninstall ${id} to remove the record. Both require an explicit choice.`,
    )
  switch (detection.status) {
    case "installed":
      return check(
        row,
        label,
        "ok",
        "Configuration present" +
          (version ? " (" + version + ")" : "") +
          ". Host trust, authentication and model communication remain unverified.",
      )
    case "absent":
      return {
        id: `host:${id}`,
        label,
        status: "warn",
        detail: `Not installed — run \`opencomms install ${id}\` to add it to this project.`,
        fixable: false,
      }
    case "outdated": {
      return {
        id: `host:${id}`,
        label,
        status: "warn",
        detail: "Configuration or bundle differs from this build. Review and run opencomms doctor --fix.",
        fixable: true,
      }
    }
    case "broken": {
      if (isPlaceholderBroken(detection))
        return failOf(
          row,
          label,
          "Replace the member placeholder using opencomms install-member --host " + id + " --id <member>.",
          false,
        )
      // Adapter text can contain configuration fragments, paths and credentials.
      if (detection.issues.some(isMcpRegistrationIssue)) return failOf(row, label, MCP_REGISTRATION_ADVICE, false)
      const issues = detection.issues.join(" ")
      if (/custom|edited|modified|foreign|mismatched|unsafe|unrecognized|parse|invalid|duplicate JSON/i.test(issues))
        return failOf(
          row,
          label,
          "Review custom, malformed or unsafe files before reinstalling. Preserve your changes.",
          false,
        )
      if (/bundle.*missing.*build|built .* missing|adapter asset/i.test(issues))
        return failOf(row, label, "The packaged adapter is missing. Rebuild or reinstall OpenComms first.", false)
      return failOf(
        row,
        label,
        "Incomplete configuration or missing files. Inspect the project before running opencomms doctor --fix.",
        true,
      )
    }
  }
}

async function portCheck(port: number): Promise<DoctorCheck> {
  const label = "Loopback port"
  return new Promise((resolveCheck) => {
    const server = createServer((client) => client.destroy())
    const failed = (error: NodeJS.ErrnoException) =>
      resolveCheck(
        failOf(
          "port",
          label,
          error.code === "EADDRINUSE"
            ? "127.0.0.1 port " + port + " is in use. Select another port or inspect the existing owner."
            : "Loopback binding failed. Check port permissions and local firewall rules.",
          false,
        ),
      )
    server.once("error", failed)
    try {
      server.listen({ host: "127.0.0.1", port, exclusive: true }, () => {
        server.close((error) =>
          error
            ? failed(error)
            : resolveCheck(check("port", label, "ok", "127.0.0.1 port " + port + " was available at check time.")),
        )
      })
    } catch {
      failed(new Error("Loopback check failed"))
    }
  })
}

export async function doctorReportWithManager(
  projectDir: string,
  opts: DoctorOptions,
  injectedManager?: IntegrationManager,
): Promise<DoctorReport> {
  const fixed: string[] = []
  const unfixable: string[] = []
  const { fix, port } = opts ?? {}
  const invalid = doctorArgumentIssue(projectDir, fix, false, port)
  if (invalid)
    return { ok: false, checks: [failOf(invalid.id, invalid.label, invalid.detail, false)], fixed, unfixable }
  const local = inspectDoctor(projectDir)
  if (!local.available) return { ok: false, checks: local.checks, fixed, unfixable }
  const { target, currentVersion, safeToRepair, checks } = local
  if (port !== undefined) checks.push(await portCheck(port))
  const ctx: IntegrationContext = { projectDir: target, currentVersion: currentVersion ?? "0.0.0" }
  const manager = injectedManager ?? createDefaultManager()
  // An injected registry may contain custom adapters without a verification
  // guide. Production detection supplies both the checks and the stage matrix.
  const snapshot = !injectedManager && currentVersion ? await inspectConnectorHosts(target, undefined, manager) : null
  const repairs: { id: string; expected: "broken" | "outdated" }[] = []
  for (const host of manager.list()) {
    const id = host.id
    if (!/^[a-z][a-z0-9-]{0,48}$/.test(id)) {
      checks.push(
        failOf("host:unknown", "Integration", "Invalid integration identifier. Review the registered adapter.", false),
      )
      continue
    }
    try {
      const detection = snapshot?.hosts.find((h) => h.id === id)?.detection ?? (await manager.detect(ctx, id))
      const row = hostCheck(id, host.name, detection, ctx.currentVersion)
      if (host.scope !== "project" || !safeToRepair) row.fixable = false
      checks.push(row)
      if (!fix || detection.recordOnly || detection.status === "absent" || detection.status === "installed") continue
      if (isPlaceholderBroken(detection))
        unfixable.push(id + ": run opencomms install-member --host " + id + " --id <member> in the intended project.")
      else if (!row.fixable) unfixable.push(id + ": review project integrity and configuration before repair.")
      else repairs.push({ id, expected: detection.status })
    } catch {
      checks.push(failOf("host:" + id, host.name, "Detection failed. Inspect project configuration.", false))
    }
  }
  for (const { id, expected } of repairs) {
    const action = expected === "outdated" ? "update" : "repair"
    try {
      const report = await manager.repairIfPresent(ctx, id, expected)
      const after = report.ok ? await manager.detect(ctx, id) : null
      if (after && after.issues.length === 1 && isPlaceholderBroken(after)) {
        unfixable.push(
          id +
            ": files restored. Run opencomms install-member --host " +
            id +
            " --id <member> in the intended project.",
        )
        continue
      }
      if (after?.status === "installed") {
        fixed.push((expected === "outdated" ? "updated " : "repaired ") + id + ": local configuration rechecked.")
        continue
      }
    } catch {
      // Never echo an adapter exception, command line, or config file into the report.
    }
    unfixable.push(id + ": could not " + action + " " + id + ". Inspect the project before retrying.")
  }
  // Keep the documented pre-repair checks. A repair can also change the shared
  // profile server, so refresh the whole display after any attempted write.
  const connectors = snapshot
    ? repairs.length
      ? (await inspectIntegrations(target, undefined, manager)).connectors
      : connectorRows(snapshot, local.preparation)
    : undefined
  return {
    ok: checks.every((c) => c.status !== "fail") && !unfixable.length,
    checks,
    fixed,
    unfixable,
    ...(connectors ? { connectors } : {}),
  }
}

export async function doctorReport(projectDir: string, opts: DoctorOptions): Promise<DoctorReport> {
  return doctorReportWithManager(projectDir, opts)
}
