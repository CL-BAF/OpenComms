/**
 * CLI and GUI diagnostics share IntegrationManager. Checks describe pre-repair
 * state; absent integrations and unbound identities require explicit installation.
 * The manager owns locking.
 */

import { accessSync, constants, existsSync, lstatSync, readdirSync, realpathSync, statSync } from "node:fs"
import { createServer } from "node:net"
import { delimiter, isAbsolute, join, resolve } from "node:path"
import { isSea } from "node:sea"
import { checkPrivateDirectory } from "../core/atomic-file.js"
import { diagnosticVersion, inspectProjectDocuments } from "../core/diagnostics.js"
import { LEGACY_STATE_DIR, MIGRATION_MARKER, STATE_DIR, STATE_FILE, type State } from "../core/types.js"
import {
  LEGACY_MEMBER_PIN_FILE,
  MEMBER_PINS_DIR,
  loadProjectPin,
  loadMemberPin,
  type PinnedMember,
} from "../mcp/identity.js"
import { codexConfiguration, detectCodex } from "../adapters/codex/install.js"
import { detectClaudeCode } from "../adapters/claude-code/install.js"
import { serverConfiguration } from "../adapters/claude-code/config.js"
import { detectChatGptDesktop } from "../adapters/chatgpt/install.js"
import { REVIEW_PROJECT } from "./join-command.js"
import { VERSION } from "../version.js"
import { createDefaultManager } from "../integrations/registry.js"
import { geminiDefaultMember } from "../integrations/adapters/gemini-cli.js"
import { inspectIntegrations, type ConnectorVerification } from "../integrations/verification.js"
import { compareVersions, integrationFilePath, readIntegrationMarkers } from "../integrations/versioning.js"
import { executableOnPath, MEMBER_PLACEHOLDER } from "../integrations/shared-artifacts.js"
import { PLACEHOLDER_ISSUE } from "../integrations/types.js"
import type { IntegrationManager } from "../integrations/manager.js"
import type { IntegrationContext, IntegrationDetection } from "../integrations/types.js"

export type DoctorCheckStatus = "ok" | "warn" | "fail"
export interface DoctorOptions {
  fix: boolean
  /** Only an explicit port is tested. No client traffic or vendor process is involved. */
  port?: number
}

export interface DoctorCheck {
  id: string
  label: string
  status: DoctorCheckStatus
  detail: string
  fixable: boolean
}

export interface DoctorReport {
  ok: boolean
  checks: DoctorCheck[]
  fixed: string[]
  unfixable: string[]
  /** Passive pre-repair observations for the default registry. */
  connectors?: ConnectorVerification[]
}

const PLACEHOLDER_PATTERN = /placeholder/i

function isPlaceholderBroken(detection: IntegrationDetection): boolean {
  // Prefer shared issue constants; retain regex matching for legacy issue records.
  if (detection.issues.includes(PLACEHOLDER_ISSUE)) return true
  return PLACEHOLDER_PATTERN.test([...detection.issues, ...detection.details].join(" "))
}

function failOf(id: string, label: string, detail: string, fixable: boolean): DoctorCheck {
  return { id, label, status: "fail", detail, fixable }
}

function check(id: string, label: string, status: DoctorCheckStatus, detail: string): DoctorCheck {
  return { id, label, status, detail, fixable: false }
}

