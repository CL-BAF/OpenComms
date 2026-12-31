/** Shared review of a native runtime request. Agent text is quoted evidence, never a choice.
 * This function is also embedded in the offline console. Keep its dependencies explicit. */
export function runtimePermissionReview(
  request: Record<string, unknown>,
  clean: (value: string) => string,
  show: (value: string, exact?: boolean | "json") => string,
  masked: (value: unknown) => boolean,
): { facts: [string, string][]; issue?: string } {
  const facts: [string, string][] = []
  let hidden = false
  const detail = (label: string, value: unknown, optional = false) => {
    if (optional && (value === undefined || value === "")) return
    const limit = label === "Arguments" && request.review_required === true ? 96 * 1024 : 16000
    if (
      typeof value !== "string" ||
      !value.trim() ||
      value.length > limit ||
      masked(value) ||
      clean(value) !== value ||
      show(value) !== value ||
      /\p{Cs}/u.test(value)
    ) {
      hidden = true
      return
    }
    // Even a valid emoji selector or joiner can distinguish two paths.
    // Expose it in reversible JSON, keeping original backslashes and bytes.
    const json = label === "Arguments" || label.endsWith(" (JSON)")
    const escaped = show(value, json ? "json" : true)
    if (escaped !== value) {
      if (
        escaped.length > limit ||
        masked(escaped) ||
        clean(escaped) !== escaped ||
        show(escaped, "json") !== escaped
      ) {
        hidden = true
        return
      }
      facts.push([json ? label : label + " (JSON)", escaped])
    } else facts.push([label, value])
  }
  detail("Agent ID", request.agent_id)
  detail("Tool", request.tool)
  detail("Scope", request.scope)
  detail("Operation", request.operation)
  detail("Effect", request.consequences)
  if (request.file_changed === true)
    return {
      facts: [],
      issue: "The file changed or is no longer available. Deny this request and ask for a new review.",
    }
  if (request.file_change !== undefined) {
    if (request.tool === "write_file" && request.file_change === "create") detail("File change", "Create a new file.")
    else if (request.tool === "write_file" && request.file_change === "replace")
      detail("File change", "Replace the entire existing file.")
    else if (request.tool === "edit_file" && request.file_change === "edit")
      detail("File change", "Replace matching text in an existing file.")
    else hidden = true
  }
  if (
    request.review_required === true &&
    typeof request.arguments === "string" &&
    /\\u00(?:2[0f]|3[ad])/.test(request.arguments)
  )
    detail("JSON notation", "In file text, \\u0020 is a space, \\u002f is /, \\u003a is : and \\u003d is =.")
  detail("Arguments", request.arguments)
  if (Array.isArray(request.resources)) for (const resource of request.resources) detail("Resource", resource)
  else hidden = true
  // A model can explain a call in several lines. Check the entire value
  // before quoting it so a secret cannot be split across displayed rows.
  // Scope, operation, resources and tool arguments retain the strict checks.
  const explanation = request.reason
  const label = request.reason_shortened === true ? "Agent reason (excerpt)" : "Agent reason"
  if (typeof explanation === "string" && /[\n\t]/.test(explanation)) {
    const flat = explanation.replace(/\r\n|[\n\t]/g, " ")
    if (
      !flat.trim() ||
      flat !== clean(flat) ||
      masked(explanation) ||
      show(explanation) !== explanation ||
      /\p{Cs}/u.test(explanation)
    )
      hidden = true
    else detail(label + " (JSON)", JSON.stringify(explanation))
  } else detail(label, explanation, true)
  if (
    hidden ||
    request.incomplete === true ||
    request.status !== "pending" ||
    typeof request.id !== "string" ||
    !/^perm_[a-f0-9]{20}$/.test(request.id) ||
    !Number.isSafeInteger(request.expires_at) ||
    !["read", "write", "execute", "mcp", "communicate", "orchestrate"].includes(String(request.category)) ||
    (typeof request.scope === "string" && request.scope.trim() !== request.scope)
  ) {
    // Never combine a partially redacted argument with adjacent text or a summary.
    return {
      facts: [],
      issue:
        "Some request details are hidden or incomplete. Deny it or ask the agent for a smaller, fully visible request.",
    }
  }
  return { facts }
}

