/** Passive, synchronous checks shared by runCli and the full async doctor.
 * Keep port binding, adapter verification and repair out of this path. */
import { accessSync, constants, existsSync, lstatSync, realpathSync, statSync } from "node:fs"
import { delimiter, isAbsolute, join, resolve } from "node:path"
import { isSea } from "node:sea"
import { checkPrivateDirectory } from "../core/atomic-file.js"
import { diagnosticVersion, inspectProjectDocuments } from "../core/diagnostics.js"
import { capacityWarnings, orchestrationCapacity, type OrchestrationCapacity } from "../orchestrator/capacity.js"
import { LEGACY_STATE_DIR, MIGRATION_MARKER, STATE_DIR, STATE_FILE, type State } from "../core/types.js"
import { hasNativeMcpIdentity } from "../mcp/identity.js"
import { inspectProfilePreparation, inspectProjectPins } from "../integrations/mcp-profiles.js"
import { adapterPackageIssue } from "../integrations/package-health.js"
import { codexConfiguration, detectCodex } from "../adapters/codex/install.js"
import { detectClaudeCode } from "../adapters/claude-code/install.js"
import { serverConfiguration } from "../adapters/claude-code/config.js"
import { detectChatGptDesktop } from "../adapters/chatgpt/install.js"
import { REVIEW_PROJECT } from "./join-command.js"
import { VERSION } from "../version.js"
import { geminiDefaultMember } from "../integrations/adapters/gemini-cli.js"
import type { ConnectorVerification } from "../integrations/verification.js"
import { compareVersions, integrationFilePath, readIntegrationMarkers } from "../integrations/versioning.js"
import { executableOnPath, MEMBER_PLACEHOLDER } from "../integrations/shared-artifacts.js"
import {
  doctorPort,
  doctorArgumentIssue,
  projectFailure,
  projectRequest,
  refused,
  result,
  type CommandResult,
} from "./project-options.js"

export type DoctorCheckStatus = "ok" | "warn" | "fail"
export interface DoctorCheck {
  id: string
  label: string
  status: DoctorCheckStatus
  detail: string
  fixable: boolean
  /** Present only for the persisted journal capacity check. */
  capacity?: OrchestrationCapacity | null
}

export interface DoctorReport {
  ok: boolean
  checks: DoctorCheck[]
  fixed: string[]
  unfixable: string[]
  /** Passive pre-repair observations for the default registry. */
  connectors?: ConnectorVerification[]
}

export function failOf(id: string, label: string, detail: string, fixable: boolean): DoctorCheck {
  return { id, label, status: "fail", detail, fixable }
}