function hostCheck(id: string, label: string, detection: IntegrationDetection, currentVersion: string): DoctorCheck {
  const row = "host:" + id
  const version = diagnosticVersion(detection.installedVersion)
  if (detection.installedVersion && !version)
    return failOf(row, label, "Invalid integration version. Inspect the project marker before repair.", false)
  if (version && compareVersions(version, currentVersion) > 0)
    return check(row, label, "warn", "Newer integration detected. Use a matching OpenComms build to avoid downgrading.")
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

function machineCheck(
  id: string,
  label: string,
  probe: () => { detected: boolean; version: string | null },
  missingDetail: string,
): DoctorCheck {
  try {
    const found = probe()
    if (found.detected) {
      return {
        id,
        label,
        status: "ok",
        detail: "Executable on PATH. Version and runtime permissions unverified.",
        fixable: false,
      }
    }
    return { id, label, status: "warn", detail: missingDetail, fixable: false }
  } catch {
    return check(id, label, "warn", "Detection failed. Check PATH and local permissions.")
  }
}

function documentCheck(id: string, label: string, status: string): DoctorCheck {
  switch (status) {
    case "absent":
      return check(id, label, "ok", "No document yet. This is normal in a fresh project.")
    case "ok":
      return check(id, label, "ok", "Document format and project identity checked.")
    case "busy":
      return check(id, label, "warn", "The document changed during inspection. Retry after updates settle.")
    case "wrong_project":
      return failOf(id, label, "Project identity differs. Reopen the original project and preserve both copies.", false)
    case "invalid":
      return failOf(
        id,
        label,
        "Malformed data or unsupported schema. Preserve the file and restore a verified backup with its matching build.",
        false,
      )
    default:
      return failOf(id, label, "Check access, file size and links. Use the original project directory.", false)
  }
}

function pinsCheck(projectDir: string, state?: State): DoctorCheck {
  const label = "Member pins"
  const id = "pins"
  const invalid = () =>
    failOf(id, label, "Invalid pin or project binding. Inspect .opencomms/pins before re-registering.", false)
  const mismatch = () =>
    failOf(
      id,
      label,
      "Host, member or native session IDs conflict. Verify the current session and previous binding before changing it.",
      false,
    )
  try {
    const base = join(projectDir, STATE_DIR)
    const folder = join(base, MEMBER_PINS_DIR)
    checkPrivateDirectory(folder)
    const pins = new Map<string, PinnedMember>()
    if (existsSync(folder)) {
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        if (!entry.name.endsWith(".json")) continue
        if (!entry.isFile() || lstatSync(join(folder, entry.name)).nlink !== 1) return invalid()
        const pin = loadMemberPin(projectDir, entry.name.slice(0, -5))
        if (!pin?.host) return invalid()
        pins.set(pin.member_id, pin)
      }
    }
    const legacy = lstatSync(join(base, LEGACY_MEMBER_PIN_FILE), { throwIfNoEntry: false })
    if (legacy) {
      if (!legacy.isFile() || legacy.nlink !== 1) return invalid()
      const pin = loadProjectPin(projectDir)
      if (!pin) return invalid()
      const existing = pins.get(pin.member_id)
      if (!existing) pins.set(pin.member_id, pin)
      else if (
        (pin.host && existing.host !== pin.host) ||
        (existing.host_session_id && pin.host_session_id && pin.host_session_id !== existing.host_session_id)
      )
        return mismatch()
    }

    let unbound = 0,
      missing = 0,
      stale = 0
    const native = new Map<string, string>()
    const owners = new Map<string, string>()
    const verify = (id: string, host?: string, session?: string | null) => {
      if (!host || !session) return true
      const binding = JSON.stringify([host, session])
      if ((native.has(binding) && native.get(binding) !== id) || (owners.has(id) && owners.get(id) !== binding))
        return false
      native.set(binding, id)
      owners.set(id, binding)
      return true
    }
    for (const pin of pins.values()) if (!verify(pin.member_id, pin.host, pin.host_session_id)) return mismatch()
    for (const channel of Object.values(state?.channels ?? {})) {
      for (const member of channel.members) {
        if (member.surface !== "mcp") continue
        const pin = pins.get(member.session_id)
        if (!pin) missing++
        if (
          (pin?.host && pin.host !== member.host) ||
          (pin?.host_session_id && member.host_session_id && pin.host_session_id !== member.host_session_id) ||
          !verify(member.session_id, member.host, member.host_session_id)
        )
          return mismatch()
        if (member.stale) stale++
      }
    }
    for (const pin of pins.values()) if (!owners.has(pin.member_id)) unbound++
    const defaults: [string, () => string | undefined][] = [
      ["claude-code", () => serverConfiguration(projectDir).member],
      ["codex", () => codexConfiguration(projectDir).settings?.member],
      ["gemini-cli", () => geminiDefaultMember(projectDir)],
    ]
    for (const [host, read] of defaults) {
      try {
        const member = read()
        if (member && member !== MEMBER_PLACEHOLDER) {
          const pin = pins.get(member)
          if (!pin) missing++
          else if (pin.host && pin.host !== host) return mismatch()
        }
      } catch {
        // Malformed host files are reported in the integration-specific checks.
      }
    }
    if (!pins.size || unbound || missing || stale)
      return check(
        id,
        label,
        "warn",
        pins.size +
          " pins, " +
          unbound +
          " unbound, " +
          missing +
          " references without pins, " +
          stale +
          " stale memberships. Verify host identity before opencomms install-member.",
      )
    return check(id, label, "ok", pins.size + " local pin records checked. Runtime identity remains unverified.")
  } catch {
    return invalid()
  }
}