/** Display a JSON string with soft breaks after source newlines. A literal
 * backslash followed by n stays intact. The pieces always join to the input.
 * Bound the number of extra display rows, never the file text itself. */
export function permissionLines(value: string, maxBreaks = 4096): string[] {
  const lines: string[] = []
  let start = 0
  for (const match of value.matchAll(/\\\\|\\n/g)) {
    if (match[0] !== "\\n") continue
    const end = match.index + 2
    lines.push(value.slice(start, end))
    start = end
    if (lines.length === maxBreaks) break
  }
  lines.push(value.slice(start))
  return lines
}

/** A single canonical input for the runtime and all operator clients. */
export function permissionReviewInput(
  request: { id?: unknown; agent_id?: unknown; tool?: unknown; scope?: unknown; file_change?: unknown },
  nonce: string,
  text: string,
) {
  return JSON.stringify([
    request.id,
    nonce,
    request.agent_id,
    request.tool,
    request.scope,
    request.file_change ?? null,
    text,
  ])
}

/** Bind a one-request response to the unchanged local summary. Clients keep
 * the original for the final freshness check. This is also embedded in the GUI. */
export async function completePermissionReview(
  response: unknown,
  project: string,
  pending: Record<string, unknown>,
): Promise<{ request: Record<string, unknown>; review_id: string } | null> {
  const result = response as { ok?: unknown; outcome?: unknown; data?: Record<string, unknown> } | null
  const data = result?.data
  if (
    result?.ok !== true ||
    result.outcome != null ||
    !data ||
    !project ||
    project !== data.project ||
    pending.incomplete !== true ||
    pending.review_required !== true ||
    pending.status !== "pending" ||
    pending.category !== "write" ||
    (pending.tool !== "write_file" && pending.tool !== "edit_file") ||
    typeof pending.id !== "string" ||
    !/^perm_[a-f0-9]{20}$/.test(pending.id) ||
    data.request_id !== pending.id ||
    typeof data.review_id !== "string" ||
    !/^review_[a-f0-9]{20}$/.test(data.review_id) ||
    typeof data.review_nonce !== "string" ||
    !/^[a-f0-9]{32}$/.test(data.review_nonce) ||
    typeof data.arguments !== "string" ||
    data.arguments.length > 96 * 1024 ||
    new TextEncoder().encode(data.arguments).length > 96 * 1024
  )
    return null
  const { review_id, review_nonce, arguments: text } = data
  const request: Record<string, unknown> = { ...pending, arguments: text }
  delete request.incomplete
  try {
    const args = JSON.parse(text)
    if (
      typeof args?.path !== "string" ||
      !args.path ||
      (pending.tool === "write_file"
        ? typeof args.content !== "string"
        : typeof args.old_text !== "string" || typeof args.new_text !== "string") ||
      JSON.stringify(args) !==
        text.replace(/\\\\|\\u00(?:2[0f]|3[ad])/g, (token) =>
          token === "\\\\" ? token : String.fromCharCode(Number.parseInt(token.slice(2), 16)),
        )
    )
      return null
    // An otherwise valid body for this same request must not carry the
    // original review ID. The runtime independently checks the ID on use.
    const input = new TextEncoder().encode(permissionReviewInput(request, review_nonce, text))
    const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", input))
    const tag = Array.from(digest.subarray(0, 10), (n) => n.toString(16).padStart(2, "0")).join("")
    if (review_id !== "review_" + tag) return null
  } catch {
    return null
  }
  return { request, review_id }
}

/** Describe precedence without predicting access for an unknown future agent context.
 * Both the rule form and the final review use these explanations. */
