/**
 * `opencomms runtime ...`: manage the native agent runtime from the shell.
 * Live operations go to the running console for the project, so the CLI,
 * TUI and GUI act on one runtime. Settings and credentials also work with
 * no console running, because they are per user, not per runtime.
 */
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { realpathSync, statSync } from "node:fs"
import { isSea } from "node:sea"
import { resolve } from "node:path"
import { RuntimeHost } from "../runtime/host.js"
import {
  defaultSettings,
  SETTING_RANGES,
  MODEL_PRICE_RANGE,
  validModelId,
  validModelPrice,
  type ModelPricingChange,
} from "../runtime/settings.js"
import { confirmedPrice, priceInput, priceLabel, priceView } from "../runtime/pricing-view.js"
import { startupRetry, withheldRuntime } from "../runtime/startup-view.js"
import { handleRuntimeCommand, settingsConflict } from "../runtime/operations.js"
import { PROVIDER_PRESETS, providerPreset } from "../runtime/provider-presets.js"
import { isReworkRevision, reworkReceipt, reworkView, type ReworkView } from "../runtime/rework-view.js"
import { deploymentOutcome } from "../runtime/deployment-view.js"
import {
  completePermissionReview,
  permissionEffect,
  permissionEntryVisible,
  permissionFailure as permissionOutcome,
  permissionLines,
  permissionObservation,
  permissionReceipt,
  permissionRecovery,
  permissionRestrictionPath,
  permissionSnapshotKnown,
  runtimePermissionReview,
} from "../runtime/permission-review.js"
import { visibleTarget } from "../runtime/permission-store.js"
import { containsRedaction } from "../runtime/redaction.js"
import { cleanDisplayLine, cleanDisplayText, displayEvent, showFormatting } from "../core/display.js"
import { jsonLine } from "../core/json-frames.js"
import { clean, width, wrap } from "../tui/text.js"
import { consoleRequest, exitCodeForStatus, stopConsole, type TestClient } from "./console-client.js"

export interface CliResult {
  code: number
  output: string
}

const presetNames = PROVIDER_PRESETS.map((p) => p.id)
const ADD_VALUES = ["--preset", "--id", "--kind", "--url", "--key-env", "--key-store", "--model", "--expected-revision"]

export const RUNTIME_USAGE = [
  "opencomms runtime start [--port <port>]        Start a background console that keeps agents running",
  "opencomms runtime stop [--port <port>]         Stop that console (agents stop with it)",
  "opencomms runtime status                       Master, agents, tasks, permissions and usage",
  "opencomms runtime chat <message> [--no-wait]   Talk to the master AI and stream its reply",
  "opencomms runtime agents [deploy|pause|resume|stop|restart] ...",
  "    deploy --template <id> --name <name> [--model <m>] [--provider <p>] [--profile <p>] [--objective <text>] [--isolated] [--expected-revision <rev>]",
  "opencomms runtime transcript <agent-id>        Read an agent's history (read-only)",
  "opencomms runtime permissions [review|approve|deny|revoke|save] ...",
  "    review <request-id> | deny <request-id>",
  "    approve <request-id> [--review-id <review-id>] [--session | --scope <pattern> | --persistent [--scope <pattern>]]",
  "        With no approval option, allow only this call. --scope limits a temporary grant to a pattern.",
  "        --session covers all paths for this file tool and agent, or only the exact command for a shell request.",
  "        Other tools get all scopes for that agent. Deny rules still apply.",
  "    revoke <grant-or-rule-id> [--expected-policy <revision>]",
  "    save --expected-policy <revision>          Persist reviewed restrictions after a storage failure",
  "opencomms runtime tasks [cancel <task-id>]",
  "opencomms runtime tasks rework <task-id>       Review failed, cancelled or rejected work before assigning it again",
  "    rework <task-id> --agent <id> --note <text> --expected-task <rev> [--confirm-stopped] [--request-id <id>]",
  "    rework <task-id> --agent <id> --note <text> [--confirm-stopped] --retry --request-id <id>   (after an unclear answer)",
  "opencomms runtime providers [add|remove|test|models] ...",
  "    add --id <id> --kind openai-compatible|anthropic --url <base-url> [--key-env <VAR>|--key-store <NAME>] [--model <m>] [--expected-revision <rev>]",
  `    add --preset ${presetNames.join("|")} [any option above]   Start from a local server's usual address`,
  "    Changing a provider URL, kind or credential clears omitted settings. Review 'runtime settings' first.",
  "    remove <id> [--expected-revision <rev>]",
  "    test|models <id> [--expected-revision <rev>]",
  "opencomms runtime credential set <NAME> [--from-env <VAR>]   (otherwise the secret is read from stdin)",
  "opencomms runtime credential delete <NAME> | list",
  "opencomms runtime master --provider <id> --model <m> [--effort low|medium|high] [--expected-revision <rev>]",
  "opencomms runtime price <provider> <model>      Read rates per million tokens and the settings revision",
  "    --input <rate> --output <rate> --expected-revision <rev>   Set both rates",
  "    --remove --expected-revision <rev>   Remove the model price",
  "opencomms runtime context [<tokens> --expected-revision <rev>]    Show or change the fallback context size",
  "opencomms runtime settings                     Print the runtime settings and their revision",
  "    --expected-revision <rev>  Apply a settings change only if the settings are still at the revision that 'runtime settings' printed;",
  "                               a changed or malformed revision is refused and nothing is written.",
  "Add --json for machine-readable output and --project <dir> to choose the project.",
].join("\n")

const DEPLOY_VALUES = [
  "--template",
  "--name",
  "--model",
  "--provider",
  "--profile",
  "--objective",
  "--expected-revision",
]

const flag = (argv: string[], name: string) => {
  const i = argv.indexOf(name)
  return i >= 0 && argv[i + 1] && !argv[i + 1]!.startsWith("--") ? argv[i + 1] : undefined
}
/**
 * Every word and option of one command, or why it is refused. Options are written as --name value or --name=value. An unknown
 * one, one given twice and one without its value are refused, because ignoring them would run a different command.
 */
function readOptions(
  argv: string[],
  command: string,
  values: readonly string[],
  switches: readonly string[] = [],
): { words: string[]; given: Map<string, string> } | { error: string } {
  const given = new Map<string, string>()
  const words: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!
    if (!token.startsWith("--")) {
      words.push(token)
      continue
    }
    const at = token.indexOf("=")
    const name = at < 0 ? token : token.slice(0, at)
    if (token === "--json") continue
    // The project was already checked by the targeting policy.
    if (name === "--project") {
      if (at < 0) i++
      continue
    }
    const takesValue = values.includes(name)
    if (!takesValue && !switches.includes(name))
      return { error: `Unknown option ${cleanDisplayLine(name)} for ${command}.` }
    if (given.has(name)) return { error: `${name} was given more than once.` }
    if (!takesValue) {
      if (at >= 0) return { error: `${name} takes no value.` }
      given.set(name, "")
      continue
    }
    const value = at < 0 ? argv[++i] : token.slice(at + 1)
    if (value === undefined || !value.trim() || (at < 0 && value.startsWith("--")))
      return { error: `${name} needs a value. Write ${name}=<value> if it starts with two dashes.` }
    given.set(name, value)
  }
  return { words, given }
}
const positionals = (argv: string[]) => {
  const out: string[] = []
  for (let i = 0; i < argv.length; i++) {
    if (argv[i]!.startsWith("--")) {
      // A flag written as --name=value carries its own value; the next word is still a word of the command.
      if (
        !argv[i]!.includes("=") &&
        ![
          "--json",
          "--no-wait",
          "--session",
          "--persistent",
          "--all-agents",
          "--isolated",
          "--confirm-stopped",
          "--retry",
        ].includes(argv[i]!)
      )
        i++
      continue
    }
    out.push(argv[i]!)
  }
  return out
}

type Payload = { ok: boolean; message?: string; data?: unknown; code?: unknown }

interface Context {
  project: string | undefined
  json: boolean
  test?: TestClient | null
  /** This invocation's console port from an explicit --port (lifecycle commands only). Never written to the environment. */
  port?: string
  /** Read a secret from stdin (injected in tests). */
  stdin?: () => Promise<string>
}

async function call(ctx: Context, method: "GET" | "POST", path: string, body?: Record<string, unknown>) {
  return consoleRequest(
    path,
    method === "GET" ? undefined : ({ method, body } as never),
    ctx.project,
    ctx.test,
    undefined,
    ctx.port,
  )
}

const SETTINGS_REVISION = /^(absent|sr1_[0-9a-f]{64})$/

/**
 * The reviewed settings revision a targeted change is based on. No flag keeps the targeted change as it always was; a flag
 * that is not a revision this program printed is refused before anything is sent.
 */
function reviewedRevision(ctx: Context, argv: string[]): { value: string | undefined } | CliResult {
  const refuse = (text: string) => refusal(ctx, text, false)
  const given: Array<string | undefined> = []
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!
    if (token === "--expected-revision") (given.push(argv[i + 1]), i++)
    else if (token.startsWith("--expected-revision=")) given.push(token.slice("--expected-revision=".length))
  }
  if (!given.length) return { value: undefined }
  // One reviewed revision, stated once, in either spelling: two of them cannot both be the one the change is based on.
  if (given.length > 1) return refuse("--expected-revision was given more than once. Give it once.")
  const value = given[0]
  if (!value || value.startsWith("--") || !SETTINGS_REVISION.test(value))
    return refuse(
      "--expected-revision needs the settings revision printed by 'opencomms runtime settings' (sr1_ and 64 hex digits, or absent).",
    )
  return { value }
}
const isRefusal = (value: { value: string | undefined } | CliResult): value is CliResult => "code" in value

/** A settings write: the new revision is printed with the result, and a changed revision says so and what to do. */
function written(
  ctx: Context,
  r: { status: number; payload: Payload },
  expected: string | undefined,
  human: (data: any) => string,
): CliResult {
  const data = (r.payload.data ?? {}) as { settings_reason?: string; settings_revision?: string }
  if (!ctx.json && !r.payload.ok && data.settings_reason === "conflict")
    return {
      code: exitCodeForStatus(r.status) || 1,
      output:
        `The settings changed${expected ? ` since revision ${expected}` : ""}` +
        `${data.settings_revision ? ` (now ${plain(data.settings_revision)})` : ""}. Nothing was changed. ` +
        "Run 'opencomms runtime settings' to review them, then repeat with --expected-revision set to the revision it prints.",
    }
  return render(ctx, r.status, r.payload, (d) => {
    const revision =
      typeof d?.settings_revision === "string" ? "\nSettings revision: " + plain(d.settings_revision) : ""
    return human(d) + revision
  })
}

function render(ctx: Context, status: number, payload: Payload, human: (data: any) => string): CliResult {
  if (ctx.json) return { code: payload.ok ? 0 : exitCodeForStatus(status), output: visibleJson(payload) }
  if (!payload.ok) return { code: exitCodeForStatus(status), output: plain(payload.message) || "The operation failed." }
  return { code: 0, output: human(payload.data as any) }
}

/**
 * Settings, credentials and provider checks: through the console when one is running, otherwise directly.
 *
 * A READ may fall back to the stored settings whenever the console could not answer: it changes nothing. A WRITE falls
 * back only on proof that there was no console at all (the very first connection was refused, before anything was
 * sent). A refused request (403), a reset or timeout, a malformed challenge or receipt, a mismatch, an HTTP error, or
 * any answer after the request went out is returned exactly as it is: the write may have happened, so it is never
 * applied a second time here. The local write, when allowed, carries its own new operation id. A provider check follows the
 * same rule as a write: it sends a request with the operator's credential, so a console that refuses it is never bypassed.
 */
async function userLevel(
  ctx: Context,
  path: string,
  cmd: string,
  body: Record<string, unknown>,
  mode: "read" | "write" = "write",
): Promise<{ status: number; payload: Payload }> {
  const viaConsole = await call(ctx, "POST", path, body)
  if (mode === "write") {
    if (viaConsole.absent !== true) return viaConsole
    const { request_id: _request, operation_id: _operation, ...fresh } = body
    const result = await handleRuntimeCommand(new RuntimeHost(), cmd, { ...fresh, operation_id: randomUUID() })
    return { status: result.ok ? 200 : 400, payload: result }
  }
  if (viaConsole.status !== 0 && viaConsole.status !== 403) return viaConsole
  // Reading the stored settings or credentials without a console: no write, nothing created.
  const result =
    cmd === "runtime_settings"
      ? await handleRuntimeCommand(new RuntimeHost(), "runtime_state", {})
      : await handleRuntimeCommand(new RuntimeHost(), cmd, body)
  return { status: result.ok ? 200 : 400, payload: result }
}

const line = (parts: Array<string | number | null | undefined>) =>
  parts.filter((p) => p !== null && p !== undefined && p !== "").join("  ")

/** Validate a provider test result against the testProvider contract: ok === true, a finite numeric latency_ms and a string[] of model names (an empty array is healthy). */
function isHealthyProviderTest(data: unknown): boolean {
  if (typeof data !== "object" || data === null) return false
  const candidate = data as { ok?: unknown; latency_ms?: unknown; models?: unknown }
  if (candidate.ok !== true) return false
  if (typeof candidate.latency_ms !== "number" || !Number.isFinite(candidate.latency_ms)) return false
  if (!Array.isArray(candidate.models)) return false
  return candidate.models.every((model) => typeof model === "string")
}

/** Text from the console on one line, with controls removed and invisible characters named. Clean it before joining it to other text. */
const plain = (value: unknown) => showFormatting(clean(value)).trim()
/** A fixed word or an ID from the runtime. Anything else is not echoed among the lines of this program. */
const word = (value: unknown, otherwise: string) =>
  typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : otherwise

/** Labelled text an agent can choose, quoted. The label says so when it is not shown exactly. */
function quoteStatus(fields: ReadonlyArray<readonly [label: string, value: unknown]>): string[] {
  return quoteFacts(
    fields
      .filter(([, value]) => value !== null && value !== undefined && value !== "")
      .map(([label, value]) => {
        const shown = plain(value)
        return [shown === value ? label : label + " (cleaned)", shown] as const
      }),
  )
}