/** No probe file, directory creation or permission changes during a read-only inspection. */
function permsCheck(projectDir: string): DoctorCheck {
  const dir = join(projectDir, STATE_DIR)
  const label = "Filesystem permissions"
  try {
    const path = existsSync(dir) ? dir : projectDir
    accessSync(path, constants.R_OK | constants.W_OK | constants.X_OK)
    if (path === dir && process.platform !== "win32" && lstatSync(path).mode & 0o022)
      return check("perms", label, "warn", "Other accounts may write .opencomms. Review directory permissions.")
    return check("perms", label, "ok", "Access check passed. No write attempted.")
  } catch {
    return failOf("perms", label, "Check read, write and directory traversal permissions for this project.", false)
  }
}

async function portCheck(port: number): Promise<DoctorCheck> {
  const label = "Loopback port"
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    return failOf("port", label, "Choose a TCP port from 1 to 65535.", false)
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

// Keep this floor in sync with package.json engines.node. The SEA build
// toolchain has a separate exact pin. Hook executables are checked passively.
const MIN_NODE = "22.14.0"
export function runtimeNodeCheck(nodeVersion: string, embedded: boolean): DoctorCheck {
  const version = diagnosticVersion(nodeVersion)
  const supported = version && !version.includes("-") && compareVersions(version, MIN_NODE) >= 0
  return check(
    "runtime:node",
    "Node.js",
    supported ? "ok" : "fail",
    (embedded ? "Embedded Node " : "Running Node ") +
      (version ?? "unknown") +
      ". OpenComms requires Node " +
      MIN_NODE +
      " or newer." +
      (supported
        ? ""
        : embedded
          ? " Reinstall a supported standalone build."
          : " Upgrade Node before repairing this project."),
  )
}

/** Look for competing command locations without reading or executing their contents. */
export function commandPathCheck(pathEnv: string): DoctorCheck {
  const windows = process.platform === "win32"
  const names = windows
    ? ["opencomms.exe", "opencomms.cmd", "opencomms.ps1", "opencomms.bat", "opencomms.com"]
    : ["opencomms"]
  const commands = new Set<string>()
  for (const entry of pathEnv.split(delimiter)) {
    const dir = entry.replace(/^"(.*)"$/, "$1")
    if (!isAbsolute(dir) || (windows && !/^[a-z]:[\\/]/i.test(dir))) continue
    for (const name of names) {
      try {
        const file = join(dir, name)
        if (!statSync(file).isFile()) continue
        accessSync(file, constants.X_OK)
        const canonical = realpathSync.native(file)
        // Windows npm generates both cmd and PowerShell launchers for one command.
        commands.add(windows ? canonical.toLowerCase().replace(/\.(?:cmd|ps1)$/, ".cmd") : canonical)
        if (commands.size > 1)
          return check(
            "machine:opencomms",
            "OpenComms command",
            "warn",
            "Multiple OpenComms commands on PATH. Check which build runs before updating or repairing integrations.",
          )
      } catch {
        // Missing or inaccessible file. Never print command paths or filesystem errors.
      }
    }
  }
  return check(
    "machine:opencomms",
    "OpenComms command",
    commands.size ? "ok" : "warn",
    commands.size
      ? "One command location on PATH. Version unverified."
      : "No command found on PATH. Use the full executable path, a local npm command or the compiled CLI directly.",
  )
}

function environmentChecks(): DoctorCheck[] {
  return [
    runtimeNodeCheck(process.versions.node, isSea()),
    commandPathCheck(process.env.PATH ?? ""),
    check(
      "machine:platform",
      "Operating system",
      ["linux", "win32"].includes(process.platform) ? "ok" : "warn",
      "Running on " + process.platform + ". Desktop and installer verification is platform-specific.",
    ),
    machineCheck(
      "machine:node",
      "Hook runtime",
      () => ({ detected: executableOnPath("node"), version: null }),
      "Node is absent from PATH. Project hooks and stdio integrations need an accessible Node executable.",
    ),
    machineCheck(
      "machine:codex",
      "Codex CLI",
      detectCodex,
      "Codex absent from PATH. Verify project trust before enabling MCP.",
    ),
    machineCheck(
      "machine:claude-code",
      "Claude Code CLI",
      detectClaudeCode,
      "Claude Code absent from PATH. Verify hook and MCP permissions in the existing session.",
    ),
    machineCheck(
      "machine:gemini-cli",
      "Gemini CLI",
      () => ({ detected: executableOnPath("gemini"), version: null }),
      "Gemini absent from PATH. Verify project and extension trust before use.",
    ),
    machineCheck(
      "machine:opencode",
      "OpenCode",
      () => ({ detected: executableOnPath("opencode"), version: null }),
      "OpenCode absent from PATH. Linked delivery requires an approved project plugin.",
    ),
    machineCheck(
      "machine:chatgpt",
      "ChatGPT Desktop",
      detectChatGptDesktop,
      "Direct detection unavailable. A remote MCP scaffold does not verify deployment or model access.",
    ),
  ]
}

export async function doctorReportWithManager(
  projectDir: string,
  opts: DoctorOptions,
  injectedManager?: IntegrationManager,
): Promise<DoctorReport> {
  const target = resolve(projectDir)
  const docs = inspectProjectDocuments(projectDir)
  const fixed: string[] = []
  const unfixable: string[] = []
  if (!docs)
    return {
      ok: false,
      checks: [
        failOf(
          "project",
          "Project root",
          "Select an existing project root without redirects. Check that .opencomms is a directory inside it.",
          false,
        ),
      ],
      fixed,
      unfixable,
    }
  const state = docs.state.value
  const checks = [
    check("project", "Project root", "ok", "Selected an existing project directory."),
    state && state.project_binding === undefined
      ? check("state", "Project state", "warn", REVIEW_PROJECT)
      : documentCheck("state", "Project state", docs.state.status),
    documentCheck("orchestrator", "Orchestration state", docs.orchestration.status),
    pinsCheck(target, state),
    permsCheck(target),
    ...environmentChecks(),
  ]
  const currentVersion = diagnosticVersion(VERSION)
  if (!currentVersion)
    checks.push(failOf("version", "OpenComms version", "Invalid build stamp. Check the installed build.", false))
  if (state?.coordination_stopped || docs.orchestration.value?.coordination?.stopped)
    checks.push(
      check(
        "stop",
        "Emergency stop",
        "warn",
        "Coordination is stopped. Inspect queued work before an operator resumes it.",
      ),
    )
  if (state) {
    const waiting = Object.values(state.messages).filter((m) => m.delivery_status === "uncertain").length
    if (waiting)
      checks.push(
        check(
          "delivery",
          "Delivery recovery",
          "warn",
          waiting + " uncertain handovers. Inspect receiving hosts before resolving them.",
        ),
      )
  }
  const legacy = join(target, LEGACY_STATE_DIR)
  try {
    checkPrivateDirectory(legacy)
    if (!existsSync(join(docs.dir, MIGRATION_MARKER)) && existsSync(join(legacy, STATE_FILE)))
      checks.push(
        check(
          "migration",
          "Legacy state",
          "warn",
          "Legacy state found. Back up both versions before opening the coordinator. No migration attempted.",
        ),
      )
  } catch {
    checks.push(
      failOf(
        "migration",
        "Legacy state",
        "Inspect the legacy state directory and remove redirects before migration.",
        false,
      ),
    )
  }
  if (opts.port !== undefined) checks.push(await portCheck(opts.port))
  const safeToRepair =
    !!currentVersion &&
    [docs.state.status, docs.orchestration.status].every((s) => s === "ok" || s === "absent") &&
    !checks.some((c) => c.status === "fail" && ["pins", "perms", "migration", "runtime:node"].includes(c.id))
  if (existsSync(integrationFilePath(target)) && !readIntegrationMarkers(target))
    checks.push(
      check(
        "markers",
        "Integration metadata",
        "warn",
        "Unreadable or unsupported integration metadata. Inspect the marker and preserved copies.",
      ),
    )
  const ctx: IntegrationContext = { projectDir: target, currentVersion: currentVersion ?? "0.0.0" }
  const manager = injectedManager ?? createDefaultManager()
  // An injected registry may contain custom adapters without a verification
  // guide. Production detection supplies both the checks and the stage matrix.
  const snapshot = !injectedManager && currentVersion ? await inspectIntegrations(target, undefined, manager) : null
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
      if (!opts.fix || detection.status === "absent" || detection.status === "installed") continue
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
      if (after?.status === "installed") {
        fixed.push((expected === "outdated" ? "updated " : "repaired ") + id + ": local configuration rechecked.")
        continue
      }
    } catch {
      // Never echo an adapter exception, command line, or config file into the report.
    }
    unfixable.push(id + ": could not " + action + " " + id + ". Inspect the project before retrying.")
  }
  return {
    ok: checks.every((c) => c.status !== "fail") && !unfixable.length,
    checks,
    fixed,
    unfixable,
    ...(snapshot ? { connectors: snapshot.connectors } : {}),
  }
}

export async function doctorReport(projectDir: string, opts: DoctorOptions): Promise<DoctorReport> {
  return doctorReportWithManager(projectDir, opts)
}