export function permissionPolicyAdvice(effect: unknown, tool: unknown) {
  const order =
    "Deny rules take priority. Otherwise a grant wins, then the first matching Ask or Allow rule, then the agent profile."
  const scope =
    effect === "deny"
      ? "Deny matches the text anywhere in the scope. A trailing * still matches anywhere. For example, rm also blocks npm run format." +
        (tool === "run_command" ? "" : " File denies ignore case. A single dot blocks all matching file calls.")
      : "Enter an exact scope or end a prefix with *. Command prefixes reject common shell operators."
  const result =
    effect === "ask"
      ? "Ask does not cancel grants or earlier Allow rules. Revoke overlapping access before relying on this prompt."
      : effect === "allow"
        ? "Matching calls can run without asking. A deny or earlier Ask can still block this rule."
        : "This rule blocks matching calls even if the agent already has a grant."
  return { order, scope, result }
}

/** Show the full extent of a session choice before the operator selects it. */
export function sessionGrantLabel(category: unknown): string {
  if (category === "execute") return "Exact command"
  if (category === "read" || category === "write") return "All paths"
  return "All scopes"
}

/** Describe the permission that will be saved, separately from the request. */
export function permissionEffect(decision: string, category: unknown, requested: string, pattern?: string): string {
  if (decision === "once") return "Only this call. Future calls still follow the current policy."
  if (decision === "deny") return "Refuse this call. Future calls still follow the current policy."
  if (decision === "session")
    return category === "execute"
      ? "Allow this exact command for this agent until the grant ends."
      : category === "read" || category === "write"
        ? "Allow this tool on all workspace paths for this agent until the grant ends. Deny rules still apply."
        : "Allow this tool on every scope for this agent until the grant ends."
  const scope = pattern ?? requested
  const match = scope === "*" ? "every scope" : scope.endsWith("*") ? "all scopes with this prefix" : "this exact scope"
  return (
    "Allow this tool for " +
    match +
    (decision === "persistent"
      ? " across restarts in this agent context. Revoke the rule to withdraw access."
      : " until the grant ends in this agent context.")
  )
}

/** A successful envelope alone does not confirm a specific permission change. */
export function permissionReceipt(
  result: unknown,
  body: Record<string, unknown>,
  request?: Record<string, unknown> | null,
): boolean {
  type Fields = Record<string, unknown>
  const row = (value: unknown): Fields =>
    value && typeof value === "object" && !Array.isArray(value) ? (value as Fields) : {}
  const message = row(result)
  if (message.ok !== true || message.outcome != null) return false
  const data = row(message.data)
  if (body.action === "save_policy")
    return (
      typeof body.expected_policy === "string" &&
      /^[0-9a-f]{64}$/.test(body.expected_policy) &&
      data.policy_saved === body.expected_policy &&
      typeof data.policy_revision === "string" &&
      /^[0-9a-f]{64}$/.test(data.policy_revision) &&
      data.policy_revision !== body.expected_policy
    )
  if (body.action === "revoke") return typeof body.id === "string" && data.revoked === body.id
  if (body.action === "rule") {
    const rule = row(data.rule)
    return (
      rule.origin === "operator" &&
      typeof rule.created_at === "number" &&
      Number.isSafeInteger(rule.created_at) &&
      rule.created_at >= 0 &&
      typeof rule.id === "string" &&
      /^rule_[a-f0-9]{20}$/.test(rule.id) &&
      ["agent", "scope", "effect", "tool", "note"].every((key) => rule[key] === body[key])
    )
  }
  const decision = row(data.permission)
  if (
    body.action !== "decide" ||
    !request ||
    request.id !== body.request_id ||
    typeof decision.id !== "string" ||
    decision.id !== body.request_id ||
    decision.kind !== body.decision ||
    decision.by !== "operator" ||
    typeof decision.at !== "number" ||
    !Number.isSafeInteger(decision.at) ||
    decision.at < 0 ||
    (request.created_at !== undefined &&
      (typeof request.created_at !== "number" ||
        !Number.isSafeInteger(request.created_at) ||
        decision.at < request.created_at)) ||
    (request.expires_at !== undefined &&
      (typeof request.expires_at !== "number" ||
        !Number.isSafeInteger(request.expires_at) ||
        decision.at >= request.expires_at))
  )
    return false
  if (body.decision === "once" || body.decision === "deny")
    return decision.scope === undefined && decision.expires_at === undefined
  const scope = body.decision === "session" && request.category !== "execute" ? "*" : (body.scope ?? request.scope)
  if (typeof scope !== "string" || decision.scope !== scope) return false
  if (body.decision === "persistent") return decision.expires_at === undefined
  if (body.decision !== "session" && body.decision !== "scope") return false
  return body.duration_ms === undefined
    ? decision.expires_at === null
    : typeof body.duration_ms === "number" && decision.expires_at === decision.at + body.duration_ms
}