export function check(id: string, label: string, status: DoctorCheckStatus, detail: string): DoctorCheck {
  return { id, label, status, detail, fixable: false }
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

function capacityCheck(capacity: OrchestrationCapacity | null): DoctorCheck {
  const id = "orchestrator_capacity",
    label = "Orchestration capacity"
  if (!capacity)
    return {
      ...check(id, label, "warn", "Unavailable. Check the project root and orchestration state before retrying."),
      capacity: null,
    }
  const { tasks, context, journal_bytes: bytes } = capacity
  const warnings = capacityWarnings(capacity)
  const slots = (n: number) => n + (n === 1 ? " slot left" : " slots left")
  const detail = [
    `Stored tasks ${tasks.used}/${tasks.limit} including closed tasks (${slots(tasks.remaining)}).`,
    ...(capacity.work
      ? [
          `Open work ${capacity.work.used}/${capacity.work.limit} (${slots(capacity.work.remaining)}). Extended history enabled.`,
        ]
      : []),
    `Context ${context.used}/${context.limit} including ${context.superseded} superseded (${slots(context.remaining)}).`,
    `Journal ${bytes.used}/${bytes.limit} bytes (${bytes.remaining} left).`,
    ...warnings,
  ].join(" ")
  return { ...check(id, label, warnings.length ? "warn" : "ok", detail), capacity }
}

type PinInspection = ReturnType<typeof inspectProjectPins>

function pinsCheck(projectDir: string, { registry, issue }: PinInspection, state?: State): DoctorCheck {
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
    if (!registry) return issue ? failOf(id, label, issue, false) : invalid()
    const pins = new Map(registry.pins.map((p) => [p.member_id, p]))
    const pin = registry.legacy
    if (pin) {
      const existing = registry.pins.find((p) => p.member_id.toLowerCase() === pin.member_id.toLowerCase())
      if (!existing) pins.set(pin.member_id, pin)
      else if (
        pin.member_id !== existing.member_id ||
        (pin.host && existing.host !== pin.host) ||
        (existing.host_session_id && pin.host_session_id && pin.host_session_id !== existing.host_session_id)
      )
        return mismatch()
      else if (pin.host_session_id) pins.set(pin.member_id, { ...existing, host_session_id: pin.host_session_id })
    }

    let unbound = 0,
      memberOnly = 0,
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
    for (const pin of pins.values()) {
      if (pin.host && !hasNativeMcpIdentity(pin.host)) {
        // A Gemini hook may correlate a channel member separately. Its stdio
        // configuration, like manual profiles, still carries only a member ID.
        if (pin.host_session_id) return mismatch()
        memberOnly++
      } else if (!owners.has(pin.member_id)) unbound++
    }
    const summary =
      pins.size + (pins.size === 1 ? " pin" : " pins") + (memberOnly ? ", " + memberOnly + " member-only" : "")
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
        summary +
          ", " +
          unbound +
          " unbound, " +
          missing +
          " references without pins, " +
          stale +
          " stale memberships. Verify host identity before opencomms install-member.",
      )
    return check(id, label, "ok", summary + ". Runtime identity remains unverified.")
  } catch {
    return invalid()
  }
}

/** All manual profiles use the same server. Report it once, only when this
 * project participates. A standalone --server is outside passive inspection. */