/** Keep transcript line breaks while quoting every line, including wraps. Clean before shortening. */
function transcriptRows(item: Row): string[] {
  const raw = typeof item.text === "string" ? item.text : ""
  const safe = cleanDisplayText(raw, true)
    .split("\n")
    .map((line) => showFormatting(clean(line)))
    .join("\n")
  const cut = safe.length > 2000 || raw.length > 131072
  const text = cut ? safe.slice(0, 2000).replace(/[\ud800-\udbff]$/, "") : safe
  const [first = "", ...rest] = text.split("\n")
  return [
    "[" + word(item.kind, "unknown") + "]",
    ...quoteStatus([["Tool", item.tool]]),
    ...quoteFacts([["Text" + (raw !== safe ? " (cleaned)" : "") + (cut ? " (shortened, use --json)" : ""), first]]),
    ...rest.flatMap((line) => quoteFacts([["", line]], true)),
  ]
}

function listRow(field: "items" | "agents" | "tasks", row: Row): string[] {
  if (field === "items") return transcriptRows(row)
  const id = (value: unknown) => word(value, "(ID unavailable)")
  const state = word(row.status, "unknown")
  if (field === "agents")
    return [
      line([id(row.id), state]),
      ...quoteStatus([
        ["Name", row.name],
        ["Role", row.role],
        ["Pending control", row.control_pending],
        ["Provider", row.provider],
        ["Model", row.model],
        ["Profile", row.permission_profile],
      ]),
    ]
  const verification = isRow(row.verification) ? row.verification : {}
  return [
    line([
      id(row.id),
      `[${state}/${word(row.priority, "unknown")}]`,
      row.assignee ? `→ ${id(row.assignee)}` : null,
      `verification ${word(verification.status, "unknown")}`,
      verification.replaced_by ? `replaced by ${id(verification.replaced_by)}` : null,
      row.rework_of ? `rework of ${id(row.rework_of)}` : null,
    ]),
    ...quoteStatus([["Title", row.title]]),
  ]
}

/** An unavailable list is different from a verified empty list, even on a successful console read. */
function runtimeList(
  ctx: Context,
  r: { status: number; payload: Payload },
  field: "items" | "agents" | "tasks",
): CliResult {
  if (!r.payload.ok) return render(ctx, r.status, r.payload, () => "")
  const data = isRow(r.payload.data) ? r.payload.data : {}
  const hidden = withheldRuntime(data)
  const rows = data[field]
  const label = field === "items" ? "transcript entries" : field
  if (hidden || data.activation === "unreadable" || !Array.isArray(rows) || !rows.every(isRow)) {
    const message = hidden
      ? `${hidden.title}. ${hidden.signal}. ${hidden.action}`
      : `Cannot verify the ${label}. Check opencomms runtime status.`
    return {
      code: 3,
      output: ctx.json
        ? visibleJson({
            ok: false,
            code: "temporarily_unavailable",
            message,
            ...(hidden ? { data: { state_withheld: true, stopped: hidden.stopped } } : {}),
          })
        : message,
    }
  }
  if (ctx.json) return { code: 0, output: visibleJson(r.payload) }
  const partial = data.stored_state === "partial"
  const saved = partial
    ? "Partial saved state. Some records could not be read."
    : data.passive === true && data.stored_state === "complete"
      ? "Saved state. The runtime is not active in this console."
      : ""
  const lines = rows.flatMap((row) => listRow(field, row))
  return {
    code: 0,
    output: [saved, ...lines, ...(!lines.length && !partial ? [`No ${label}.`] : [])].filter(Boolean).join("\n"),
  }
}

/**
 * The state for a reader. Counts, fixed words and IDs stand on lines of their own. Names, roles, details and titles can come
 * from an agent, so they appear only in quoted rows and cannot pass for a status line.
 */
function statusText(data: any): string {
  if (data?.withheld !== undefined) {
    const stop = stoppedState(data)
    return [
      "State withheld. Master, agent, permission, task and usage details are unavailable.",
      ...(stop === true ? ["EMERGENCY STOP ACTIVE"] : stop === null ? ["Stop status unknown."] : []),
      typeof data.withheld === "string" ? plain(data.withheld) : "Review the runtime before continuing.",
    ].join("\n")
  }
  if (!data.available)
    return (
      `The native runtime is not active${data.activation ? ` (${plain(data.activation)})` : ""}: ${plain(data.reason) || "unknown"}` +
      (data.passive && data.stored_state && data.stored_state !== "none"
        ? "\nShowing what was last saved, without starting it. Use opencomms runtime start to activate it."
        : "")
    )
  const out: string[] = []
  // While an agent waits, its detail is a cut summary of the request that is listed below in full or as withheld.
  const detailOf = (agent: any) => (agent.status === "waiting_permission" ? null : agent.status_detail)
  const m = data.master
  if (data.startup_pending === true)
    out.push(
      Number.isSafeInteger(data.queued_messages)
        ? `Queued messages: ${data.queued_messages}`
        : "Queued message count unavailable.",
    )
  if (m) {
    out.push(`Master: ${word(m.status, "unknown status")}`)
    out.push(
      ...quoteStatus([
        ["Model", `${m.provider}/${m.model}`],
        ["Pending control", m.control_pending],
        ["Detail", detailOf(m)],
      ]),
    )
  } else if (data.configured === false)
    out.push("Master: not configured. Run opencomms runtime master --provider <id> --model <m>.")
  else out.push("Master details unavailable.")
  const workers = (data.agents ?? []).filter((a: any) => !a.is_master)
  out.push(`Agents: ${workers.length}`)
  for (const a of workers)
    out.push(
      `  ${word(a.id, "(ID cannot be shown)")}  ${word(a.status, "unknown status")}`,
      ...quoteStatus([
        ["Name", a.name],
        ["Role", a.role],
        ["Pending control", a.control_pending],
        ["Detail", detailOf(a)],
      ]),
    )
  const policy = data.permissions
  const pending = Array.isArray(policy?.pending) && policy.unavailable !== true ? policy.pending : null
  out.push(pending ? `Pending permissions: ${pending.length}` : "Pending permissions unavailable.")
  if (policy?.storage_unverified || policy?.unsaved_policy || policy?.recording_issue) {
    const recovery = permissionRecovery(policy, visiblePolicyValue)
    if (recovery.message) out.push(recovery.message)
    if (policy.recording_issue) out.push("A permission record or notification may be incomplete.")
    out.push("Check opencomms runtime permissions.")
  }
  for (const p of pending ?? []) {
    // The stored summary can cut a long command, so it is not shown. The scope is exact, or withheld.
    const { facts, issue, review } = permissionPreview(isRow(p) ? p : {})
    out.push(
      `  ${word(p?.id, "(ID cannot be shown)")}`,
      ...(issue ? ["    Details withheld. " + issue] : quoteFacts(facts)),
      ...(review ? [review] : []),
    )
  }
  if (pending?.length) out.push("  Read the whole request with opencomms runtime permissions before you decide.")
  const tasks = data.tasks ?? []
  const open = tasks.filter((t: any) => !["completed", "cancelled", "failed"].includes(t.status))
  out.push(`Tasks: ${tasks.length} (${open.length} open)`)
  for (const t of open.slice(0, 20))
    out.push(
      `  ${word(t.id, "(ID cannot be shown)")}  ${word(t.status, "unknown status")}` +
        (t.assignee ? `  assigned to ${word(t.assignee, "(ID cannot be shown)")}` : ""),
      ...quoteStatus([["Title", t.title]]),
    )
  if (open.length > 20) out.push(`  ${open.length - 20} more open tasks are not listed. Use --json to see them.`)
  const u = data.usage
  if (u)
    out.push(
      `Usage: ${u.input_tokens + u.output_tokens} tokens${u.estimated ? " (partly estimated)" : ""} · cost ${u.cost === null ? "unavailable" : u.cost.toFixed(4)} · ${u.tool_calls} tool calls (${u.tool_failures} failed)`,
    )
  if (stoppedState(data)) out.push("EMERGENCY STOP ACTIVE")
  return out.join("\n")
}

/** The console port of THIS invocation: its own --port, else the documented environment value, else 4919. Nothing is written. */
function consolePort(ctx: Context): string {
  const port = ctx.port ?? process.env.OPENCOMMS_ORCH_API_PORT ?? "4919"
  if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) throw new Error("--port must be a TCP port number.")
  return port
}

/**
 * What an answer actually says, as separate facts. `ok` only means a question was answered. A console listening, a
 * runtime active, a master configured, a stop in force and "ready" are different things, and only a runtime that is
 * active, configured and not stopped is ready. An answer from an older console that carries no activation is
 * informational: it never claims readiness.
 */
interface Facts {
  listening: boolean
  active: boolean
  configured: boolean | null
  stopped: boolean | null
  state_withheld?: true
  ready: boolean
  needs_setup: boolean
  activation: string | null
  startup_pending?: true
  /** An idle project or a known interrupted start, with no stop in force. */
  eligible: boolean
  /** A stop of this console was admitted: it refuses new work and never lifts its fence. Only fixed, validated facts are kept. */
  console_stop?: ConsoleStop
  /** Generic counts of earlier runtimes that closed with unsaved changes lost, or whose shutdown failed. Never any content. */
  runtime_loss?: { unsaved_lost: number; managed_shutdown_failed: number; managed_unknown: number }
}

function runtimeLossOf(data: any): Facts["runtime_loss"] {
  const value = data?.runtime_loss
  if (!value || typeof value !== "object") return
  const count = (item: unknown) =>
    typeof item === "number" && Number.isInteger(item) && item >= 0 && item < 1_000_000 ? item : 0
  const loss = {
    unsaved_lost: count(value.unsaved_lost),
    managed_shutdown_failed: count(value.managed_shutdown_failed),
    managed_unknown: count(value.managed_unknown),
  }
  return loss.unsaved_lost > 0 || loss.managed_shutdown_failed > 0 || loss.managed_unknown > 0 ? loss : undefined
}

interface ConsoleStop {
  phase: "stopping" | "closing"
  last: { outcome: "drained" | "unsettled" | "drain_failed"; retry: "safe" | "not_needed" | "not_possible" } | null
  steps: Array<{ name: string; state: string; retry?: string }>
  pending: Record<string, number | boolean>
}

const KNOWN_STEPS = ["delivery", "managed_runtimes", "native_runtime", "serve_child"]
const KNOWN_STEP_STATES = ["idle", "ok", "failed", "timeout"]

/** Reads the fence from a status answer strictly: anything that is not exactly the documented shape is dropped, never echoed. */
function consoleStopOf(data: any): ConsoleStop | undefined {
  const value = data?.console_stop
  if (!value || typeof value !== "object" || Array.isArray(value)) return
  if (value.phase !== "stopping" && value.phase !== "closing") return
  const last =
    value.last &&
    ["drained", "unsettled", "drain_failed"].includes(value.last.outcome) &&
    ["safe", "not_needed", "not_possible"].includes(value.last.retry)
      ? { outcome: value.last.outcome, retry: value.last.retry }
      : null
  const steps = Array.isArray(value.steps)
    ? value.steps
        .filter(
          (step: any) =>
            step &&
            KNOWN_STEPS.includes(step.name) &&
            KNOWN_STEP_STATES.includes(step.state) &&
            (step.retry === undefined || ["possible", "not_possible"].includes(step.retry)),
        )
        .map((step: any) => ({ name: step.name, state: step.state, ...(step.retry ? { retry: step.retry } : {}) }))
    : []
  const pending: Record<string, number | boolean> = {}
  for (const name of ["mutations", "scheduling", "delivery", "serve_startup", "polling", "retirements"]) {
    const item = value.pending?.[name]
    if (typeof item === "boolean" || (typeof item === "number" && Number.isInteger(item) && item >= 0))
      pending[name] = item
  }
  return { phase: value.phase, last, steps, pending }
}

/** The safe next step, from the console's own last outcome. A terminal failure never suggests a retry. */
function stopNext(stop: ConsoleStop): string {
  const terminal = stop.steps.some((step) => step.retry === "not_possible") || stop.last?.retry === "not_possible"
  if (terminal)
    return (
      "A shutdown failure cannot be repaired by repeating the stop" +
      (stop.steps.some((step) => step.name === "native_runtime" && step.retry === "not_possible")
        ? " and unsaved native state may be lost"
        : "") +
      ". Do not retry; inspect it from the console's own terminal."
    )
  if (stop.last?.outcome === "drained") return "The console drained and is closing. Check again shortly."
  if (stop.last) return "Run opencomms runtime stop to try again; a step that is still running is never started twice."
  return "A stop was admitted but its outcome was not seen (for example a lost reply). Run opencomms runtime status again, then opencomms runtime stop to continue."
}

/** Only an explicit stop flag can disambiguate a withheld state. Older
 * versions omitted all flags in this case. Never infer permission to start. */
function stoppedState(data: any): boolean | null {
  const hidden = withheldRuntime(data)
  if (hidden) return hidden.stopped
  return data?.emergency_stopped === true || data?.project_stop === true || data?.runtime_stop?.active === true
}