/** Execution errors alone cannot prove refusal. A coordinator can lose the
 * reply after publishing the decision. These helpers also run in the GUI. */
export function permissionFailure(
  result: unknown,
  body: Record<string, unknown>,
): "refused" | "unconfirmed" | "active_only" | "session_revoked" {
  const reply = result as Record<string, unknown> | undefined
  if (reply?.ok !== false || reply.code === "outcome_uncertain") return "unconfirmed"
  const data = reply.data as Record<string, unknown> | undefined
  const change = data?.permission_change
  if (reply.outcome === "not_executed" && (change === undefined || change === "refused")) return "refused"
  if (reply.outcome != null) return "unconfirmed"
  if (reply.code === "execution_failed") {
    if (change === "refused" || (change === undefined && data?.reason === "not_active")) return "refused"
    if (
      change === "active_only" &&
      (body.action === "save_policy" ||
        (body.action === "revoke" &&
          typeof body.id === "string" &&
          body.id === data?.policy_id &&
          body.id.startsWith("rule_")) ||
        (body.action === "rule" &&
          (body.effect === "deny" || body.effect === "ask") &&
          typeof data?.policy_id === "string" &&
          /^rule_[a-f0-9]{20}$/.test(data.policy_id)))
    )
      return "active_only"
    if (
      change === "session_revoked" &&
      body.action === "revoke" &&
      typeof body.id === "string" &&
      body.id.startsWith("grant_") &&
      body.id === data?.policy_id
    )
      return "session_revoked"
  }
  if (
    (change === undefined || change === "refused") &&
    (reply.code === "permission_denied" ||
      reply.code === "not_configured" ||
      (reply.code === "temporarily_unavailable" && change === "refused"))
  )
    return "refused"
  return "unconfirmed"
}

/** A missing section is not an empty list. Two entries with the same ID
 * cannot establish which entry a decision would affect. Also runs in the GUI. */
export function permissionSnapshotKnown(policy: unknown): boolean {
  const value = policy as Record<string, unknown> | undefined
  const ids = new Set<string>()
  return (
    !!value &&
    value.unavailable !== true &&
    ["pending", "history", "grants", "rules"].every((name) => {
      const rows = value[name]
      return (
        Array.isArray(rows) &&
        rows.every((entry) => {
          if (typeof entry?.id !== "string" || !entry.id || ids.has(entry.id)) return false
          ids.add(entry.id)
          return true
        })
      )
    })
  )
}