function profileChecks({ profiles, server, dedicated }: ReturnType<typeof inspectProfilePreparation>): DoctorCheck[] {
  const members = [...profiles.values()].filter((p) => p.member === "registered" || p.member === "conflict")
  if (!members.length && !dedicated) return []
  const row = (status: DoctorCheckStatus, detail: string) => [
    check("profiles", "Manual MCP preparation", status, detail),
  ]
  if (members.some((p) => p.member === "conflict"))
    return row("fail", "Conflicting profile pin. Preserve member records and review their host and binding.")
  if (server === "unknown" || server === "modified")
    return row("fail", "Preserve and review the local MCP server, ownership record and build before export.")
  if (server === "missing" || server === "outdated")
    return row("fail", "Server " + server + ". Repeat install-member with the same --host and --id plus --with-mcp.")
  if (server === "absent") return row("warn", "Stage a local server with --with-mcp or review an explicit --server.")
  if (!members.length) return row("warn", "Server staged. Check project member registration before export.")
  return row("ok", "Project member and local server checked. Client configuration remains unknown.")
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

/** install.sh --service writes an optional user unit here. File presence
 * cannot establish ownership, the selected project or service manager state. */
export function linuxServiceCheck(env: NodeJS.ProcessEnv): DoctorCheck {
  const id = "machine:systemd",
    label = "Linux user service"
  const unknown = () =>
    check(
      id,
      label,
      "warn",
      "Unable to inspect the optional opencomms.service path. Check XDG_CONFIG_HOME, HOME and permissions.",
    )
  const config = env.XDG_CONFIG_HOME || (env.HOME && join(env.HOME, ".config"))
  if (!config || !isAbsolute(config)) return unknown()
  try {
    const file = lstatSync(join(config, "systemd", "user", "opencomms.service"), { throwIfNoEntry: false })
    if (!file)
      return check(
        id,
        label,
        "ok",
        "No optional opencomms.service file at the installer path. Service status unverified.",
      )
    if (!file.isFile())
      return check(
        id,
        label,
        "warn",
        "The optional opencomms.service path is a link or non-file. Inspect it before installing a service.",
      )
    return check(
      id,
      label,
      "ok",
      "An opencomms.service file exists at the installer path. Ownership, project, enablement and running status unverified.",
    )
  } catch {
    return unknown()
  }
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
    ...(process.platform === "linux" ? [linuxServiceCheck(process.env)] : []),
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

/** Retain only sanitized check results and repair gates, never the raw documents. */
export function inspectDoctor(projectDir: string) {
  const target = resolve(projectDir)
  const docs = inspectProjectDocuments(projectDir)
  const currentVersion = diagnosticVersion(VERSION)
  if (!docs)
    return {
      target,
      currentVersion,
      available: false as const,
      safeToRepair: false,
      checks: [
        failOf(
          "project",
          "Project root",
          "Select an existing project root without redirects. Check that .opencomms is a directory inside it.",
          false,
        ),
      ],
    }
  const state = docs.state.value
  const pins = inspectProjectPins(target)
  const preparation = inspectProfilePreparation(target, pins.registry)
  const packageIssue = adapterPackageIssue()
  const checks = [
    check("project", "Project root", "ok", "Selected an existing project directory."),
    state && state.project_binding === undefined
      ? check("state", "Project state", "warn", REVIEW_PROJECT)
      : documentCheck("state", "Project state", docs.state.status),
    documentCheck("orchestrator", "Orchestration state", docs.orchestration.status),
    capacityCheck(orchestrationCapacity(docs.orchestration)),
    pinsCheck(target, pins, state),
    ...profileChecks(preparation),
    permsCheck(target),
    ...environmentChecks(),
    packageIssue
      ? failOf("package:adapters", "Adapter package", packageIssue, false)
      : check(
          "package:adapters",
          "Adapter package",
          "ok",
          "Adapter files match the build checksums and the Desktop manifest is valid.",
        ),
  ]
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
  const safeToRepair =
    !!currentVersion &&
    !packageIssue &&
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
  return { target, currentVersion, available: true as const, safeToRepair, checks, preparation }
}

type LocalReport = DoctorReport & { scope: "local"; deferred: ["integrations"] }

export function formatDoctor(report: DoctorReport | LocalReport, fix: boolean, json: boolean): CommandResult {
  const lines = ["OpenComms doctor (v" + (diagnosticVersion(VERSION) ?? "unknown") + ")" + (fix ? " --fix" : "")]
  const local = "scope" in report && report.scope === "local"
  if (local)
    lines.push(
      "Local checks only. For adapter configuration and delivery capabilities, run opencomms doctor --json or await doctorCommand(projectDir, false, true).",
    )
  for (const item of report.checks) {
    const mark = item.status === "ok" ? "OK  " : item.status === "warn" ? "WARN" : "FAIL"
    lines.push("  [" + mark + "] " + item.label + ": " + item.detail)
  }
  if (report.fixed.length) lines.push("", "Fixed:", ...report.fixed.map((f) => "  + " + f))
  if (report.unfixable.length) lines.push("", "Needs manual attention:", ...report.unfixable.map((u) => "  ! " + u))
  const outcome = report.ok ? "no failures." : "failures present (see [FAIL] rows above)."
  lines.push("", (local ? "Local checks: " : "Doctor: ") + outcome)
  return result(json, report.ok ? 0 : 1, report, lines)
}

export function syncDoctor(argv: string[], projectDir: string): CommandResult {
  const request = projectRequest("doctor", argv, projectDir)
  if ("code" in request) return request
  const { args, target, json } = request
  const fix = args.has("fix"),
    port = doctorPort(args.get("port"))
  const invalid = doctorArgumentIssue(target, fix, json, port)
  if (invalid) return refused(json, invalid.detail, 2)
  if (fix || port !== undefined)
    return refused(
      json,
      "Use opencomms doctor or await doctorCommand(projectDir, fix, json, port) for --fix and --port. No repair or port check was attempted.",
      2,
    )
  try {
    const { checks } = inspectDoctor(target)
    const report: LocalReport = {
      scope: "local",
      deferred: ["integrations"],
      ok: checks.every((row) => row.status !== "fail"),
      checks,
      fixed: [],
      unfixable: [],
    }
    return formatDoctor(report, false, json)
  } catch {
    return projectFailure(json)
  }
}