function factsOf(data: any): Facts {
  const activation = typeof data?.activation === "string" ? data.activation : null
  const known = activation !== null
  const active = known ? data.active === true : data?.available === true
  const withheld = data?.withheld !== undefined
  const stopped = stoppedState(data)
  const configured = !withheld && typeof data?.configured === "boolean" ? (data.configured as boolean) : null
  // A console that has admitted a stop is fenced for good: never ready, never offered activation, whatever else it reports.
  const console_stop = consoleStopOf(data)
  const fenced = console_stop !== undefined
  const interrupted = data?.startup_pending === true
  const inspectable =
    activation === "active" &&
    active &&
    data.available !== false &&
    !withheld &&
    !stopped &&
    !fenced &&
    !interrupted &&
    data.permissions?.storage_unverified !== true &&
    data.settings_unavailable === undefined
  const ready = inspectable && configured === true && data.ready === true
  return {
    listening: true,
    active,
    configured,
    stopped,
    ready,
    needs_setup: inspectable && configured === false,
    ...(withheld ? { state_withheld: true as const } : {}),
    activation,
    eligible:
      known &&
      !withheld &&
      !stopped &&
      !fenced &&
      (interrupted ? !!startupRetry(data) : activation === "inactive" && data.active !== true),
    ...(interrupted ? { startup_pending: true as const } : {}),
    ...(console_stop ? { console_stop } : {}),
    ...(runtimeLossOf(data) ? { runtime_loss: runtimeLossOf(data)! } : {}),
  }
}

/** Zero only for a runtime that is active (ready, or active and waiting for setup). Everything else is a distinct non-zero code. */
function exitFor(facts: Facts): number {
  if (facts.startup_pending) return 3
  if (facts.console_stop) return 3 // fenced: the console is stopping and refuses new work
  if (facts.stopped || facts.state_withheld) return 3
  if (facts.activation === null) return 0 // legacy and informational: no readiness is claimed or denied
  if (facts.activation === "unreadable") return 6
  return facts.ready || facts.needs_setup ? 0 : 3
}

function lossText(facts: Facts): string {
  const loss = facts.runtime_loss
  if (!loss) return ""
  return [
    loss.unsaved_lost > 0
      ? `Warning: ${loss.unsaved_lost} earlier project runtime(s) closed with unsaved changes lost. A stop cannot be clean and repeating it cannot repair this.`
      : "",
    loss.managed_shutdown_failed > 0
      ? `${loss.managed_shutdown_failed} earlier managed shutdown(s) failed and are tried again by a stop.`
      : "",
    loss.managed_unknown > 0
      ? `${loss.managed_unknown} earlier managed shutdown(s) have an unknown outcome and cannot be tried again. This says nothing about saved or unsaved native state.`
      : "",
  ]
    .filter(Boolean)
    .join(String.fromCharCode(10))
}

function factsText(facts: Facts): string {
  const warning = lossText(facts)
  return (warning ? warning + String.fromCharCode(10) : "") + factsBody(facts)
}

function factsBody(facts: Facts): string {
  if (facts.console_stop) {
    const stop = facts.console_stop
    const busy = Object.entries(stop.pending)
      .filter(([, value]) => value !== 0 && value !== false)
      .map(([name, value]) => (typeof value === "number" ? `${name}=${value}` : name))
    return [
      `Console: listening, ${stop.phase}. A stop was admitted: new work is refused and this does not lift.`,
      stop.last ? `Last stop: ${stop.last.outcome}.` : "Last stop: outcome not seen.",
      stop.steps.length ? "Steps: " + stop.steps.map((step) => `${step.name}=${step.state}`).join(", ") + "." : "",
      busy.length ? "Still busy: " + busy.join(", ") + "." : "",
      stopNext(stop),
      "Not ready.",
    ]
      .filter(Boolean)
      .join(String.fromCharCode(10))
  }
  return [
    "Console: listening.",
    facts.activation === null
      ? "Native runtime: reported by an older console, readiness not stated."
      : facts.startup_pending
        ? "Native runtime startup incomplete. Inspect workers and queued messages" +
          (facts.eligible ? " before running opencomms runtime start." : ".")
        : facts.active
          ? "Native runtime: active."
          : `Native runtime: not active (${plain(facts.activation)}).`,
    facts.state_withheld
      ? "Readiness cannot be verified while runtime details are withheld."
      : facts.stopped
        ? "Stop: in force. Nothing was started. Resume it first."
        : facts.needs_setup
          ? "Master: not configured. Run opencomms runtime master --provider <id> --model <m>."
          : facts.active && facts.configured === true
            ? "Master: configured."
            : facts.active
              ? "Master configuration unavailable."
              : "Master: unknown until the runtime is active.",
    facts.ready ? "Ready." : "Not ready.",
  ].join("\n")
}

async function start(ctx: Context): Promise<CliResult> {
  const port = consolePort(ctx)
  const answer = (code: number, text: string, extra: Record<string, unknown> = {}): CliResult => ({
    code,
    output: ctx.json ? visibleJson({ ok: code === 0, ...extra, message: text }) : text,
  })
  // JSON keeps the console's message as it is. A reader gets it cleaned before it joins the text around it.
  const said = (payload: Payload, otherwise: string) =>
    ctx.json ? (payload.message ?? otherwise) : plain(payload.message ?? otherwise) || otherwise
  let state = await call(ctx, "GET", "/api/runtime")
  let launched: number | undefined
  if (!state.payload.ok) {
    if (state.status === 409)
      return answer(3, said(state.payload, "Another project is open in the console on this port."), {
        listening: false,
      })
    // A second console is started only on proof that none was there (the first connection was refused). A refused
    // proof, a reset, a malformed or unverifiable answer is reported, and nothing is launched on top of it.
    if (state.absent !== true)
      return answer(
        exitCodeForStatus(state.status),
        said(state.payload, "The console could not be verified.") +
          " No new console was started because one might already be running.",
        { listening: false },
      )
    let project: string
    try {
      project = realpathSync.native(resolve(ctx.project ?? process.cwd()))
    } catch {
      return answer(2, "Choose an existing project directory with --project.", { listening: false })
    }
    const args = [...(isSea() ? [] : [process.argv[1]!]), "gui", "--server", "--project", project, "--port", port]
    const child = spawn(process.execPath, args, { detached: true, stdio: "ignore", windowsHide: true, cwd: project })
    child.unref()
    launched = child.pid
    let listening = false
    for (let i = 0; i < 40 && !listening; i++) {
      await new Promise((r) => setTimeout(r, 250))
      const probe = await call(ctx, "GET", "/api/runtime")
      if (probe.payload.ok) {
        state = probe
        listening = true
      } else if (probe.status === 409)
        return answer(3, said(probe.payload, "Another project is open in the console on this port."), {
          listening: false,
        })
    }
    if (!listening)
      return answer(
        1,
        `The console did not become reachable on port ${port}. Run opencomms gui --server --project "${project}" --port ${port} to see why.`,
        { listening: false },
      )
  }
  const header =
    launched === undefined
      ? `A console is already running on port ${port} for this project.`
      : `Started a background console on http://127.0.0.1:${port} (process ${launched}).`
  let facts = factsOf(state.payload.data)
  let request:
    { operation_id: string; outcome: string; observed_waiting?: number; observed_waiting_unknown?: true } | undefined
  // What the state showed BEFORE the request was made. It is an observation, not a result: a start that was accepted
  // does not say that anything was delivered or run.
  const seen = state.payload.data as { queued_messages?: unknown; queued_unknown?: unknown } | undefined
  const waiting = Number(seen?.queued_messages) || 0
  const waitingUnknown = seen?.queued_unknown === true
  // Activation is asked for only when the project is idle or an interrupted start can be retried. Never merely because the
  // runtime is "not active": an owner elsewhere, unreadable storage, a stop or an older console's answer all end here.
  if (facts.eligible) {
    const operationId = randomUUID()
    const retry = startupRetry(state.payload.data as Record<string, unknown>)
    const activated = await call(ctx, "POST", "/api/runtime/control", {
      action: "activate",
      operation_id: operationId,
      ...(retry ? { expected_startup: retry } : {}),
    })
    const outcome = activated.payload.ok
      ? "accepted"
      : activated.payload.outcome === "uncertain"
        ? "uncertain"
        : "refused"
    request = {
      operation_id: operationId,
      outcome,
      ...(waiting ? { observed_waiting: waiting } : {}),
      ...(waitingUnknown ? { observed_waiting_unknown: true as const } : {}),
    }
    if (!activated.payload.ok)
      return answer(
        activated.payload.outcome === "uncertain" || activated.status === 0
          ? 3
          : exitCodeForStatus(activated.status) === 1
            ? 3
            : exitCodeForStatus(activated.status),
        `${header}\nThe native runtime was ${outcome === "uncertain" ? "possibly " : "not "}activated: ${said(activated.payload, "the request failed.")}${outcome === "uncertain" ? " It was not asked again." : ""} Request ${operationId}`,
        { ...facts, activation_request: request },
      )
    state = await call(ctx, "GET", "/api/runtime")
    if (!state.payload.ok)
      return answer(1, said(state.payload, "The runtime state could not be read."), {
        ...facts,
        activation_request: request,
      })
    facts = factsOf(state.payload.data)
  }
  const code = exitFor(facts)
  const observed =
    request?.outcome === "accepted" && (waiting || waitingUnknown)
      ? (waitingUnknown
          ? "Some stored messages were waiting when this was requested (the count was not known)"
          : `${waiting} stored message${waiting === 1 ? " was" : "s were"} waiting when this was requested`) +
        "; the start itself does not confirm that any were delivered.\n"
      : ""
  const body = `${header}\n${observed}${factsText(facts)}\n` + statusText(state.payload.data)
  return ctx.json
    ? {
        code,
        output: visibleJson({
          ok: code === 0,
          ...facts,
          ...(request ? { activation_request: request } : {}),
          ...(launched ? { console_pid: launched } : {}),
        }),
      }
    : { code, output: body }
}

/**
 * What a command accepts as a target, read strictly. Target words are exactly `--project`, `--project=<dir>`, `--port` and
 * `--port=<n>`: any other word is ordinary content. `lifecycle` (start, stop, status) also refuses every unknown option and stray
 * word and keeps --port. `other` refuses --port (it belongs to the shell setting) and any option that merely looks like a target
 * (`--projects`, `--project-x`, `--port:0`). `chat` keeps all literal message words, so only the exact target words count.
 */
type TargetMode = "lifecycle" | "other" | "chat"
const PORT_ONLY_LIFECYCLE =
  "--port is only for runtime start, stop and status. For this command set OPENCOMMS_ORCH_API_PORT in the shell."

function targetArguments(
  argv: string[],
  command: string,
  mode: TargetMode,
): { project?: string; port?: string } | { error: string } {
  const found: { project?: string; port?: string } = {}
  let seenCommand = false
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!
    const name =
      token === "--project" || token.startsWith("--project=")
        ? "project"
        : token === "--port" || token.startsWith("--port=")
          ? "port"
          : null
    if (name) {
      const flagName = "--" + name
      if (name === "port" && mode !== "lifecycle") return { error: PORT_ONLY_LIFECYCLE }
      const value = token === flagName ? argv[++i] : token.slice(flagName.length + 1)
      if (value === undefined || !value.trim() || value.startsWith("--"))
        return {
          error: `${flagName} needs a value (${name === "port" ? "a TCP port number" : "an existing project directory"}).`,
        }
      if (found[name] !== undefined) return { error: `${flagName} was given more than once.` }
      found[name] = value
    } else if (mode === "lifecycle") {
      if (token === "--json") continue
      if (token.startsWith("--")) return { error: `Unknown option ${token.split("=")[0]}.` }
      if (token === command && !seenCommand) seenCommand = true
      else
        return {
          error: `Unexpected argument. Usage: opencomms runtime ${command} [--project <dir>] [--port <port>] [--json].`,
        }
    } else if (mode === "other" && /^--(?:project|port)/.test(token)) {
      // It looks like a target and is not one: it must not be ignored and answer from some other project.
      return { error: `Unknown option ${token.split("=")[0]}. A target is --project <dir> or --project=<dir>.` }
    }
  }
  if (found.port !== undefined && (!/^[1-9]\d{0,4}$/.test(found.port) || Number(found.port) > 65535))
    return { error: "--port must be a TCP port number." }
  return found
}

/** A refusal before anything is sent, in the command's own output mode (JSON stays machine-readable). */
function refusal(ctx: Context, message: string, lifecycle = true): CliResult {
  // The option parser already discarded the supplied value. Reapplying credential
  // masking to a bare option name would hide both the name and the command.
  const optionOnly = /^Unknown option --[a-zA-Z0-9_-]+ for runtime [a-z ]+\.$/.test(message)
  const text = (optionOnly ? message : plain(message)) + " Nothing was changed."
  return {
    code: 2,
    output: ctx.json
      ? visibleJson({
          ok: false,
          code: 2,
          state: "refused",
          ...(lifecycle ? { record: "not_checked", listener: "not_checked" } : {}),
          message: text,
        })
      : text,
  }
}

/**
 * Applies the one targeting policy to a runtime command before it does anything: the project and port that were SUPPLIED (in
 * either spelling, before or after the verb) are the ones used, a direct caller's own project is kept when the words name none, a
 * conflict is refused, and a supplied project must be an existing directory. Nothing supplied is ever replaced by the working
 * folder, the environment or the default port. The port is kept on this invocation only. Returns a refusal, or null.
 */
function selectTarget(ctx: Context, argv: string[], command: string, mode: TargetMode): CliResult | null {
  const lifecycle = mode === "lifecycle"
  const parsed = targetArguments(argv, command, mode)
  if ("error" in parsed) return refusal(ctx, parsed.error, lifecycle)
  // Only `undefined` means "no project was supplied". A blank one was supplied and is unusable: it is refused before a named
  // project can replace it or be compared with it, and it never becomes the working folder.
  if (ctx.project !== undefined && ctx.project.trim() === "")
    return refusal(ctx, "Choose an existing, accessible project directory.", lifecycle)
  if (parsed.project !== undefined) {
    const named = resolve(parsed.project)
    if (ctx.project !== undefined && resolve(ctx.project) !== named)
      return refusal(ctx, "The project was named twice, differently.", lifecycle)
    ctx.project = named
  }
  if (ctx.project !== undefined) {
    // Whoever supplied it (the words or a direct caller), blank or unusable never becomes the working folder.
    let usable = false
    try {
      usable = ctx.project.trim() !== "" && statSync(resolve(ctx.project)).isDirectory()
    } catch {
      usable = false
    }
    if (!usable) return refusal(ctx, "Choose an existing, accessible project directory.", lifecycle)
  }
  if (parsed.port !== undefined) ctx.port = parsed.port
  return null
}