/** A policy change in one terminal must be as reviewable as in another. */
export function permissionEntryVisible(
  item: Record<string, unknown>,
  grant: boolean,
  visible: (value: unknown, limit: number) => value is string,
): boolean {
  if (
    !visible(item.id, 64) ||
    !visible(item.tool, 120) ||
    !visible(item.scope, 2000) ||
    !visible(grant ? item.agent_id : item.agent, 64) ||
    !Number.isSafeInteger(item.created_at) ||
    (item.note !== undefined && !visible(item.note, 200))
  )
    return false
  if (grant)
    return (
      /^grant_[a-f0-9]{20}$/.test(item.id) &&
      (item.kind === "scope" || item.kind === "session") &&
      (item.expires_at === null || Number.isSafeInteger(item.expires_at)) &&
      visible(item.request_id, 64)
    )
  return (
    /^rule_[a-zA-Z0-9_-]{1,59}$/.test(item.id) &&
    (item.effect === "allow" || item.effect === "ask" || item.effect === "deny")
  )
}

/** Only for withdrawing access. A path rejected for invisible formatting can be
 * identified by its exact JSON spelling. Never relax the approval check or
 * expose a control, a redaction or an otherwise unreadable path this way. */
export function permissionRestrictionPath(
  project: unknown,
  visible: (value: unknown, limit: number) => boolean,
  format: (value: string, exact: true) => string,
  masked: (value: string) => boolean,
): string | undefined {
  if (
    typeof project !== "string" ||
    project.length > 4096 ||
    project.trim() !== project ||
    /[\p{Cc}\p{Cs}\u2028\u2029]/u.test(project) ||
    masked(project)
  )
    return
  const plain = project.replace(/[\p{Default_Ignorable_Code_Point}\p{Cf}\u2800]/gu, "")
  if (plain === project || !visible(plain, 4096)) return
  const quoted = format(project, true)
  if (quoted.startsWith('"') && visible(quoted, 4096)) return quoted
}

/** A save may only persist the restrictions already in force. Redacted or
 * contradictory differences cannot be reviewed safely. */
export function permissionRecovery(policy: unknown, visible: (value: unknown, max: number) => boolean) {
  type Row = Record<string, unknown>
  const data = policy as Row | undefined
  const empty = { active: [] as Row[], stored: [] as Row[] }
  const blocked = (message: string) => ({ ...empty, message, blocked: true, pending: false })
  if (!data || data.storage_unverified === true)
    return blocked(
      "Permission storage could not be verified. Tool calls are blocked. Check the saved file and reload the runtime.",
    )
  if (data.unsaved_policy === undefined) return { ...empty, message: "", blocked: false, pending: false }
  const unavailable = () =>
    blocked("Unsaved restrictions could not be verified. Check project storage and refresh before making changes.")
  const diff = data.unsaved_policy as Row | null
  const active = diff?.active_only
  const stored = diff?.stored_only
  const rules = data.rules
  if (
    !Array.isArray(rules) ||
    !Array.isArray(active) ||
    !Array.isArray(stored) ||
    active.length + stored.length === 0 ||
    typeof data.policy_revision !== "string" ||
    !/^[a-f0-9]{64}$/.test(data.policy_revision)
  )
    return unavailable()
  const loaded = new Map<string, Row>()
  for (const rule of rules) {
    if (typeof rule?.id !== "string" || loaded.has(rule.id)) return unavailable()
    loaded.set(rule.id, rule)
  }
  const seen = new Set<string>()
  for (const [items, adding] of [
    [active, true],
    [stored, false],
  ] as const) {
    for (const item of items) {
      if (
        typeof item?.id !== "string" ||
        !/^rule_[a-zA-Z0-9_-]{1,59}$/.test(item.id) ||
        seen.has(item.id) ||
        !visible(item.agent, 64) ||
        !visible(item.tool, 120) ||
        !visible(item.scope, 2000) ||
        (item.note !== undefined && !visible(item.note, 200)) ||
        (item.origin !== undefined && item.origin !== "operator" && item.origin !== "decision") ||
        (item.binding !== undefined && (typeof item.binding !== "string" || !/^[a-f0-9]{32}$/.test(item.binding)))
      )
        return unavailable()
      seen.add(item.id)
      const found = loaded.get(item.id)
      if (adding) {
        if (
          !found ||
          (item.effect !== "deny" && item.effect !== "ask") ||
          !["agent", "tool", "scope", "effect", "origin", "binding", "note", "created_at"].every(
            (k) => found[k] === item[k],
          )
        )
          return unavailable()
      } else if (found || item.effect !== "allow") return unavailable()
    }
  }
  return {
    active: active as Row[],
    stored: stored as Row[],
    blocked: false,
    pending: true,
    message:
      "Restrictions are active only in this session. Access may return after restart. The next successful permission write also saves these changes.",
  }
}

