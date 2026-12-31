type DeploymentLayer = { provider?: unknown; model?: unknown; limits?: unknown }

export function deploymentEffect(idle: boolean) {
  return (
    (idle ? "Deploy starts this project’s runtime and notifies the master. " : "Deploy notifies the master. ") +
    "The master may make paid model calls. The worker waits for a task or message."
  )
}

/** A zero budget is already spent. Zero rates, in contrast, are a complete price. */
export function workerBudgetNotice(maxCost: unknown, priced: boolean) {
  if (maxCost === 0) return "A zero cost limit blocks the first model call, including for a free model."
  if (typeof maxCost !== "number" || priced) return ""
  return "A cost limit needs both prices. The worker is blocked until you configure input and output prices for this model."
}

type WorkerText = {
  name?: unknown
  role?: unknown
  instructions?: unknown
  objective?: unknown
  model?: unknown
  provider?: unknown
}

/** Shared by the deployment service and the two offline review screens. Check the
 * original values before rendering could remove a direction override or a tag.
 * Diagnostics name only the field, never the supplied text. */
export function deploymentTextIssue(
  template: WorkerText,
  request: WorkerText,
  model: unknown,
  destination: {
    address: unknown
    source: unknown
    validate: (value: string, credential: boolean) => URL | string
  } | null,
  show: (text: string) => string,
  hidden?: (text: string) => boolean,
): string {
  const address = destination?.address
  if (typeof model === "string" && (!model.trim() || model !== model.trim()))
    return "Use a nonempty model ID without surrounding spaces."
  if (
    destination &&
    (typeof address !== "string" || typeof destination.validate(address, destination.source !== "none") === "string")
  )
    return "Check the provider address in Runtime settings before deploying."
  const entries: [string, unknown, boolean?][] = [
    ["template name", template.name],
    ["template role", template.role],
    ["template instructions", template.instructions, true],
    ["template model", template.model],
    ["template provider", template.provider],
    ["worker name", request.name],
    ["worker role", request.role],
    ["additional instructions", request.instructions, true],
    ["objective", request.objective, true],
    ["model", model],
    ["provider address", address],
  ]
  for (const [label, value, multiline] of entries) {
    if (typeof value !== "string") continue
    if (
      show(value) !== value ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(value) ||
      (!multiline && /[\r\n\t\u2028\u2029]/.test(value))
    )
      return "Invisible formatting in " + label + ". Remove it before deploying."
    if (hidden?.(value))
      return label === "model" || label === "provider address"
        ? "Hidden " + label + ". Check the selected provider in Runtime settings."
        : "Hidden text in " + label + ". Rephrase ordinary text or remove credentials."
  }
  return ""
}

/** The runtime and both review screens resolve the same settings snapshot.
 * A master can be blocked with an older provider still showing in its history.
 * Only current settings supply defaults for a new worker. Embedded in the offline page. */
export function deploymentDefaults(
  request: DeploymentLayer,
  template: DeploymentLayer,
  master: DeploymentLayer,
  providers: ReadonlyArray<{ id?: unknown; default_model?: unknown }>,
  workerLimits: unknown,
) {
  const provider = request.provider ?? template.provider ?? master.provider ?? null
  const fallback = providers.find((entry) => entry.id === provider)
  const inherited = provider === master.provider ? master.model : undefined
  const model = request.model ?? template.model ?? inherited ?? fallback?.default_model ?? null
  const record = (value: unknown): Record<string, unknown> =>
    value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  const fromTemplate = record(template.limits)
  const explicit = record(request.limits)
  const base = { ...record(workerLimits), ...fromTemplate }
  const limits = { ...base, ...explicit }
  const sources = Object.fromEntries(
    Object.keys(limits).map((key) => [
      key,
      Object.hasOwn(explicit, key) ? "request" : Object.hasOwn(fromTemplate, key) ? "template" : "defaults",
    ]),
  )
  return {
    provider,
    model,
    base,
    limits,
    sources,
    providerSource: request.provider != null ? "request" : template.provider != null ? "template" : "master",
    modelSource:
      request.model != null
        ? "request"
        : template.model != null
          ? "template"
          : inherited != null
            ? "master"
            : "provider",
  }
}

/** Interpret a runtime_agent deploy answer for both consoles. Embedded in the offline page.
 * The transport may return a generic error even after publication. A confirmed refusal
 * has to come from the runtime, or from a transport that never dispatched the request. */
export function deploymentOutcome(
  request: Record<string, unknown>,
  reply: unknown,
): "deployed" | "refused" | "changed" | "uncertain" {
  const record = (value: unknown): Record<string, unknown> =>
    value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  const answer = record(reply)
  const data = record(answer.data)
  const worker = record(data.agent)
  if (answer.code === "outcome_uncertain" || data.settings_reason === "uncertain") return "uncertain"
  if (answer.ok === true) {
    return answer.outcome == null &&
      data.deployment === undefined &&
      typeof worker.id === "string" &&
      /^agt_[a-f0-9]{20}$/.test(worker.id) &&
      worker.is_master === false &&
      typeof request.name === "string" &&
      worker.name === request.name.trim() &&
      typeof request.template === "string" &&
      worker.template_id === request.template
      ? "deployed"
      : "uncertain"
  }
  if (answer.ok !== false || data.agent !== undefined) return "uncertain"
  if (answer.outcome === "not_executed") return "refused"
  if (answer.outcome != null) return "uncertain"
  if (
    answer.code === "execution_failed" &&
    data.settings_reason === "conflict" &&
    typeof data.settings_revision === "string" &&
    data.settings_revision.length > 0
  )
    return "changed"
  return data.deployment === "refused" ? "refused" : "uncertain"
}