/** Only an option with a known arity may precede the command. Never let
 * a misspelling consume "permissions" and route a later word as a command.
 * Agents and permissions validate their own entire argv with readOptions. */
function runtimePrefix(ctx: Context, argv: string[], command: string | undefined): CliResult | null {
  if (argv.indexOf("--json") !== argv.lastIndexOf("--json"))
    return refusal(ctx, "--json was given more than once.", false)
  if (command === "agents" || command === "permissions") return null
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!
    if (token === "--json" || token.startsWith("--project=") || token.startsWith("--port=")) continue
    if (token === "--project" || token === "--port") {
      i++
      continue
    }
    if (token === command || (!command && token === "--help")) return null
    return refusal(
      ctx,
      "Name the runtime command before its options. Only --json, --project and a lifecycle --port may come first.",
      false,
    )
  }
  return null
}

async function stop(ctx: Context): Promise<CliResult> {
  // One authenticated command to the console that answers, bound to its root, lifetime and project generation. No process is
  // chosen from a file name and no signal is sent. The outcome is reported as it was established, never assumed.
  const outcome = await stopConsole(ctx.project, ctx.port ? { port: ctx.port } : {})
  if (ctx.json) return { code: outcome.code, output: visibleJson(outcome) }
  const details = [
    outcome.state === "stopped" ? `Listener: ${outcome.listener}. Discovery record: ${outcome.record}.` : "",
    outcome.steps ? "Steps: " + outcome.steps.map((step) => `${step.name}=${step.state}`).join(", ") + "." : "",
  ].filter(Boolean)
  return { code: outcome.code, output: [outcome.message, ...details].join(String.fromCharCode(10)) }
}

/**
 * The master's reply as quoted rows, while it streams. Every row is marked, so no part of the reply can pass for a line of this
 * program or move the cursor. Characters that a terminal would act on or hide are named in place. Nothing else is changed or
 * masked: the runtime has already removed the credential values it knows.
 *
 * A piece of the stream can end anywhere, so text is shown only up to its last space. What follows can still join it.
 */
function replyRows(write: (row: string) => void) {
  const clusters = new Intl.Segmenter(undefined, { granularity: "grapheme" })
  let held = ""
  let row = ""
  let size = 0
  let boundary = 0 // where the row can be split after a space
  let open = false // a line has begun, even if it is still empty
  const end = () => {
    write(row ? "│ " + row : "│")
    row = ""
    size = boundary = 0
    open = false
  }
  const show = (text: string) => {
    if (!text) return
    open = true
    const limit = Math.max(20, Math.min(process.stdout.columns || 80, 120)) - 3
    const named = text
      .replace(/\t/g, "    ")
      .replace(
        /[\x00-\x1f\x7f-\x9f]|\p{Cs}/gu,
        (c) => "[U+" + c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0") + "]",
      )
    for (const { segment } of clusters.segment(showFormatting(named))) {
      const n = width(segment)
      if (size + n > limit) {
        const rest = boundary > 0 && size - width(row.slice(0, boundary)) + n <= limit ? row.slice(boundary) : ""
        row = row.slice(0, row.length - rest.length)
        end()
        open = true
        row = rest
        size = width(rest)
      }
      row += segment
      size += n
      if (segment === " ") boundary = row.length
    }
  }
  /** Lines that are complete. A carriage return at the end can still belong to a line feed that has not arrived. */
  const lines = (last: boolean) => {
    const parts = held.split(last ? /\r\n|[\n\r\x85\u2028\u2029]/ : /\r\n|[\n\x85\u2028\u2029]|\r(?=[^])/)
    held = parts.pop()!
    for (const part of parts) {
      show(part)
      end()
    }
  }
  return {
    push(text: string) {
      held += text
      lines(false)
      let settled = held.lastIndexOf(" ")
      // Text without spaces is not held back for ever. Split it between two whole characters.
      while (held.length - Math.max(settled, 0) > 128) {
        const from = Math.max(settled, 0)
        settled = from
        for (const { index } of clusters.segment(held.slice(from, from + 128))) if (index <= 64) settled = from + index
        if (settled === from) settled = from + 128
      }
      if (settled > 0) {
        show(held.slice(0, settled))
        held = held.slice(settled)
      }
    },
    /** Show what is held back, as a row of its own. */
    flush() {
      lines(true)
      show(held)
      held = ""
      if (open) end()
    },
  }
}

async function chat(ctx: Context, argv: string[]): Promise<CliResult> {
  const content = positionals(argv).slice(1).join(" ").trim()
  if (!content) return { code: 2, output: "opencomms runtime chat <message>" }
  const answer = (r: { status: number; payload: Payload }, human: string): CliResult => ({
    code: r.payload.ok ? 0 : exitCodeForStatus(r.status),
    output: ctx.json ? visibleJson(r.payload) : human,
  })
  const said = (payload: Payload) => plain(payload.message) || "The operation failed."
  // The console gives every project selection a new value. One value is pinned for the whole command, so the turn of another
  // selection, or of a runtime that was started again, is never shown as the answer to this message. Events are read without
  // the pin, because a pinned read is limited in size. The pin is checked right after each of them instead.
  const pin: { epoch?: string } = {}
  const pinned = (path: string, init?: { method: string; body: unknown }) =>
    consoleRequest(path, init, ctx.project, ctx.test, pin, ctx.port)
  const selected = await pinned("/api/workspace")
  if (!selected.payload.ok) return answer(selected, said(selected.payload))
  const before = await call(ctx, "GET", "/api/runtime/events?since=0&limit=1")
  if (!before.payload.ok) return answer(before, said(before.payload))
  const cursor = isRow(before.payload.data) ? before.payload.data : {}
  if (typeof cursor.seq !== "number" || !Number.isSafeInteger(cursor.seq) || cursor.seq < 0)
    return answer(
      { status: 0, payload: { ok: false, message: "Cannot verify the event cursor. Nothing was sent." } },
      "Cannot verify the event cursor. Nothing was sent.",
    )
  let since = cursor.seq
  const changed = "The console was restarted, or its project was changed or selected again"
  const sent = await pinned("/api/runtime/chat", { method: "POST", body: { content } })
  if (sent.status === 409 && !sent.dispatched) {
    const message = `${changed}. Nothing was sent. Check the selected project, then try again.`
    return answer({ status: 409, payload: { ok: false, message, sent: false } as Payload }, message)
  }
  // For this route the console uses this code only when its selection changed, before or after it took the message.
  if (sent.status === 409 && sent.payload.code === "temporarily_unavailable") {
    const message = `${changed} while the message was being sent. It may or may not have been sent. Check opencomms runtime status before you send it again.`
    return answer({ status: 409, payload: { ...sent.payload, outcome: "uncertain", message } as Payload }, message)
  }
  if (!sent.payload.ok) return answer(sent, said(sent.payload))
  const receipt = isRow(sent.payload.data) ? sent.payload.data : {}
  const messageId = receipt.message_id
  const stream = receipt.event_stream
  if (
    sent.payload.outcome != null ||
    typeof messageId !== "string" ||
    !/^msg_[a-zA-Z0-9_-]{1,60}$/.test(messageId) ||
    (stream !== undefined && (typeof stream !== "string" || !/^stream_[a-f0-9]{20}$/.test(stream)))
  ) {
    const message =
      "The send could not be confirmed. It may have arrived. Check opencomms runtime status before sending again."
    return answer(
      { status: 409, payload: { ok: false, code: "outcome_uncertain", outcome: "uncertain", message } as Payload },
      message,
    )
  }
  if (argv.includes("--no-wait")) return answer(sent, "Sent to the master AI.")

  let following = false
  let streamed = ""
  // A heading of this program stands between quoted rows of a different kind, so a reply cannot continue a request.
  let replying = false
  const reply = replyRows((row) => {
    if (!replying) process.stderr.write("Reply:\n")
    replying = true
    process.stdout.write(row + "\n")
  })
  const notice = (...rows: string[]) => {
    if (ctx.json) return
    reply.flush()
    replying = false
    process.stderr.write(rows.join("\n") + "\n")
  }
  /** The turn did not finish here. The message was accepted, so a script must not send it again by itself. */
  const stopped = (code: number, message: string, human: string, extra: Record<string, unknown> = {}): CliResult => {
    if (!ctx.json) reply.flush()
    return {
      code,
      output: ctx.json ? visibleJson({ ...extra, ok: false, message, sent: true, text: streamed }) : human,
    }
  }
  const requested = (request: unknown, withheld: unknown) => {
    const item = isRow(request) ? request : {}
    const id = word(item.id, "(ID cannot be shown)")
    if (typeof item.status === "string" && item.status !== "pending")
      return notice(`Permission request ${id}: already ${word(item.status, "ended")}.`)
    const { facts, issue, review } = permissionPreview(item)
    notice(
      `Waiting for your permission: ${id}`,
      ...(issue ? ["  Details withheld. " + (plain(withheld) || issue)] : quoteFacts(facts)),
      review ?? "  Review it with opencomms runtime permissions before you decide.",
    )
  }
  const resend = "Your message was sent. Check opencomms runtime status before you send it again."
  const closed = () => {
    const message = `The native runtime closed before the reply finished. ${resend}`
    return stopped(3, message, message, { state: "runtime_closed" })
  }
  const interrupted = () => {
    const message = "This reply can no longer be matched to the sent message. " + resend
    return stopped(3, message, message, { state: "reply_unconfirmed" })
  }
  if (cursor.event_stream !== undefined && cursor.event_stream !== stream) return interrupted()
  const deadline = Date.now() + 15 * 60_000
  while (Date.now() < deadline) {
    const polled = await call(ctx, "GET", `/api/runtime/events?since=${since}&wait_ms=20000&limit=500`)
    // Before anything of this answer is shown: it counts only if the selection is still the pinned one.
    const check = await pinned("/api/workspace")
    if (check.status === 409) {
      const message = `${changed}, so this reply cannot be followed. ${resend}`
      return stopped(3, message, message, { state: "project_changed" })
    }
    if (
      check.payload.ok &&
      !polled.payload.ok &&
      polled.payload.code === "temporarily_unavailable" &&
      isRow(polled.payload.data) &&
      polled.payload.data.reason === "runtime_closed"
    )
      return closed()
    const failed = polled.payload.ok ? check : polled
    if (!failed.payload.ok)
      return stopped(
        exitCodeForStatus(failed.status),
        failed.payload.message ?? "The reply could not be read.",
        `${said(failed.payload)}\n${resend}`,
        { ...failed.payload },
      )
    const data = polled.payload.data as {
      events: Array<{ seq: number; type: string; agent_id?: string; data: any }>
      seq: number
      active?: boolean
      reset?: boolean
      event_stream?: string
    }
    // A closed runtime answers at once and has nothing to wait for. An older console never says so: it keeps waiting.
    if (data?.active === false) return closed()
    // The same console can close and reopen a project between polls.
    // Losing events can also hide a turn boundary. Never concatenate the
    // next turn or another command's reply with the accepted message.
    if (
      !data ||
      data.reset ||
      data.event_stream !== stream ||
      !Number.isSafeInteger(data.seq) ||
      data.seq < since ||
      !Array.isArray(data.events) ||
      (data.seq > since && !data.events.length)
    )
      return interrupted()
    for (const event of data.events) {
      if (!event || event.seq !== since + 1 || event.seq > data.seq) return interrupted()
      since = event.seq
      // The runtime can withhold the content of an event. Its fields are then missing.
      const fields = isRow(event.data) ? event.data : {}
      if (event.type === "turn_started" && event.agent_id === "master") {
        const messages = fields.messages
        if (following || !Array.isArray(messages) || !messages.every((id) => typeof id === "string"))
          return interrupted()
        following = messages.includes(messageId)
        continue
      }
      if (following && event.type === "permission_requested") requested(fields.request, fields.withheld)
      if (event.agent_id !== "master") continue
      if (event.type === "agent_status" && (fields.status === "paused" || fields.status === "terminated")) {
        const message = `The master is ${fields.status}. ${resend}`
        return stopped(3, message, message, { state: fields.status })
      }
      if (!following) {
        if (event.type === "agent_status" && (fields.status === "blocked" || fields.status === "failed"))
          return interrupted()
        continue
      }
      if (event.type === "text_delta") {
        if (typeof fields.delta !== "string") {
          notice("Part of the reply was withheld. " + plain(fields.withheld))
          continue
        }
        streamed += fields.delta
        if (!ctx.json) reply.push(fields.delta)
      } else if (event.type === "tool_call")
        notice(
          "The master asked to use a tool:",
          ...(typeof fields.tool === "string"
            ? quoteStatus([
                ["Tool", fields.tool],
                ["Summary, can be cut", fields.summary],
              ])
            : ["  Details withheld. " + plain(fields.withheld)]),
        )
      else if (event.type === "agent_status" && (fields.status === "blocked" || fields.status === "failed"))
        return stopped(
          1,
          `The master is ${fields.status}: ${typeof fields.detail === "string" ? fields.detail : ""}`,
          [`The master is ${fields.status}.`, ...quoteStatus([["Detail", fields.detail]])].join("\n"),
          { state: fields.status },
        )
      else if (event.type === "turn_completed") {
        if (typeof fields.text !== "string") {
          const message = "The turn ended, but its final text was withheld. " + plain(fields.withheld)
          return stopped(1, message, message)
        }
        if (ctx.json) return { code: 0, output: visibleJson({ ok: true, text: fields.text }) }
        // A turn can end with a note that was never streamed, for example at the step limit.
        if (!streamed.includes(fields.text)) {
          reply.flush()
          reply.push(fields.text)
        }
        reply.flush()
        return { code: 0, output: "" }
      }
    }
  }
  const late = "No reply within 15 minutes. The master is still working; check opencomms runtime status."
  return stopped(1, late, late)
}