/** Only report independently observed state. Never attribute an entry to
 * this submitter or turn a lost receipt into a successful write. */
export function permissionObservation(
  snapshot: unknown,
  project: unknown,
  body: Record<string, unknown>,
  previous: Record<string, unknown> | null | undefined,
  receipt: typeof permissionReceipt,
): string {
  type Row = Record<string, unknown>
  const unavailable = "Refresh the original project and check its permission history and policy."
  const view = snapshot as Row | undefined
  const policy = view?.permissions as Row | undefined
  if (
    typeof project !== "string" ||
    !project ||
    view?.project !== project ||
    view.available !== true ||
    !policy ||
    policy.unavailable === true ||
    policy.storage_unverified === true
  )
    return unavailable
  const valid = (items: unknown): items is Row[] =>
    Array.isArray(items) &&
    items.every((r) => r && typeof r === "object" && !Array.isArray(r) && typeof r.id === "string")
  if (body.action === "decide") {
    if (
      !previous ||
      previous.id !== body.request_id ||
      typeof previous.id !== "string" ||
      !valid(policy.pending) ||
      !valid(policy.history)
    )
      return unavailable
    const pending = policy.pending.filter((item) => item.id === previous.id)
    const history = policy.history.filter((item) => item.id === previous.id)
    const item = pending[0] ?? history[0]
    if (
      pending.length + history.length !== 1 ||
      !item ||
      !["agent_id", "tool", "category", "scope", "created_at", "expires_at", "operation", "binding"].every(
        (k) => item[k] === previous[k],
      )
    )
      return unavailable
    const d = item.decision as Row | undefined
    if (pending.length === 1)
      return item.status === "pending" && d === undefined ? "The request is still waiting." : unavailable
    if (!d || typeof d.at !== "number" || !Number.isSafeInteger(d.at) || d.at < 0) return unavailable
    if ((item.status === "expired" || item.status === "cancelled") && d.kind === "deny" && d.by === "runtime")
      return item.status === "expired" ? "The request expired." : "The request was cancelled."
    if (d.by !== "operator" || (item.status !== "approved" && item.status !== "denied")) return unavailable
    if (
      !receipt({ ok: true, data: { permission: { ...d, id: item.id } } }, body, previous) ||
      item.status !== (body.decision === "deny" ? "denied" : "approved")
    )
      return "History shows a different or incomplete decision. Review it before continuing."
    switch (d.kind) {
      case "deny":
        return "History shows this request was denied."
      case "once":
        return "History shows this request was approved once."
      case "persistent":
        return "History shows a persistent approval. Check the current rules."
      case "scope":
        return "History shows a scoped approval. Check the active grants."
      case "session":
        return "History shows a session approval. Check the active grants."
      default:
        return unavailable
    }
  }
  if (!valid(policy.rules) || !valid(policy.grants)) return unavailable
  if (policy.unsaved_policy !== undefined)
    return "Some restrictions are active only in memory. Check the saved policy before restarting."
  if (body.action === "save_policy") return "The current policy shows no unsaved restrictions."
  if (body.action === "revoke")
    return [...policy.grants, ...policy.rules].some((entry) => entry.id === body.id)
      ? "The entry is still listed."
      : "The entry is no longer listed."
  if (body.action === "rule")
    return policy.rules.some((rule) => receipt({ ok: true, data: { rule } }, body))
      ? "A matching rule is listed. Check it before adding another."
      : "Check the policy before adding another rule."
  return unavailable
}
