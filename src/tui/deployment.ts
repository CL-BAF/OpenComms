/** A deployment may inherit values from both the chosen template and the
 * current settings. Compare just the sources of defaults we showed the operator.
 * Never copy a stored template, header, or provider credential into a request. */
import { cleanDisplayText, showFormatting } from "../core/display.js"
import { containsRedaction } from "../runtime/redaction.js"
import { deploymentDefaults, deploymentTextIssue, workerBudgetNotice } from "../runtime/deployment-view.js"
import { completePrice } from "../runtime/settings.js"
import { providerAddress } from "../runtime/providers/http.js"
import {
  parseWorkerMode,
  parseWorkerSelection,
  resolveWorkerTools,
  toolGrant,
  TOOL_NAMES,
} from "../runtime/tool-policy.js"
import type { Action } from "./actions.js"
import type { Fields } from "./backend.js"
import { entries, object, text } from "./data.js"

export function deploymentContext(state: Fields) {
  const settings = object(state.settings)
  const master = object(settings.master)
  return {
    revision: typeof state.settings_revision === "string" ? state.settings_revision : "",
    templates: entries(state.templates),
    providers: entries(settings.providers).map(
      ({ id, kind, base_url, default_model, credential, pricing, headers, timeout_ms, max_retries }) => ({
        id,
        kind,
        base_url,
        default_model,
        pricing,
        source: object(credential).source,
        // Compare the reference only. The draft contains neither keys nor header values.
        reference: object(credential).name,
        headers: Object.keys(object(headers)).sort(),
        timeout_ms,
        max_retries,
      }),
    ),
    defaults: object(object(settings.defaults).worker_limits),
    master: {
      provider: master.provider,
      model: master.model,
    },
    capacity: object(settings.runtime).max_agents,
  }
}
type Context = ReturnType<typeof deploymentContext>
export type Deployment = { current: Context; changes?: string[] }

const describe = (limits: Fields) =>
  Object.entries(limits)
    .map(([name, value]) => name + " " + text(value, value === null ? "no limit" : "unset"))
    .join(", ") || "none"

export function deploymentReview(deployment: Deployment, args: Fields) {
  const { current, changes } = deployment
  if (!current.revision) throw new Error("No settings revision. Refresh and reopen the deployment.")
  const template = current.templates.find((t) => t.id === args.template)
  if (!template) throw new Error("Select a current template.")
  const { master } = current
  if (!Array.isArray(template.tools) || !template.tools.every((name) => typeof name === "string"))
    throw new Error("Cannot verify the template tools. Check the template in Runtime settings.")
  const tools = resolveWorkerTools(
    template.tools,
    parseWorkerSelection(args.tools),
    true,
    text(template.id),
    parseWorkerMode(args.tools_mode),
  )
  const grant = toolGrant(TOOL_NAMES, { ...tools, communication: text(args.communication ?? template.communication) })
  const plan = deploymentDefaults(args, template, master, current.providers, current.defaults)
  const provider = current.providers.find((p) => p.id === plan.provider)
  const issue = deploymentTextIssue(
    template,
    args,
    plan.model,
    provider ? { address: provider.base_url, source: provider.source, validate: providerAddress } : null,
    showFormatting,
    (value) => containsRedaction(cleanDisplayText(value, true)),
  )
  if (issue) throw new Error(issue)
  if (containsRedaction(template)) throw new Error("Cannot show the complete template. Select another template.")
  if (containsRedaction(plan.provider)) throw new Error("Cannot show the provider. Check runtime settings.")
  const instructions = cleanDisplayText(template.instructions, true)
  const notice = workerBudgetNotice(
    plan.limits.max_cost,
    typeof plan.model === "string" && !!completePrice(provider, plan.model),
  )
  const choice = (key: string) => {
    const chosen = args[key] ?? template[key]
    return (
      text(chosen) +
      (template[key] !== undefined && chosen !== template[key] ? " (template " + text(template[key]) + ")" : "")
    )
  }
  const review = [
    ...(changes ? ["Settings changed. No agent was deployed.", ...changes] : []),
    "Current settings for this worker",
    provider
      ? "Provider · " +
        text(provider.id) +
        " · " +
        text(provider.kind) +
        " · " +
        text(provider.base_url, "default endpoint") +
        " · " +
        text(provider.source, "unknown") +
        " credentials"
      : "Provider · " + text(plan.provider, "unset") + " · unavailable",
    "Model · " +
      text(plan.model, "unset") +
      " · reasoning " +
      text(args.reasoning_effort ?? template.reasoning_effort, "unset"),
    "Agent limit · " + text(current.capacity),
    "Worker limits · " + describe(plan.limits),
    ...(notice ? [notice] : []),
    "",
    "Template · " + text(template.name, text(template.id)) + " · role " + choice("role"),
    "Permissions · " +
      choice("permission_profile") +
      " · " +
      choice("communication") +
      " · " +
      choice("execution_mode"),
    "Workspace tools · " + (grant.workspace.join(", ") || "none"),
    "Reporting, memory and messages · " + (grant.baseline.join(", ") || "none"),
    ...(!grant.baseline.includes("report_task") ? ["This worker cannot submit a task report."] : []),
    "Template instructions · Your instructions are additional.",
  ]
  return { review, reviewQuote: instructions.split("\n") }
}