async function readSecret(ctx: Context, argv: string[]): Promise<string> {
  const fromEnv = flag(argv, "--from-env")
  if (fromEnv) {
    const value = process.env[fromEnv]
    if (!value) throw new Error(`Environment variable ${fromEnv} is not set.`)
    return value
  }
  if (ctx.stdin) return ctx.stdin()
  if (process.stdin.isTTY)
    throw new Error("Pipe the secret on stdin or use --from-env <VAR>; it is never taken as an argument.")
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString("utf8").trim()
}

// ---- rework ----
const REWORK_VALUES = ["--agent", "--note", "--expected-task", "--request-id"]
const REWORK_SWITCHES = ["--confirm-stopped", "--retry"]
const NOTE_LIMIT = 4000

/** The task and options of a rework command. A stray word is refused: an unquoted note must not be sent cut short. */
function reworkOptions(argv: string[]): { id: string; given: Map<string, string> } | { error: string } {
  const read = readOptions(argv, "runtime tasks rework", REWORK_VALUES, REWORK_SWITCHES)
  if ("error" in read) return read
  const { words, given } = read
  const id = words[2]
  if (!id) return { error: "Name the task: opencomms runtime tasks rework <task-id>." }
  if (words.length > 3) return { error: "Unexpected words after the task ID. Put the whole note in quotes." }
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id))
    return { error: "That is not a task ID. Copy it from opencomms runtime tasks." }
  return { id, given }
}

/** The saved task and the agents, or undefined when the open runtime could not be read or does not hold exactly one such task. */
async function savedTask(ctx: Context, id: string) {
  const r = await call(ctx, "GET", "/api/runtime")
  const data = (r.payload.data ?? {}) as { available?: unknown; tasks?: unknown; agents?: unknown }
  const known = r.payload.ok && data.available === true && Array.isArray(data.tasks)
  const found = known ? (data.tasks as any[]).filter((task) => task?.id === id) : []
  return { r, known, agents: data.agents, task: found.length === 1 ? found[0] : undefined }
}

function reworkReview(ctx: Context, view: ReworkView, revision: string): CliResult {
  if (ctx.json) {
    const { id, version: _version, ...shown } = view
    return { code: 0, output: visibleJson({ ok: true, data: { task_id: id, task_revision: revision, ...shown } }) }
  }
  const evidence = view.evidence.map((item) => {
    const cut = cleanDisplayLine(item.text).length > 2000 || item.text.length > 131072
    return `  ${cleanDisplayLine(item.label)}${cut ? " (shortened, --json shows all of it)" : ""}\n    | ${displayEvent(item.text, [], 2000)}`
  })
  const workers = view.workers.map(
    (worker) =>
      "  " +
      [worker.id, displayEvent(worker.name, [], 80), displayEvent(worker.role, [], 80), worker.status, worker.note]
        .filter(Boolean)
        .map(cleanDisplayLine)
        .join("  "),
  )
  return {
    code: 0,
    output: [
      "Rework: " + displayEvent(view.title, [], 200),
      `Task ${view.id} · ${view.state}`,
      ...(view.effects === "none"
        ? ["The earlier work was stopped before it started."]
        : view.effects
          ? ["The earlier work was stopped. What it already did is not confirmed or undone."]
          : []),
      "",
      "Instructions and earlier evidence (untrusted text)",
      ...(evidence.length ? evidence : ["  None recorded."]),
      "",
      "Workers",
      ...(workers.length ? workers : ["  None running. Deploy one with opencomms runtime agents deploy."]),
      "",
      "This creates a new task. The earlier task and its evidence stay closed. Waiting tasks move to the new one only if they",
      "have not started. The new result needs an independent review. Provider charges may apply. To assign it:",
      `  opencomms runtime tasks rework ${view.id} --agent WORKER_ID --note "WHAT NEEDS TO CHANGE" --expected-task ${revision}`,
      ...(view.effects ? ["Check what the earlier work already did, then add --confirm-stopped."] : []),
    ].join("\n"),
  }
}

/**
 * Failed, cancelled or rejected native work, reviewed and assigned again. Without options it only reads. An assignment is sent once,
 * for the task as it was reviewed. The runtime decides whether it is allowed. The process ends after each answer, so after an unclear
 * one the operator repeats the command with --retry and its request ID: the same request, which skips only the "task changed" check.
 */
async function rework(ctx: Context, argv: string[]): Promise<CliResult> {
  const parsed = reworkOptions(argv)
  if ("error" in parsed) return refusal(ctx, parsed.error, false)
  const { id, given } = parsed
  const agent = given.get("--agent")
  const note = given.get("--note")
  const expected = given.get("--expected-task")
  const supplied = given.get("--request-id")
  const retry = given.has("--retry")
  if (given.size) {
    if (!agent || !note) return refusal(ctx, "Give both --agent and --note to assign the rework.", false)
    if (note.length > NOTE_LIMIT)
      return refusal(ctx, `The note is ${note.length} characters. Shorten it to ${NOTE_LIMIT}.`, false)
    if (supplied !== undefined && !/^[A-Za-z0-9_-]{1,128}$/.test(supplied))
      return refusal(ctx, "--request-id takes 1 to 128 letters, digits, underscores or hyphens.", false)
    if (retry && !supplied) return refusal(ctx, "--retry needs the --request-id of the request it repeats.", false)
    if (!retry && !expected)
      return refusal(
        ctx,
        `Review the task first with opencomms runtime tasks rework ${id}, then add the --expected-task it prints.`,
        false,
      )
    if (expected !== undefined && !isReworkRevision(expected))
      return refusal(ctx, "--expected-task takes the revision printed by the review (rt1_ and 32 hex digits).", false)
  }
  if (!retry) {
    const now = await savedTask(ctx, id)
    if (!now.known) {
      const why = now.r.payload.ok
        ? "No runtime is open in this project. Start it to see its tasks."
        : cleanDisplayLine(now.r.payload.message ?? "The task could not be read.")
      return { ...refusal(ctx, why, false), code: now.r.payload.ok ? 1 : exitCodeForStatus(now.r.status) }
    }
    if (!now.task) return { ...refusal(ctx, `No task ${id} in this project.`, false), code: 5 }
    const replacement = now.task.verification?.replaced_by
    if (replacement)
      return refusal(
        ctx,
        `Task ${id} was already replaced by ${cleanDisplayLine(String(replacement))}. To confirm an earlier request, repeat it with --retry and its --request-id.`,
        false,
      )
    const view = reworkView(now.task, now.agents)
    if (!view)
      return refusal(
        ctx,
        `Task ${id} is ${cleanDisplayLine(now.task.status)}. Only failed, cancelled or rejected work can be assigned again.`,
        false,
      )
    const revision = now.task.rework_revision
    if (!isReworkRevision(revision))
      return refusal(
        ctx,
        "This console did not return a usable revision. Open a matching console and review the task again.",
        false,
      )
    if (!given.size) return reworkReview(ctx, view, revision)
    if (revision !== expected) return refusal(ctx, `Task ${id} changed since that review. Review it again.`, false)
    if (!view.workers.some((worker) => worker.id === agent))
      return refusal(ctx, "That worker is not running. Use a worker ID printed by the review.", false)
    if (view.effects && !given.has("--confirm-stopped"))
      return refusal(ctx, "The earlier work was stopped. Check what it already did, then add --confirm-stopped.", false)
  }

  const request = supplied ?? "cli_rework_" + randomUUID()
  // Before sending: a command that is interrupted can still be repeated with this ID.
  if (!supplied) process.stderr.write("Request " + request + "\n")
  // Only the operator's own words decide the request, so a retry is identical even though the task has changed since.
  const r = await call(ctx, "POST", "/api/runtime/tasks", {
    action: "rework",
    task_id: id,
    agent_id: agent,
    note,
    ...(expected ? { expected_task: expected } : { replay_only: true }),
    ...(given.has("--confirm-stopped") ? { confirm_stopped: true } : {}),
    operation_id: request,
  })
  const answer = r.payload
  const made = reworkReceipt(id, answer)
  if (made)
    return {
      code: 0,
      output: ctx.json
        ? visibleJson({ ...answer, state: "assigned", request_id: request })
        : [
            "Rework assigned",
            "New task      " + made,
            `Earlier task  ${id} · closed, evidence kept`,
            "Worker        " + cleanDisplayLine(agent),
            "The new result needs an independent review before waiting tasks can start.",
          ].join("\n"),
    }

  const said = showFormatting(cleanDisplayLine(answer.message)).trim() || "No usable answer arrived."
  const refused = (text: string): CliResult => ({
    code: exitCodeForStatus(r.status),
    output: ctx.json ? visibleJson({ ...answer, state: "refused", request_id: request, message: text }) : text,
  })
  const unconfirmed = (text: string, replacement?: string): CliResult => ({
    // Fixed: the HTTP status of an unclear answer would read as a refusal.
    code: 1,
    output: ctx.json
      ? visibleJson({
          ok: false,
          code: "outcome_uncertain",
          outcome: "uncertain",
          state: "unconfirmed",
          request_id: request,
          ...(replacement ? { replaced_by: replacement } : {}),
          message: text,
        })
      : text,
  })
  // An outcome is attached to answers that were lost or never matched. Only an answer without one says what happened, and on a
  // retry an answer that never looked at the request says nothing about the first one.
  const answered = answer.ok === false && answer.outcome == null
  if (answered && !retry) {
    if (r.absent || r.status === 0) return refused(said + " Nothing was sent.")
    if (answer.code === "permission_denied" || answer.code === "not_configured")
      return refused(said + " No work was assigned.")
  }
  // The runtime uses one code for a refusal and an unexpected error, and the console can answer "unavailable" after the work was
  // saved. The saved task tells them apart.
  if (
    answered &&
    (answer.code === "execution_failed" ||
      (!retry && (answer.code == null || answer.code === "temporarily_unavailable")))
  ) {
    const now = await savedTask(ctx, id)
    const replacement = now.task?.verification?.replaced_by
    if (replacement) {
      const shown = cleanDisplayLine(String(replacement))
      return unconfirmed(
        `${said} Task ${id} now has a replacement, ${shown}, which this answer does not confirm as yours. Check its worker and instructions.`,
        shown,
      )
    }
    if (now.task) return refused(said + " No work was assigned.")
  }
  return unconfirmed(
    `${said}\nRework not confirmed. A replacement for ${id} may already exist. To check, repeat the same command with --retry --request-id ${request}. That sends the same request and cannot assign the work twice.`,
  )
}

type Row = Record<string, unknown>
const isRow = (value: unknown): value is Row => !!value && typeof value === "object" && !Array.isArray(value)

/** Agent text exactly as it is, or undefined when a terminal would hide, mask or change any of it. */
function visiblePolicyValue(value: unknown, max: number): value is string {
  return visibleTarget(value, max) && clean(value) === value
}
function fullyVisible(value: unknown): string | undefined {
  return visiblePolicyValue(value, 2000) ? value : undefined
}

/**
 * Labelled agent text. Every row is marked, so none of it can pass for a line of this program, and a wrapped row is indented,
 * so padded text cannot pass for another label.
 */
function quoteFacts(facts: ReadonlyArray<readonly [label: string, value: string]>, continued = false): string[] {
  const columns = Math.max(20, Math.min(process.stdout.columns || 80, 120)) - 7
  return facts.flatMap(([label, value]) =>
    wrap(
      [
        continued
          ? value
          : `${label} · ${showFormatting(value, label === "Arguments" || label.endsWith(" (JSON)") ? "json" : true)}`,
      ],
      columns,
      Number.POSITIVE_INFINITY,
      new Set([0]),
    ).map((row, i) => "    " + (i || continued ? "│   " + row.slice(2) : row)),
  )
}

/**
 * The exact arguments of a file change, last and complete. They stay JSON text, so every character of the file is accounted for,
 * with a new row after each escaped line break. All rows after the first are indented, so no line of the file looks like a label.
 */
function quoteReview(facts: ReadonlyArray<readonly [label: string, value: string]>): string[] {
  const text = facts.find(([label]) => label === "Arguments")?.[1] ?? ""
  const [first = "", ...rest] = permissionLines(text, Number.POSITIVE_INFINITY)
  const others = facts.filter(([label]) => label !== "Arguments")
  return [...quoteFacts([...others, ["Arguments", first]]), ...rest.flatMap((value) => quoteFacts([["", value]], true))]
}