/** A second refusal compares against the version just reviewed. Keep only the
 * latest context and typed values, never a chain of superseded settings. */
export function recoverDeployment(
  previous: Action,
  draft: string[],
  current: Action,
  canKeep: (value: string) => boolean,
  refusal?: string,
) {
  const before = previous.deployment?.current
  const now = current.deployment?.current
  if (!before || !now?.revision || !current.fields) return
  const unchanged = refusal !== undefined && before.revision === now.revision
  const entered = new Map(previous.fields?.map((f, i) => [f.name, draft[i] ?? ""]))
  const changes: string[] = []
  const changed = (label: string, a: unknown, b: unknown) => {
    if (JSON.stringify(a) !== JSON.stringify(b)) changes.push("Changed · " + label)
  }
  changed("Master provider or model", before.master, now.master)
  const previousProviders = new Map(before.providers.map((p) => [p.id, p]))
  for (const p of now.providers) {
    const earlier = previousProviders.get(p.id)
    const label = "Provider " + text(p.id) + " · "
    if (!earlier) {
      changes.push(label + "added")
      continue
    }
    previousProviders.delete(p.id)
    changed(label + "address", earlier.base_url, p.base_url)
    changed(label + "kind", earlier.kind, p.kind)
    changed(label + "credential reference", [earlier.source, earlier.reference], [p.source, p.reference])
    changed(label + "default model", earlier.default_model, p.default_model)
    changed(label + "pricing", earlier.pricing, p.pricing)
    changed(label + "headers", earlier.headers, p.headers)
    changed(label + "timeout", earlier.timeout_ms, p.timeout_ms)
    changed(label + "retry limit", earlier.max_retries, p.max_retries)
    if (p.headers.length) changes.push(label + "header values are hidden. Check them separately.")
  }
  for (const removed of previousProviders.keys()) changes.push("Provider " + text(removed) + " · removed")
  changed("Worker limits", before.defaults, now.defaults)
  changed("Agent limit", before.capacity, now.capacity)
  const id = entered.get("template")
  changed(
    "Selected template",
    before.templates.find((t) => t.id === id),
    now.templates.find((t) => t.id === id),
  )
  if (!changes.length) changes.push("Check the current defaults below.")
  let cleared = -1
  const values = current.fields.map((field, i) => {
    const value = entered.get(field.name) ?? ""
    if (!value || ((!field.options || field.options.includes(value)) && canKeep(value))) return value
    if (cleared < 0) cleared = i
    return ""
  })
  const notice =
    cleared < 0
      ? unchanged
        ? refusal
        : "Settings changed. Entries kept."
      : current.fields[cleared]?.name === "template"
        ? "Template changed. Choose again."
        : "Hidden entry cleared. Check form."
  return {
    action: unchanged
      ? { ...current, title: "Edit refused deployment" }
      : { ...current, title: "Review deployment", deployment: { current: now, changes } },
    values,
    field: Math.max(0, cleared),
    notice,
  }
}