/** The same JSON value, with every control and invisible character escaped so printing it cannot steer a terminal. */
const visibleJson = (value: unknown, pretty = false) =>
  (pretty ? JSON.stringify(value, null, 2) : jsonLine(value)).replace(
    /[\x7f-\x9f\u2028\u2029\u2800\p{Cf}\p{Default_Ignorable_Code_Point}]/gu,
    (found) => found.replace(/[^]/g, (unit) => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0")),
  )

/** One read of the open runtime's permissions. `known` is false when no runtime is open, which is not the same as none. */
async function readPermissions(ctx: Context, pin?: { epoch?: string }) {
  const r = await consoleRequest("/api/runtime", undefined, ctx.project, ctx.test, pin, ctx.port)
  const data = isRow(r.payload.data) ? r.payload.data : {}
  const from = isRow(data.permissions) ? data.permissions : {}
  const rows = (name: string) => (Array.isArray(from[name]) ? (from[name] as unknown[]).filter(isRow) : [])
  return {
    r,
    data,
    known: r.payload.ok === true && data.available === true && permissionSnapshotKnown(from),
    idle: data.available === false && data.active !== true && from.unavailable === true,
    recovery: permissionRecovery(from, visiblePolicyValue),
    recordingIssue: from.recording_issue === true,
    revision:
      typeof from.policy_revision === "string" && /^[0-9a-f]{64}$/.test(from.policy_revision)
        ? from.policy_revision
        : undefined,
    invalidRevision:
      from.policy_revision !== undefined &&
      (typeof from.policy_revision !== "string" || !/^[0-9a-f]{64}$/.test(from.policy_revision)),
    pending: rows("pending"),
    history: rows("history"),
    completionOrder: from.history_order === "completion",
    project: typeof data.project === "string" ? data.project : "",
    grants: rows("grants"),
    rules: rows("rules"),
  }
}
type Permissions = Awaited<ReturnType<typeof readPermissions>>

const reviewRequest = (request: Row) => runtimePermissionReview(request, clean, showFormatting, containsRedaction)
const knownId = (value: unknown, kind: "perm" | "grant" | "rule") =>
  typeof value === "string" &&
  (kind === "rule" ? /^rule_[a-zA-Z0-9_-]{1,59}$/ : new RegExp(`^${kind}_[a-f0-9]{20}$`)).test(value)
    ? value
    : "(ID cannot be shown)"
const when = (value: unknown) =>
  Number.isSafeInteger(value) && Math.abs(value as number) <= 8.64e15
    ? new Date(value as number).toISOString()
    : "at an unknown time"
const NOT_ACTIVE = "The native runtime is not active"
const UNKNOWN_PERMISSIONS =
  "The current permission state could not be verified. Refresh the original project and check its permissions."
/** A file change whose text is too long for the list. It has to be read in full, and approved with the ID of that review. */
const needsReview = (request: Row) => request.review_required === true

/** Show only a verifiable scope. Large file contents require a separate
 * read with a matching review ID and must never enter a status line. */
function permissionPreview(request: Row) {
  const file =
    needsReview(request) &&
    (request.tool === "write_file" || request.tool === "edit_file") &&
    typeof request.id === "string" &&
    /^perm_[a-f0-9]{20}$/.test(request.id)
  const { facts, issue } = reviewRequest(file ? { ...request, incomplete: undefined } : request)
  return {
    facts: facts.filter(([label]) => ["Agent ID", "Tool", "Scope"].includes(label.replace(/ \(JSON\)$/, ""))),
    issue,
    review:
      file && !issue
        ? `  Read all of it with opencomms runtime permissions review ${request.id} before you approve it.`
        : undefined,
  }
}

function permissionList(p: Permissions): string {
  if (p.idle)
    return `${NOT_ACTIVE}, so its waiting requests, grants and rules are not known here. Start it with opencomms runtime start.`
  if (!p.known) return UNKNOWN_PERMISSIONS
  const requests = p.pending.flatMap((request) => {
    const id = knownId(request.id, "perm")
    if (needsReview(request)) {
      // Everything but the file text is checked here. The text itself is only read by the review.
      const { facts, review } = permissionPreview(request)
      if (review)
        return [
          `${id}  expires ${when(request.expires_at)}`,
          "  Untrusted request details, without the file text:",
          ...quoteFacts(facts),
          review,
        ]
    }
    const { facts, issue } = reviewRequest(request)
    return issue
      ? [id, "  Details withheld. " + issue]
      : [`${id}  expires ${when(request.expires_at)}`, "  Untrusted request details:", ...quoteFacts(facts)]
  })
  /** A grant or rule, or a note that part of it cannot be shown. A changed scope would describe different access. */
  const saved = (id: string, head: string, item: Row, agent: unknown) => {
    const every = (value: unknown, what: string) => (value === "*" ? `* (every ${what})` : fullyVisible(value))
    const fields = [
      ["Agent ID", every(agent, "agent")],
      ["Tool", every(item.tool, "tool")],
      ["Scope", fullyVisible(item.scope)],
      ...(item.note === undefined || item.note === "" ? [] : [["Note", fullyVisible(item.note)]]),
    ] as Array<[string, string | undefined]>
    const facts = fields.filter((field): field is [string, string] => field[1] !== undefined)
    return facts.length === fields.length
      ? [`${id}  ${head}`, ...quoteFacts(facts)]
      : [`${id}  ${head}`, "  Details withheld. Some are hidden or incomplete. Check the policy before making changes."]
  }
  const grants = p.grants.flatMap((grant) =>
    saved(
      knownId(grant.id, "grant"),
      "allow, ends when the agent stops or the runtime closes" +
        (grant.expires_at === null ? "" : `, or ${when(grant.expires_at)}`),
      grant,
      grant.agent_id,
    ),
  )
  const describeRule = (rule: Row) => {
    const effect = ["allow", "ask", "deny"].includes(String(rule.effect)) ? String(rule.effect) : "unknown effect"
    const reach =
      rule.origin === "decision"
        ? "in the approved agent context"
        : rule.origin === "operator" || effect !== "allow"
          ? "in all matching contexts of this project"
          : "inactive, its origin is not verified"
    return saved(knownId(rule.id, "rule"), `${effect}, ${reach}`, rule, rule.agent)
  }
  const alert = [
    ...(p.recordingIssue ? ["A permission record or notification may be incomplete. Check project storage."] : []),
    ...(p.recovery.message ? [p.recovery.message] : []),
    ...(p.invalidRevision ? [UNKNOWN_PERMISSIONS] : []),
  ]
  if (p.recovery.pending && p.revision) {
    if (p.recovery.active.length) alert.push("Save active restrictions", ...p.recovery.active.flatMap(describeRule))
    if (p.recovery.stored.length) alert.push("Remove saved allow rules", ...p.recovery.stored.flatMap(describeRule))
    alert.push(`After reviewing these changes, use opencomms runtime permissions save --expected-policy ${p.revision}`)
  }
  // Older consoles listed requests in the order they were asked.
  const ended = (item: Row) => Number(isRow(item.decision) && item.decision.at) || 0
  const finished = p.history.filter((item) => item.status !== "pending")
  if (!p.completionOrder) finished.sort((a, b) => ended(b) - ended(a))
  const recent = finished.slice(0, 10)
  const decided = recent.map((item) => {
    const decision = isRow(item.decision) ? item.decision : {}
    const status = ["approved", "denied", "expired", "cancelled"].includes(String(item.status))
      ? item.status
      : "unknown"
    const kind = ["once", "session", "scope", "persistent"].includes(String(decision.kind)) ? decision.kind : ""
    return line([
      knownId(item.id, "perm"),
      String(status),
      String(kind),
      decision.at === undefined ? "" : when(decision.at),
    ])
  })
  return [
    ...(alert.length ? [...alert, ""] : []),
    `Waiting requests (${p.pending.length})`,
    ...requests,
    ...(p.pending.length && !p.recovery.blocked && !p.invalidRevision
      ? ["Decide with opencomms runtime permissions approve <request-id> or deny <request-id>."]
      : []),
    "",
    `Grants (${p.grants.length})`,
    ...grants,
    "",
    `Rules (${p.rules.length})`,
    ...p.rules.flatMap(describeRule),
    ...(decided.length ? ["", `Recent decisions (last ${decided.length})`, ...decided] : []),
    ...(p.revision && (p.rules.length || p.grants.length || p.recovery.pending)
      ? ["", "Policy revision: " + p.revision]
      : []),
  ].join("\n")
}

const permissionSaid = (payload: Payload) => plain(payload.message) || "The operation failed."
const permissionAnswer = (ctx: Context, r: { status: number; payload: Payload }, human: string): CliResult => ({
  code: r.payload.ok ? 0 : exitCodeForStatus(r.status) || 1,
  output: ctx.json ? visibleJson(r.payload) : human,
})
/** A failure that this program explains itself, because the client's own words are about another command. */
const permissionFailure = (ctx: Context, code: number, reason: string, message: string): CliResult => ({
  code,
  output: ctx.json ? visibleJson({ ok: false, code: reason, message }) : message,
})

/**
 * All reads and writes, including an observation after a lost reply, are
 * held to the same console selection, even across a switch away and back.
 */
async function pinnedPermissions(ctx: Context) {
  const pin: { epoch?: string } = {}
  const pinned = (path: string, init?: { method: string; body: unknown }) =>
    consoleRequest(path, init, ctx.project, ctx.test, pin, ctx.port)
  const selected = await pinned("/api/workspace")
  return {
    selected,
    read: () => readPermissions(ctx, pin),
    post: (body: Row) => pinned("/api/runtime/permissions", { method: "POST", body }),
  }
}
type PinnedPost = Awaited<ReturnType<typeof pinnedPermissions>>["post"]
const moved = (ctx: Context) =>
  permissionFailure(
    ctx,
    3,
    "project_changed",
    "The console was restarted, or its project was changed or selected again. No decision was sent. Check the selected project, then list the requests again.",
  )

/** The one waiting request with this ID and the state it was read from, or the reason why there is none. */
function waitingRequest(ctx: Context, id: string, state: Permissions): { request: Row; project: string } | CliResult {
  const refuse = (text: string) => refusal(ctx, text, false)
  if (state.r.status === 409) return moved(ctx)
  if (!state.r.payload.ok)
    return permissionAnswer(ctx, state.r, permissionSaid(state.r.payload) + " No decision was sent.")
  if (state.idle)
    return refuse(`${NOT_ACTIVE}, so nothing is waiting for a decision. Start it with opencomms runtime start.`)
  if (!state.known || state.invalidRevision) return refuse(UNKNOWN_PERMISSIONS)
  if (state.recovery.blocked) return refuse(state.recovery.message)
  const waiting = state.pending.filter((item) => item.id === id)
  if (waiting.length === 1) return { request: waiting[0]!, project: state.project }
  const past = state.history.find((item) => item.id === id)?.status
  return refuse(
    ["approved", "denied", "expired", "cancelled"].includes(String(past))
      ? `This request was already ${past}.`
      : "No such waiting request. Run permissions to list them.",
  )
}

/**
 * The complete details of a large file change, read now, with the ID that an approval has to name. Nothing is returned unless
 * the answer belongs to this request and every part of it can be shown. Reading decides nothing, so a lost answer is only
 * reported.
 */
async function completeReview(ctx: Context, post: PinnedPost, project: string, pending: Row) {
  const r = await post({ action: "review", request_id: pending.id })
  if (r.status === 409 && !r.dispatched) return moved(ctx)
  const { outcome } = r.payload as Payload & { outcome?: unknown }
  if (r.payload.ok !== true && outcome == null && r.payload.message)
    return permissionAnswer(ctx, r, permissionSaid(r.payload) + " No decision was sent.")
  if (r.payload.ok !== true)
    return permissionFailure(
      ctx,
      exitCodeForStatus(r.status) || 1,
      "review_unavailable",
      "The complete request could not be read. No decision was sent.",
    )
  const complete = await completePermissionReview(r.payload, project, pending)
  const checked = complete && reviewRequest(complete.request)
  if (!complete || !checked || checked.issue)
    return refusal(
      ctx,
      "The complete request could not be verified, so it is not shown and cannot be approved. List the requests again, or deny it and ask for a smaller change.",
      false,
    )
  return { ...complete, facts: checked.facts }
}

// The project is part of a permission decision even when the command ran
// in that directory. Check the raw name and its exact displayed spelling.
const readablePolicyProject = (project: string) =>
  visiblePolicyValue(project, 4096) && visiblePolicyValue(showFormatting(project, true), 4096)
const hiddenPolicyProject =
  "The project path cannot be shown safely. Verify the selected project before changing access."

/** Show everything about one waiting request. This never decides it. */
async function reviewPermission(ctx: Context, id: string): Promise<CliResult> {
  const { selected, read, post } = await pinnedPermissions(ctx)
  if (!selected.payload.ok) return permissionAnswer(ctx, selected, permissionSaid(selected.payload))
  const found = waitingRequest(ctx, id, await read())
  if ("code" in found) return found
  const { request, project } = found
  if (!readablePolicyProject(project)) return refusal(ctx, hiddenPolicyProject, false)
  const head = [
    `${knownId(id, "perm")}  expires ${when(request.expires_at)}`,
    ...quoteFacts([["Project", project]]),
    "  Untrusted request details:",
  ]
  const shown = (data: Row, rows: string[]): CliResult => ({
    code: 0,
    output: ctx.json ? visibleJson({ ok: true, data: { request_id: id, project, ...data } }) : rows.join("\n"),
  })
  const approve = `opencomms runtime permissions approve ${id}`
  const deny = `To refuse it: opencomms runtime permissions deny ${id}`
  if (!needsReview(request)) {
    const { facts, issue } = reviewRequest(request)
    if (issue) return refusal(ctx, issue, false)
    return shown({ request }, [
      ...head,
      ...quoteFacts(facts),
      "This request needs no review ID.",
      `To allow only this call: ${approve}`,
      deny,
    ])
  }
  const full = await completeReview(ctx, post, project, request)
  if ("code" in full) return full
  return shown({ review_id: full.review_id, request: full.request }, [
    ...head,
    ...quoteReview(full.facts),
    "The arguments are complete. A row that ends in \\n ends a line of the text.",
    `Review ID: ${full.review_id}`,
    `To allow only this call: ${approve} --review-id ${full.review_id}`,
    deny,
  ])
}

/**
 * Send one decision and report only what its receipt proves. The request is read first, because a receipt can only be checked
 * against the request it decides. An unclear answer is never repeated: the decision may already be in force.
 */
async function decidePermission(ctx: Context, body: Row, id = ""): Promise<CliResult> {
  const deciding = body.action === "decide"
  const saving = body.action === "save_policy"
  const answer = (r: { status: number; payload: Payload }, human: string) => permissionAnswer(ctx, r, human)
  const said = permissionSaid
  const { selected, read, post } = await pinnedPermissions(ctx)
  if (!selected.payload.ok) return answer(selected, said(selected.payload) + " Nothing was sent.")
  const state = await read()
  const refuse = (text: string) => refusal(ctx, text, false)
  let request: Row | undefined
  if (deciding) {
    const found = waitingRequest(ctx, id, state)
    if ("code" in found) return found
    request = found.request
    if (body.decision !== "deny" && !readablePolicyProject(found.project)) return refuse(hiddenPolicyProject)
    if (body.decision !== "deny" && needsReview(request)) {
      const again = `Read it with opencomms runtime permissions review ${knownId(id, "perm")}, then approve it with the review ID shown there.`
      if (body.review_id === undefined) return refuse(`This file change has to be reviewed in full first. ${again}`)
      // The details are read again now, so what is approved is still what that review showed.
      const full = await completeReview(ctx, post, found.project, request)
      if ("code" in full) return full
      if (full.review_id !== body.review_id)
        return refuse(`This review ID is not the current one of this request. ${again}`)
    } else if (body.decision !== "deny") {
      if (body.review_id !== undefined && request.incomplete === true)
        return permissionFailure(
          ctx,
          2,
          "review_unavailable",
          "Complete details are unavailable. Deny it or ask for a smaller change. No decision was sent.",
        )
      if (body.review_id !== undefined)
        return refuse("This request needs no review ID. Read it in the list, then approve it without --review-id.")
      // The other consoles offer no approval for a request they cannot show in full either.
      const { issue } = reviewRequest(request)
      if (issue) return refuse(issue)
    }
  } else {
    if (state.r.status === 409) return moved(ctx)
    if (!state.r.payload.ok) return answer(state.r, said(state.r.payload) + " Nothing was sent.")
    if (state.idle) return refuse(NOT_ACTIVE + ". Check the project before changing permissions.")
    if (!state.known || state.invalidRevision) return refuse(UNKNOWN_PERMISSIONS)
    if (state.recovery.blocked) return refuse(state.recovery.message)
    const restricted = !readablePolicyProject(state.project)
    if (
      restricted &&
      (!state.revision ||
        !permissionRestrictionPath(state.project, visiblePolicyValue, showFormatting, containsRedaction))
    )
      return refuse(hiddenPolicyProject)
    if (body.expected_policy !== undefined && body.expected_policy !== state.revision)
      return refuse("Rules or grants changed. List and review the current policy again.")
    if (saving) {
      if (!state.recovery.pending) return refuse("There are no active restrictions waiting to be saved.")
    } else {
      const grant = state.grants.find((item) => item.id === id)
      const entry = grant ?? state.rules.find((item) => item.id === id)
      if (!entry) return permissionFailure(ctx, 2, "not_found", "No such grant or rule. It is not listed now.")
      if (!permissionEntryVisible(entry, !!grant, visiblePolicyValue))
        return refuse("Details of this entry are hidden or incomplete. Check the saved policy first.")
      if (restricted && !grant && entry.effect !== "allow") return refuse(hiddenPolicyProject)
      if (state.revision) body.expected_policy = state.revision
    }
  }
  const r = await post(body)
  if (r.status === 409 && !r.dispatched) return moved(ctx)
  if (!r.dispatched) return answer(r, said(r.payload) + " Nothing was sent.")
  if (permissionReceipt(r.payload, body, request)) {
    if (saving) return answer(r, "Policy saved.")
    if (!deciding) return answer(r, "Revoked.")
    const { kind, scope } = (r.payload.data as { permission: { kind: string; scope?: string } }).permission
    const effect =
      "  " + permissionEffect(kind, request!.category, String(request!.scope), body.scope as string | undefined)
    if (kind === "deny") return answer(r, "Denied.\n" + effect)
    if (scope === undefined) return answer(r, "Approved.\n" + effect)
    const facts = [
      ["Agent ID", String(request!.agent_id)],
      ["Tool", String(request!.tool)],
      ["Scope", scope],
    ] as const
    return answer(r, ["Approved.", effect, ...quoteFacts(facts)].join("\n"))
  }
  const outcome = permissionOutcome(r.payload, body)
  if (outcome === "refused" && (!deciding || r.payload.code !== "execution_failed" || ctx.json))
    return answer(r, said(r.payload))
  if (outcome === "active_only")
    return answer(
      r,
      "This restriction is active only in this session. Access may return after restart. Check project storage, then review opencomms runtime permissions to save the policy.",
    )
  if (outcome === "session_revoked")
    return answer(
      r,
      "The session grant was removed, but recording the change failed. Check project storage and opencomms runtime permissions.",
    )
  const after = await read().catch(() => undefined)
  const observed = permissionObservation(
    after?.known ? after.data : undefined,
    state.project,
    body,
    request,
    permissionReceipt,
  )
  if (outcome === "refused") return answer(r, said(r.payload) + " " + observed)
  const message = `Permission ${deciding ? "decision" : "change"} unconfirmed. Nothing was repeated. Check opencomms runtime permissions before you try again. ${observed}`
  return {
    code: 1,
    output: ctx.json
      ? visibleJson({
          ok: false,
          code: "outcome_uncertain",
          message,
          ...(id ? { request_id: id } : { expected_policy: body.expected_policy }),
        })
      : message + (id ? " ID " + showFormatting(clean(id)) : ""),
  }
}

async function modelPrice(ctx: Context, argv: string[]): Promise<CliResult> {
  const options = readOptions(argv, "runtime price", ["--input", "--output", "--expected-revision"], ["--remove"])
  const refuse = (message: string) => refusal(ctx, message, false)
  if ("error" in options) return refuse(options.error)
  const { words, given } = options
  const [, provider, model] = words
  if (
    words.length !== 3 ||
    !provider ||
    !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(provider) ||
    !model ||
    model === "__proto__" ||
    plain(model) !== model
  )
    return refuse("Give an exact provider ID and model ID after runtime price.")
  const expected = given.get("--expected-revision")
  let change: ModelPricingChange | undefined
  const maximum = MODEL_PRICE_RANGE[1]
  try {
    validModelId(model)
    if (given.size) {
      if (!expected || !SETTINGS_REVISION.test(expected))
        return refuse("Read the price first and give its --expected-revision.")
      if (given.has("--remove")) {
        if (given.size !== 2) return refuse("Use --remove without --input or --output.")
        change = validModelPrice({ provider, model, remove: true })
      } else {
        const input = priceInput(given.get("--input") ?? "", maximum)
        const output = priceInput(given.get("--output") ?? "", maximum)
        if (input === null || output === null)
          return refuse("Give both --input and --output as rates from 0 to " + maximum + " per million tokens.")
        change = validModelPrice({ provider, model, input_per_mtok: input, output_per_mtok: output })
      }
    }
  } catch {
    return refuse("Use visible provider and model IDs and check both rates.")
  }
  const reply = await userLevel(
    ctx,
    "/api/runtime/settings",
    "runtime_settings",
    change ? { model_pricing: change, expected_revision: expected } : {},
    change ? "write" : "read",
  )
  if (!reply.payload.ok) return written(ctx, reply, expected, () => "")
  const d = reply.payload.data
  const revision = isRow(d) ? d.settings_revision : undefined
  const providers = isRow(d) && isRow(d.settings) && Array.isArray(d.settings.providers) ? d.settings.providers : []
  const found = providers.filter((p) => isRow(p) && p.id === provider)
  const rates = found.length === 1 ? priceView(found[0].pricing, model, maximum) : null
  if (
    !isRow(d) ||
    d.settings_unavailable !== undefined ||
    d.withheld !== undefined ||
    !rates ||
    typeof revision !== "string" ||
    !/^sr1_[0-9a-f]{64}$/.test(revision) ||
    (change && !confirmedPrice(change, expected!, revision, rates))
  ) {
    const message = change
      ? "Price change unconfirmed. Read the current price before retrying."
      : "Check the provider ID and confirm the settings can be read."
    return {
      code: 3,
      output: ctx.json
        ? visibleJson({ ok: false, code: change ? "outcome_uncertain" : "temporarily_unavailable", message })
        : message,
    }
  }
  const message = priceLabel(rates)
  return {
    code: 0,
    output: ctx.json
      ? visibleJson({ ok: true, message, data: { provider, model, ...rates, settings_revision: revision } })
      : [
          ...quoteStatus([
            ["Provider", provider],
            ["Model", model],
          ]),
          "Rates per million tokens · " + message,
          "Settings revision · " + revision,
        ].join("\n"),
  }
}

/** User-wide fallback only. A read never prints the rest of the provider settings.
 * A write must match the revision the operator reviewed and its returned value. */
async function contextWindow(ctx: Context, argv: string[]): Promise<CliResult> {
  const options = readOptions(argv, "runtime context", ["--expected-revision"])
  if ("error" in options) return refusal(ctx, options.error, false)
  const { words, given } = options
  const expected = given.get("--expected-revision")
  const [min, max] = SETTING_RANGES.context_window
  const raw = words[1]
  const write = raw !== undefined
  if (
    words[0] !== "context" ||
    words.length > 2 ||
    write !== (expected !== undefined) ||
    (expected !== undefined && !SETTINGS_REVISION.test(expected))
  )
    return refusal(
      ctx,
      "Read with opencomms runtime context. To change it, give a token count and --expected-revision from that read.",
      false,
    )
  const count = Number(raw)
  const valid = (value: unknown): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max
  if (write && (!/^[0-9]+$/.test(raw) || !valid(count)))
    return refusal(ctx, "Use a whole number of tokens from " + min + " to " + max + ".", false)
  const reply = await userLevel(
    ctx,
    "/api/runtime/settings",
    "runtime_settings",
    write ? { defaults: { context_window: count }, expected_revision: expected } : {},
    write ? "write" : "read",
  )
  if (!reply.payload.ok) return written(ctx, reply, expected, () => "")
  const data = reply.payload.data
  const stored =
    isRow(data) && isRow(data.settings) && isRow(data.settings.defaults)
      ? data.settings.defaults.context_window
      : undefined
  const revision = isRow(data) ? data.settings_revision : undefined
  if (
    !valid(stored) ||
    typeof revision !== "string" ||
    !SETTINGS_REVISION.test(revision) ||
    (revision === "absent" &&
      (stored !== defaultSettings().defaults.context_window || (write && expected !== "absent"))) ||
    (write && stored !== count) ||
    !isRow(data) ||
    data.settings_unavailable !== undefined ||
    data.withheld !== undefined
  ) {
    const message = write
      ? "Context save unconfirmed. Read the current size before trying again."
      : "The fallback context size could not be verified."
    return {
      code: 3,
      output: ctx.json
        ? visibleJson({ ok: false, code: write ? "outcome_uncertain" : "temporarily_unavailable", message })
        : message,
    }
  }
  const message = "Fallback context window · " + stored + " tokens"
  return {
    code: 0,
    output: ctx.json
      ? visibleJson({ ok: true, message, data: { context_window: stored, settings_revision: revision } })
      : message + "\nSettings revision · " + revision,
  }
}

export async function runRuntimeCommand(
  argv: string[],
  project: string | undefined,
  test?: TestClient | null,
  stdin?: () => Promise<string>,
): Promise<CliResult> {
  const ctx: Context = { project, json: argv.includes("--json"), test: test ?? null, ...(stdin ? { stdin } : {}) }
  const [sub, action, target] = positionals(argv)
  try {
    // One targeting policy for every command, before anything is read, written or sent (no settings, stdin or credential access).
    const refused = selectTarget(
      ctx,
      argv,
      sub ?? "",
      sub === "start" || sub === "stop" || sub === "status" ? "lifecycle" : sub === "chat" ? "chat" : "other",
    )
    if (refused) return refused
    const prefix = runtimePrefix(ctx, argv, sub)
    if (prefix) return prefix
    switch (sub) {
      case "start":
      case "stop":
      case "status": {
        if (sub === "start") return await start(ctx)
        if (sub === "stop") return await stop(ctx)
        const r = await call(ctx, "GET", "/api/runtime")
        if (!r.payload.ok)
          return {
            code: exitCodeForStatus(r.status),
            output: ctx.json ? visibleJson(r.payload) : plain(r.payload.message) || "The operation failed.",
          }
        // ok means the console answered. What the project's runtime is, and whether it is ready, is a separate fact.
        const facts = factsOf(r.payload.data)
        const code = exitFor(facts)
        if (ctx.json)
          return {
            code,
            output: visibleJson({
              ...r.payload,
              data: { ...(r.payload.data as object), console_stop: undefined, runtime_loss: undefined, ...facts },
            }),
          }
        return { code, output: factsText(facts) + "\n" + statusText(r.payload.data) }
      }
      case "chat":
        return await chat(ctx, argv)
      case "transcript": {
        if (!action) return { code: 2, output: "opencomms runtime transcript <agent-id>" }
        const r = await call(ctx, "GET", `/api/runtime/transcript?agent_id=${encodeURIComponent(action)}&limit=400`)
        return runtimeList(ctx, r, "items")
      }
      case "agents": {
        const refuse = (text: string) => refusal(ctx, text, false)
        // Derive the verb from the validated words. A misspelled option may otherwise
        // consume the verb and turn a later word into an unrelated lifecycle action.
        const mentionsDeploy = argv.some((word, i) => word === "deploy" && argv[i - 1] !== "--project")
        const read = readOptions(argv, mentionsDeploy ? "runtime agents deploy" : "runtime agents", DEPLOY_VALUES, [
          "--isolated",
        ])
        if ("error" in read) return refuse(read.error)
        const { words, given } = read
        const [command, verb, id] = words
        const deploy = verb === "deploy"
        if (command !== "agents") return refuse("Write agents before the worker action.")
        if (!deploy && mentionsDeploy) return refuse("Write deploy directly after agents.")
        if (!deploy && given.size) return refuse("Worker options require agents deploy.")
        if (words.length === 1) {
          const r = await call(ctx, "GET", "/api/runtime")
          return runtimeList(ctx, r, "agents")
        }
        const body: Record<string, unknown> = { action: verb }
        if (deploy) {
          const reviewed = reviewedRevision(ctx, argv)
          if (isRefusal(reviewed)) return reviewed
          if (words.length > 2) return refuse("Unexpected words after deploy. Put a value with spaces in quotes.")
          const template = given.get("--template"),
            model = given.get("--model"),
            provider = given.get("--provider"),
            profile = given.get("--profile"),
            objective = given.get("--objective")
          if (!template) return refuse("Name the template with --template <id>.")
          if (reviewed.value) body.expected_revision = reviewed.value
          Object.assign(body, {
            template,
            name: given.get("--name") ?? template,
            ...(model ? { model } : {}),
            ...(provider ? { provider } : {}),
            ...(profile ? { permission_profile: profile } : {}),
            ...(objective ? { objective } : {}),
            ...(given.has("--isolated") ? { isolated: true } : {}),
          })
        } else {
          if (
            !["pause", "resume", "stop", "restart"].includes(verb ?? "") ||
            words.length !== 3 ||
            !id?.trim() ||
            id.startsWith("-")
          )
            return refuse(
              "Use agents to list workers, agents deploy to create one, or agents pause|resume|stop|restart <id>.",
            )
          body.agent_id = id
        }
        const r = await call(ctx, "POST", "/api/runtime/agents", body)
        if (deploy && r.dispatched && deploymentOutcome(body, r.payload) === "uncertain") {
          const message = "Deployment unconfirmed. Check opencomms runtime agents before deploying again."
          const request = r.payload.request_id
          return {
            code: 1,
            output: ctx.json
              ? visibleJson({ ok: false, code: "outcome_uncertain", message, request_id: request })
              : message + (request ? " Request " + plain(request) : ""),
          }
        }
        return render(ctx, r.status, r.payload, (d) =>
          d?.agent
            ? `${plain(r.payload.message)} ${word(d.agent.id, "(ID unavailable)")}`
            : plain(r.payload.message) || "Done.",
        )
      }
      case "permissions": {
        const refuse = (text: string) => refusal(ctx, text, false)
        // Every word and option is accounted for before anything is sent: one that was ignored could allow more than was typed.
        const read = readOptions(
          argv,
          "runtime permissions",
          ["--scope", "--review-id", "--expected-policy"],
          ["--session", "--persistent", "--all-agents"],
        )
        if ("error" in read) return refuse(read.error)
        const { words, given } = read
        const [, verb, id] = words
        if (given.has("--all-agents"))
          return refuse("A saved approval covers one agent, so --all-agents is not available.")
        if (words.length === 1) {
          if (given.size) return refuse("Approval options need permissions approve <request-id>.")
          const state = await readPermissions(ctx)
          const { status, payload } = state.r
          if (payload.ok && !state.known && !state.idle)
            return permissionFailure(ctx, 1, "state_unavailable", UNKNOWN_PERMISSIONS)
          if (ctx.json) return { code: payload.ok ? 0 : exitCodeForStatus(status), output: visibleJson(payload) }
          return payload.ok ? { code: 0, output: permissionList(state) } : render(ctx, status, payload, () => "")
        }
        const expected = given.get("--expected-policy")
        if (expected !== undefined) {
          if (verb !== "save" && verb !== "revoke") return refuse("--expected-policy only applies to save or revoke.")
          if (!/^[0-9a-f]{64}$/.test(expected)) return refuse("Use the exact policy revision from runtime permissions.")
          given.delete("--expected-policy")
        }
        if (verb === "save") {
          if (words.length !== 2 || given.size || !expected)
            return refuse("Review runtime permissions, then use permissions save --expected-policy <revision>.")
          return await decidePermission(ctx, { action: "save_policy", expected_policy: expected })
        }
        if (verb !== "review" && verb !== "approve" && verb !== "deny" && verb !== "revoke")
          return refuse(
            "Use permissions to list requests, permissions review <id> to read one, permissions approve|deny|revoke <id>, or permissions save --expected-policy <revision>.",
          )
        if (!id?.trim() || id.startsWith("-")) return refuse(`Name the ID to ${verb}. Run permissions to list them.`)
        if (words.length > 3) return refuse(`Unexpected words after ${verb} <id>. Put a scope in quotes.`)
        if (verb !== "approve" && given.size) return refuse(`${verb} takes no approval options.`)
        if (verb === "review") return await reviewPermission(ctx, id)
        const review = given.get("--review-id")
        if (review !== undefined && !/^review_[a-f0-9]{20}$/.test(review))
          return refuse("--review-id needs the review ID that permissions review <id> shows.")
        const scope = given.get("--scope")
        const session = given.has("--session")
        const persistent = given.has("--persistent")
        if (session && (persistent || scope !== undefined))
          return refuse("--session cannot be combined with --scope or --persistent.")
        const body: Record<string, unknown> =
          verb === "revoke"
            ? { action: "revoke", id, ...(expected ? { expected_policy: expected } : {}) }
            : {
                action: "decide",
                request_id: id,
                decision:
                  verb === "deny"
                    ? "deny"
                    : persistent
                      ? "persistent"
                      : scope !== undefined
                        ? "scope"
                        : session
                          ? "session"
                          : "once",
                ...(scope !== undefined ? { scope } : {}),
                ...(review !== undefined ? { review_id: review } : {}),
              }
        return await decidePermission(ctx, body, id)
      }
      case "tasks": {
        if (action === "rework") return await rework(ctx, argv)
        if (action === "cancel" && target) {
          const r = await call(ctx, "POST", "/api/runtime/tasks", {
            action: "update",
            task_id: target,
            status: "cancelled",
          })
          return render(ctx, r.status, r.payload, () => "Cancelled.")
        }
        const r = await call(ctx, "GET", "/api/runtime")
        return runtimeList(ctx, r, "tasks")
      }
      case "providers": {
        if (!action) {
          const r = await userLevel(ctx, "/api/runtime/settings", "runtime_settings", {}, "read")
          return render(
            ctx,
            r.status,
            r.payload,
            (d) =>
              (d.settings.providers as any[])
                .map((p) =>
                  line([
                    plain(p.id),
                    plain(p.kind),
                    plain(p.base_url),
                    plain(p.default_model),
                    `credential ${plain(p.credential.source)}${p.credential.name ? ":" + plain(p.credential.name) : ""}`,
                  ]),
                )
                .join("\n") || "No providers.",
          )
        }
        if (action === "add") {
          const refuse = (text: string) => refusal(ctx, text, false)
          const reviewed = reviewedRevision(ctx, argv)
          if (isRefusal(reviewed)) return reviewed
          const read = readOptions(argv, "runtime providers add", ADD_VALUES)
          if ("error" in read) return refuse(read.error)
          const { given, words } = read
          if (words.length > 2) return refuse(`Unexpected word ${cleanDisplayLine(words[2])}.`)
          const wanted = given.get("--preset")
          const preset = wanted === undefined ? undefined : providerPreset(wanted)
          if (wanted !== undefined && !preset)
            return refuse(`Unknown preset ${cleanDisplayLine(wanted)}. Choose ${presetNames.join(", ")}.`)
          const keyEnv = given.get("--key-env"),
            keyStore = given.get("--key-store"),
            model = given.get("--model")
          if (keyEnv && keyStore) return refuse("Give --key-env or --key-store, not both.")
          const provider = {
            id: given.get("--id") ?? preset?.values.id,
            kind: given.get("--kind") ?? preset?.values.kind ?? "openai-compatible",
            base_url: given.get("--url") ?? preset?.values.base_url,
            credential: keyEnv
              ? { source: "env", name: keyEnv }
              : keyStore
                ? { source: "store", name: keyStore }
                : { source: "none" },
            ...(model ? { default_model: model } : {}),
          }
          let revision = reviewed.value
          if (preset) {
            // A preset starts a new provider. Replacing one would drop its key and default model, so the ID must be free, and
            // the write is bound to the settings in which it was.
            const r = await userLevel(ctx, "/api/runtime/settings", "runtime_settings", {}, "read")
            if (!r.payload.ok) return render(ctx, r.status, r.payload, () => "")
            const stored = r.payload.data as { settings?: { providers: { id: string }[] }; settings_revision?: string }
            if (
              !Array.isArray(stored?.settings?.providers) ||
              typeof stored.settings_revision !== "string" ||
              !SETTINGS_REVISION.test(stored.settings_revision)
            )
              return refuse("The runtime settings cannot be read safely.")
            if (revision !== undefined && revision !== stored.settings_revision)
              return written(
                ctx,
                { status: 400, payload: settingsConflict(stored.settings_revision) },
                revision,
                () => "",
              )
            if (stored.settings.providers.some((p) => p.id === provider.id))
              return refuse(
                `Provider ${provider.id} already exists. To add another, choose a new name with --id. To replace it, use --id and ` +
                  "--url without --preset. Check its credential, model, headers, pricing, timeout and retry limit first.",
              )
            revision ??= stored.settings_revision
          }
          const r = await userLevel(ctx, "/api/runtime/settings", "runtime_settings", {
            provider,
            ...(revision ? { expected_revision: revision } : {}),
          })
          return written(ctx, r, reviewed.value, (saved) =>
            [
              `Provider ${provider.id} saved.`,
              ...(Array.isArray(saved?.notes) ? saved.notes.map(plain).filter(Boolean) : []),
              ...(preset
                ? [
                    `Address: ${plain(provider.base_url)}`,
                    ...preset.advice,
                    `Guide: ${preset.source}`,
                    `Next: opencomms runtime providers test ${provider.id}`,
                  ]
                : []),
            ].join("\n"),
          )
        }
        if (action === "remove" && target) {
          const reviewed = reviewedRevision(ctx, argv)
          if (isRefusal(reviewed)) return reviewed
          const r = await userLevel(ctx, "/api/runtime/settings", "runtime_settings", {
            remove_provider: target,
            ...(reviewed.value ? { expected_revision: reviewed.value } : {}),
          })
          return written(ctx, r, reviewed.value, () => `Provider ${target} removed.`)
        }
        if ((action === "test" || action === "models") && target) {
          // Provider settings are per user, so a check works with no console. An answer from a running one always stands.
          const reviewed = reviewedRevision(ctx, argv)
          if (isRefusal(reviewed)) return reviewed
          const r = await userLevel(ctx, "/api/runtime/providers", "runtime_provider", {
            action,
            provider_id: target,
            ...(reviewed.value ? { expected_revision: reviewed.value } : {}),
          })
          if (!r.payload.ok && !ctx.json)
            return {
              code: exitCodeForStatus(r.status),
              output: plain(r.payload.message) || "The provider check failed.",
            }
          if (action === "test") {
            if (!r.payload.ok) return render(ctx, r.status, r.payload, () => "")
            const data = r.payload.data as
              { ok?: boolean; latency_ms?: number; models?: string[]; error?: string; advice?: string } | undefined
            const healthy = isHealthyProviderTest(data)
            const output = ctx.json
              ? visibleJson(r.payload)
              : healthy
                ? `OK in ${data?.latency_ms} ms. Models: ${(data?.models ?? []).slice(0, 20).map(plain).join(", ")}` +
                  (typeof data?.advice === "string" ? "\n" + plain(data.advice) : "")
                : data?.ok === false
                  ? `Failed: ${plain(data?.error ?? "The provider check failed.")}`
                  : "Failed: Invalid provider test result."
            return { code: healthy ? 0 : 1, output }
          }
          return render(ctx, r.status, r.payload, (d) =>
            (d.models as any[])
              .map((m) => line([plain(m.id), m.context_length && `${plain(m.context_length)} tokens`]))
              .join("\n"),
          )
        }
        return { code: 2, output: RUNTIME_USAGE }
      }
      case "credential": {
        if (action === "list") {
          const r = await userLevel(ctx, "/api/runtime/credentials", "runtime_credential", { action: "list" }, "read")
          return render(ctx, r.status, r.payload, (d) =>
            [`Storage: ${plain(d.backend)}`, ...(d.credentials as any[]).map((c) => `  ${plain(c.name)}`)].join("\n"),
          )
        }
        if ((action === "set" || action === "delete") && target) {
          const body: Record<string, unknown> = { action, name: target }
          if (action === "set") body.secret = await readSecret(ctx, argv)
          const r = await userLevel(ctx, "/api/runtime/credentials", "runtime_credential", body)
          return render(ctx, r.status, r.payload, () => plain(r.payload.message) || "Done.")
        }
        return { code: 2, output: RUNTIME_USAGE }
      }
      case "price":
        return await modelPrice(ctx, argv)
      case "context":
        return await contextWindow(ctx, argv)
      case "master": {
        const master: Record<string, unknown> = {}
        if (flag(argv, "--provider")) master.provider = flag(argv, "--provider")
        if (flag(argv, "--model")) master.model = flag(argv, "--model")
        if (flag(argv, "--effort")) master.reasoning_effort = flag(argv, "--effort")
        if (!Object.keys(master).length)
          return { code: 2, output: "opencomms runtime master --provider <id> --model <m> [--effort low|medium|high]" }
        const reviewed = reviewedRevision(ctx, argv)
        if (isRefusal(reviewed)) return reviewed
        const r = await userLevel(ctx, "/api/runtime/settings", "runtime_settings", {
          master,
          ...(reviewed.value ? { expected_revision: reviewed.value } : {}),
        })
        return written(
          ctx,
          r,
          reviewed.value,
          (d) => `Master AI: ${plain(d.settings.master.provider)}/${plain(d.settings.master.model)}`,
        )
      }
      case "settings": {
        const r = await userLevel(ctx, "/api/runtime/settings", "runtime_settings", {}, "read")
        // The revision is printed with the settings (additively: every settings key stays where it was), so a change can be
        // based on exactly what was read.
        const data = r.payload.ok
          ? ((r.payload.data ?? {}) as { settings?: unknown; settings_revision?: unknown })
          : null
        return {
          code: r.payload.ok ? 0 : 1,
          output: visibleJson(
            data
              ? {
                  ...(typeof data.settings_revision === "string" ? { settings_revision: data.settings_revision } : {}),
                  ...((data.settings ?? {}) as object),
                }
              : r.payload,
            !ctx.json,
          ),
        }
      }
      default:
        if (ctx.json && sub) return refusal(ctx, "Unknown runtime command. See opencomms runtime --help.", false)
        return { code: sub ? 2 : 0, output: ctx.json ? visibleJson({ ok: true, usage: RUNTIME_USAGE }) : RUNTIME_USAGE }
    }
  } catch (error) {
    const message =
      error instanceof Error ? plain(error.message) || "The runtime command failed." : "The runtime command failed."
    return { code: 1, output: ctx.json ? visibleJson({ ok: false, message }) : message }
  }
}
