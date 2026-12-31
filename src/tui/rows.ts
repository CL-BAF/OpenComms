import type { Fields, Preferences } from "./backend.js"
import { dispatchAvailability, queueState } from "../gui/contracts.js"
import {
  date,
  entries,
  linkedRows,
  object,
  stateOf,
  strings,
  taskSummary,
  text,
  type Snapshot,
  type Selection,
} from "./data.js"
import { clean, fit } from "./text.js"
import { unresolved } from "./recovery.js"
import { connectionLines } from "./session-setup.js"
import { historyRange, type HistoryWindow } from "./task-pages.js"
import { networkRows } from "./network.js"
import { providerRows } from "./providers.js"

export interface Row {
  id: string
  title: string
  subtitle: string
  badge: string
  value: Fields
  details: (detail: Fields) => string[]
  /** Peer paragraphs. Their continuation lines must remain attributed at any terminal width. */
  quoted?: ReadonlySet<number>
  /** Only these data fields are searchable for records with operator guidance or internal IDs. */
  searchValues?: readonly string[]
  jump?: string
}
const join = (input: unknown, fallback = "none") => strings(input).map(clean).join(", ") || fallback
const key = (obj: Fields, name: string) => text(obj[name], "")
const on = (value: unknown) => (value === true ? "yes" : value === false ? "no" : "unknown")

function row(
  id: string,
  title: string,
  subtitle: string,
  badge: string,
  value: Fields,
  details: Row["details"],
  jump?: string,
): Row {
  return { id, title: clean(title), subtitle: clean(subtitle), badge: clean(badge), value, details, jump }
}

const messageOrigin = (m: Fields) =>
  m.operator_origin === true ? "Local operator" : m.message_type === "system" ? "System notice" : "Untrusted peer"
export function messageDetails(m: Fields) {
  return [
    m.operator_origin === true
      ? "Origin · local operator"
      : m.message_type === "system"
        ? "Origin · system notice"
        : "UNTRUSTED PEER MESSAGE",
    "From · " + text(m.sender_role) + " / " + text(m.sender_session_id),
    "To · " + text(m.recipient_role) + " / " + text(m.recipient_session_id),
    "At · " + date(m.timestamp),
    "Delivery · " + text(m.delivery_status) + "   attempts " + text(m.attempts),
    "Method · " + text(m.delivery_method) + "   hop " + text(m.hop_count),
    ...(m.retry_blocker ? ["Retry unavailable · " + text(m.retry_blocker)] : []),
    ...(m.delivery_retired && !m.retry_blocker ? ["The original delivery route was retired."] : []),
    ...(m.delivery_error ? ["Error · " + text(m.delivery_error)] : []),
    "Message · " + text(m.message_id),
    "Correlation · " + text(m.correlation_id),
    ...(m.reply_to ? ["Reply to · " + text(m.reply_to)] : []),
    "",
    text(m.content),
    ...(m.truncated ? ["Excerpt only. Check the original channel message."] : []),
  ]
}

function recoveryRows(data: Snapshot): Row[] {
  const enabled = stateOf(data, "delivery_resolve").state === "supported"
  return entries(data.messages_list?.messages).map((m, index) => {
    const id = key(m, "message_id")
    const origin =
      m.provenance === "operator"
        ? "Local operator"
        : m.provenance === "notice"
          ? "System notice"
          : m.provenance === "untrusted_peer"
            ? "Untrusted peer"
            : "Unknown origin"
    const decisions = enabled ? strings(m.allowed_decisions) : []
    const waiting = m.delivery_status === "in_flight" && m.owner_lost !== true
    const advice =
      !id || m.attempts === null
        ? "Read only. The exact message ID or attempt is unavailable."
        : waiting
          ? "Wait for the delivery owner. Press R to refresh."
          : !decisions.length
            ? "Read only. No decision is authorised for this record."
            : "Verify the original host. Leave unknown outcomes on hold."
    return row(
      id || "withheld-" + index,
      id ? "…" + id.slice(-10) + " · #" + text(m.attempts, "?") : "ID withheld",
      text(m.channel_lifecycle) + " channel · " + origin,
      text(m.delivery_status),
      m,
      () => [
        advice,
        "Message · " + (id || "withheld"),
        "Attempt · " + text(m.attempts) + "   Status · " + text(m.delivery_status),
        "Channel · " + text(m.channel_id, "withheld") + " · " + text(m.channel_lifecycle),
        "Correlation · " + text(m.correlation_id, "withheld"),
        origin + " · metadata only",
        "Created · " + date(m.timestamp),
        "Handover started · " + date(m.delivery_started_at),
        ...(m.reason ? [text(m.reason)] : []),
        ...(m.retry_blocker && m.retry_blocker !== m.reason ? [text(m.retry_blocker)] : []),
        ...(data.capabilities?.coordination_stopped === true ? ["Coordination remains stopped."] : []),
        "No retry or resend in this view.",
      ],
    )
  })
}

function runtimeDetails(agent: Fields) {
  const health = object(agent.health)
  const usage = object(health.usage)
  const supported = Object.entries(object(agent.capabilities))
    .filter(([, state]) => state === "supported")
    .map(([key]) => key)
  return [
    "Capabilities · " + (supported.join(", ") || "unknown"),
    ...(Object.keys(health).length
      ? [
          "Runtime reachable · " + on(health.runtime_reachable),
          "Authentication verified · " + on(health.authentication_verified),
          "Model communication verified · " + on(health.model_communication_verified),
          "Active turn · " + text(health.active_turn_id, "none reported"),
          text(health.detail, ""),
        ]
      : []),
    usage.total_tokens != null
      ? "Tokens · " +
        text(usage.total_tokens) +
        " total / " +
        text(usage.input_tokens) +
        " input / " +
        text(usage.output_tokens) +
        " output"
      : "Usage · unknown",
  ]
}

function agentRows(data: Snapshot) {
  const tasks = entries(data.tasks_list?.tasks)
  const assignments = (agent: Fields) =>
    tasks
      .filter(
        (task) =>
          agent.id &&
          task.agent_id === agent.id &&
          !["cancelled", "failed", "verified_complete"].includes(key(task, "execution_state")),
      )
      .map((task) => "Task · " + text(task.title) + " / " + text(task.execution_state))
  const managed = entries(data.agents_list?.agents).map((agent) =>
    row(
      "runtime/" + key(agent, "id"),
      text(agent.name),
      [text(agent.host), text(agent.role), "managed"].join(" · "),
      agent.lifecycle_recovery
        ? object(agent.lifecycle_recovery).eligible === true
          ? "review required"
          : "operation pending"
        : "dispatch " + dispatchAvailability(agent, data.scheduler_status),
      agent,
      () => [
        "MANAGED · " + text(agent.host) + " / " + text(agent.runtime),
        "Recorded status · " + text(agent.status),
        ...(agent.lifecycle_recovery
          ? [
              "Operation · " +
                text(object(agent.lifecycle_recovery).kind) +
                " / " +
                text(object(agent.lifecycle_recovery).operation_id),
              "Started · " + date(object(agent.lifecycle_recovery).at),
              "Recovery · " + text(object(agent.lifecycle_recovery).reason),
            ]
          : []),
        "Dispatch availability · " + dispatchAvailability(agent, data.scheduler_status),
        "Last heartbeat · " + date(agent.last_heartbeat),
        ...(agent.status_detail ? ["Host report · " + text(agent.status_detail)] : []),
        "Model · " + text(object(agent.health).model, text(agent.model)),
        "Role · " + text(agent.role),
        "Agent · " + text(agent.id),
        "Member · " + text(agent.member_id),
        "Native session · " + text(agent.host_session_id),
        "Worktree · " + text(agent.worktree),
        "Channels · " + join(agent.channel_ids),
        "Permissions · " + text(object(agent.permission_capability).state),
        "Required capabilities · " + join(agent.required_capabilities),
        ...(agent.lifecycle_operation && !agent.lifecycle_recovery
          ? ["Unresolved lifecycle operation · " + text(object(agent.lifecycle_operation).kind)]
          : []),
        ...runtimeDetails(agent),
        ...assignments(agent),
      ],
    ),
  )
  const linked = linkedRows(data).map((member) =>
    row(
      "member/" + key(member, "channel") + "/" + key(member, "session_id"),
      text(member.role),
      [text(member.host), text(member.channel), "linked"].join(" · "),
      text(member.state),
      member,
      (detail) => {
        const entry = entries(detail.agents).find((agent) => agent.session_id === member.session_id) ?? member
        const caps = Object.entries(object(entry.endpoint_capabilities))
          .filter(([, v]) => v === true)
          .map(([k]) => k)
        return [
          "LINKED · user-owned " + text(member.host) + " session",
          "Channel · " + text(member.channel),
          "Member · " + text(member.session_id),
          "Native session · " + text(entry.host_session_id),
          "Model · " + text(entry.model),
          "Worktree · " + text(detail.worktree),
          "Delivery · " + text(member.delivery_mode) + "   queued " + text(entry.queued_messages),
          "Endpoint · " + (caps.join(", ") || "unknown"),
          "Presence · " + text(entry.state),
          ...connectionLines(entry.connection),
          ...(entry.role_prompt ? ["Role instructions · untrusted", text(entry.role_prompt)] : []),
        ]
      },
    ),
  )
  return [...managed, ...linked]
}

function channelRows(data: Snapshot) {
  const channels: Fields[] = [
    ...entries(data.sessions_list?.live),
    ...entries(data.sessions_list?.archived).map((s) => ({ ...s, archived: true })),
  ]
  return channels.map((channel) => {
    const agents = entries(channel.agents)
    return row(
      channel.archived ? "archive/" + key(channel, "channel_id") : "live/" + key(channel, "id"),
      text(channel.name),
      channel.archived
        ? date(channel.saved_at)
        : `${agents.length}/${text(channel.max_members)} members · ${text(channel.description)}`,
      channel.archived ? "saved" : channel.paused ? "paused" : "active",
      channel,
      (detail) =>
        channel.archived
          ? [
              "Archived channel · " + text(channel.name),
              "Saved · " + date(channel.saved_at),
              "Messages · " + text(channel.message_count) + "  ·  H opens history",
              "Archive ID · " + text(channel.channel_id),
              "Untrusted summary",
              text(channel.summary, "No summary"),
              "Restore into a fresh channel with an empty roster.",
            ]
          : [
              "Channel ID · " + text(detail.id),
              "Worktree · " + text(detail.worktree),
              "Last message · " + date(channel.last_activity, "none"),
              "Limit · " + text(detail.rate_limit) + "/min  ·  " + text(detail.max_hops) + " hops",
              "Runtime budget · " +
                (object(detail.budgets).max_runtime_ms == null
                  ? "none"
                  : text(object(detail.budgets).max_runtime_ms) + " ms"),
              "Delivery budget · " + text(object(detail.budgets).max_delivered_messages, "none"),
              "",
              "Members · " + agents.length,
              ...agents.map((a) =>
                [
                  text(a.role),
                  text(a.host),
                  text(a.session_id),
                  text(a.state),
                  ...(object(a.connection).label ? [text(object(a.connection).label)] : []),
                ].join(" / "),
              ),
              ...(!agents.length
                ? ["Use U for join instructions inside an existing host."]
                : ["H opens message history. M sends a direct message."]),
            ],
    )
  })
}

function preview(input: unknown) {
  const fields = strings(input)
  return (
    (fields
      .slice(0, 3)
      .map((v) => fit(clean(v), 120))
      .join(", ") || "none") + (fields.length > 3 ? " · +" + (fields.length - 3) : "")
  )
}
function taskRows(data: Snapshot) {
  return entries(data.tasks_list?.tasks).map((task) =>
    row(
      key(task, "task_id"),
      text(task.title),
      `${text(task.channel)} · ${text(task.owner, "unassigned")} · priority ${text(object(task.schedule).priority)}`,
      text(task.execution_state),
      task,
      (detail) => {
        const current = object(detail.task)
        if (!current.task_id)
          return [
            "Task · " + text(task.task_id),
            "Refresh to inspect this revision.",
            "Delivery · " + text(task.delivery_state),
          ]
        const review = object(current.review)
        const page = detail.history_page as HistoryWindow | undefined
        return [
          "Task · " + text(current.task_id) + "   revision " + text(current.revision),
          "I · Inspect all available records, evidence and history",
          "Execution · " + text(current.execution_state) + "   delivery · " + text(current.delivery_state),
          "Owner · " + text(current.owner, "unassigned"),
          "Member · " + text(current.recipient_session_id),
          "Dispatch · " + text(current.dispatch_state),
          ...(detail.review_limit ? [text(detail.review_limit)] : []),
          ...(detail.dispatch_recovery ? ["Interrupted initial assignment · I then Tab for recovery evidence"] : []),
          ...(detail.recovery ? ["Interrupted handoff · I then Tab for recovery evidence"] : []),
          ...(current.schedule
            ? [
                "Priority · " + text(object(current.schedule).priority),
                "Required capabilities · " + join(object(current.schedule).required_capabilities),
                "Required role · " + text(object(current.schedule).required_role, "any"),
                "Required model · " + text(object(current.schedule).required_model, "any"),
                "Preferred agents · " + join(object(current.schedule).preferred_agents),
                "Retry at · " + date(object(current.schedule).retry_at, "none"),
              ]
            : []),
          "Channel · " + text(current.channel),
          "Dependencies · " + preview(current.dependencies),
          "Blocked by · " + preview(current.dependency_blockers),
          ...(current.blocker ? ["Blocker · " + text(current.blocker)] : []),
          "Ownership · " + preview(current.ownership),
          "Conflicts · " + preview(current.ownership_conflicts),
          "Acceptance · " + preview(current.acceptance_criteria),
          "Artifacts · " + preview(current.artifacts),
          "Review · " +
            text(review.outcome, "none") +
            "   " +
            text(current.review_rounds) +
            "/" +
            text(current.max_review_rounds),
          ...(review.summary ? [text(review.reviewer) + " · " + text(review.summary)] : []),
          "",
          "Evidence · " + entries(current.evidence).length,
          ...entries(current.evidence)
            .slice(0, 3)
            .flatMap((e) => [
              (e.passed ? "PASS" : "FAIL") + " · " + text(e.kind) + " · " + fit(text(e.criterion), 120),
              fit(text(e.reference), 120) + " · " + fit(text(e.summary), 200),
            ]),
          "",
          "Task content · untrusted",
          fit(text(current.body), 800),
          ...entries(current.reassignments).map(
            (h) => "Handoff · " + text(h.from_owner) + " to " + text(h.to_owner) + " · " + text(h.reason),
          ),
          "Transitions · " +
            (page ? historyRange(page) + " retained" : entries(current.history).length) +
            " · Earlier omitted " +
            text(current.history_omitted, "0"),
          ...(page?.next_offset != null ? ["I then O · Read older transitions and replaced evidence"] : []),
          "Recent messages · " + entries(detail.messages).length + " · I for records",
        ]
      },
    ),
  )
}

function workflowRows(data: Snapshot) {
  const scheduler = data.scheduler_status ?? {}
  const ready = entries(scheduler.ready)
  const held = object(scheduler.dispatch_hold)
  const blocked = entries(scheduler.blocked)
  return [
    row(
      "scheduler",
      "Scheduler",
      `${ready.length} ready · ${blocked.length} blocked`,
      queueState(scheduler),
      scheduler,
      () => [
        "Enabled · " + on(scheduler.enabled) + "   paused · " + on(scheduler.paused),
        "Controller active · " + on(scheduler.controller_active),
        "Active · " + text(scheduler.active) + " / " + text(scheduler.concurrency),
        "Fallback · " + on(scheduler.fallback),
        "Emergency stop · " + on(scheduler.emergency_stopped),
        "Dependency cycles · " + join(scheduler.cycle_blocked),
        ...(held.task_id
          ? [text(held.reason), "O · Review interrupted assignment " + text(held.task_id)]
          : ["A scheduling pass can dispatch work to eligible agents."]),
        ...[...ready, ...blocked].map(
          (job) => text(job.title) + " · " + text(job.reason, join(job.eligible_agents, "no eligible worker")),
        ),
      ],
    ),
    ...entries(data.workflows_list?.workflows).map((w) =>
      row(key(w, "workflow_id"), text(w.description), text(w.channel), text(w.template), w, () => [
        "Workflow · " + text(w.workflow_id),
        "O · Open one of these tasks",
        "Channel · " + text(w.channel),
        ...entries(w.stages).flatMap((s) => [
          "",
          text(s.name) + " · " + text(s.execution_state),
          text(s.task_id) + " / " + text(s.owner, "unassigned"),
        ]),
      ]),
    ),
  ]
}

function integrationRows(data: Snapshot) {
  const hosts = entries(data.integrations_overview?.hosts)
  const connectors = entries(data.integrations_overview?.connectors)
  const sources: { host?: Fields; guide: Fields }[] = hosts.map((host) => ({
    host,
    guide: connectors.find((c) => c.id === host.id) ?? object(host.verification),
  }))
  // Match by connector ID. A managed runtime and a linked integration may
  // report the same host while having entirely different observations.
  for (const guide of connectors) {
    if (!hosts.some((host) => host.id === guide.id)) sources.push({ guide })
  }
  return sources.map(({ host, guide }) => {
    const onboarding = object(host?.onboarding)
    const stages = object(guide.stages)
    const stage = (value: unknown, yes: string, no: string, fallback?: unknown) =>
      value === true ? yes : value === false ? no : value === undefined ? text(fallback) : "unknown"
    const application = text(guide.application, text(onboarding.application))
    const runtime = stage(stages.runtime_reachable, "reachable", "unavailable", onboarding.connection)
    const id = key(host ?? guide, "id")
    const local = object(guide.project_preparation)
    const status = (field: string) => text(local[field]).replaceAll("_", " ")
    const summary = text(guide.detail, text(onboarding.detail, "Confirm project trust and test a targeted reply."))
    const steps = strings(guide.guidance)
    const instructions = steps[0] && summary.startsWith(steps[0]) ? steps.slice(1) : steps
    return row(
      id,
      text(host?.name, text(guide.name)),
      local.status ? "Local profile · " + status("status") : application + " · " + runtime,
      text(host?.status, text(guide.mode)),
      host ?? { id, mode: guide.mode },
      () => [
        "Mode · " + text(guide.mode) + "   " + text(guide.transport, ""),
        ...(local.status
          ? [
              "Local profile · " + status("status"),
              "Member pin · " + status("member") + "   Server file · " + status("server"),
              "These checks cover the client type. Confirm your member ID separately.",
            ]
          : []),
        "Application · " + application,
        ...(host ? ["Files · " + text(host.status) + "   version · " + text(host.installedVersion)] : []),
        "Configuration detected · " + on(stages.configuration_detected),
        "Configuration validated · " + stage(stages.configuration_validated, "yes", "no", onboarding.configuration),
        "Runtime · " + runtime,
        "Authentication · " + stage(stages.authentication_verified, "verified", "failed", onboarding.authentication),
        "Model round trip · " +
          stage(stages.model_communication_verified, "verified", "failed", onboarding.round_trip ?? "unverified"),
        "Operations verified · " + on(stages.capabilities_verified),
        "Supported · " + join(guide.supported_capabilities, "none reported"),
        "Verified here · " + join(guide.verified_capabilities, "none reported"),
        ...(guide.observed_at ? ["Observed · " + date(guide.observed_at)] : []),
        "",
        ...(host?.requires_member === true ? [] : strings(host?.issues)),
        ...strings(host?.details),
        summary,
        ...(guide.binding_guidance ? [text(guide.binding_guidance)] : []),
        "Requirements · " + join(guide.requirements, "see provider documentation"),
        "Trust · " + text(guide.trust),
        ...instructions,
        ...(guide.documentation ? [text(guide.documentation)] : []),
        host ? "Use A for available setup and verification actions." : "Read-only guide. No project file actions.",
      ],
    )
  })
}

function eventRows(data: Snapshot) {
  const report = data.diagnostic_export
  const live = entries(data.events_list?.events)
  // The separate error window can retain older errors beyond the recent event
  // window. Preserve their multiplicity without duplicating shared rows.
  const snapshots = entries(report?.events).filter((e) => e.source !== "orchestration" || !live.length)
  const seen = new Map<string, number>()
  for (const entry of snapshots)
    if (entry.level === "error") {
      const key = JSON.stringify(entry)
      seen.set(key, (seen.get(key) ?? 0) + 1)
    }
  for (const error of entries(report?.errors)) {
    if (error.source === "orchestration" && live.length) continue
    const key = JSON.stringify(error)
    const count = seen.get(key) ?? 0
    if (count) seen.set(key, count - 1)
    else snapshots.push(error)
  }
  return [...live, ...snapshots]
    .sort((a, b) => Number(b.at) - Number(a.at))
    .slice(0, 1000)
    .map((event, index) => {
      const type = text(event.type, text(event.code, "event"))
      const severity = text(
        event.level,
        /failed|rejected|unreadable/.test(type) ? "error" : /stale|blocked/.test(type) ? "warn" : "info",
      )
      const component = text(event.component, text(event.kind, "coordinator"))
      return row(
        [event.seq ?? index, event.at, type].join("/"),
        text(event.message, type),
        date(event.at) + " · " + component,
        severity,
        { ...event, component, level: severity },
        () => [
          date(event.at),
          "Severity · " + severity,
          "Component · " + component,
          "Source · " + text(event.source, "orchestration"),
          "Event · " + type,
          ...[
            "agent_id",
            "member_id",
            "session_id",
            "task_id",
            "correlation_id",
            "message_id",
            "channel_id",
            "duration_ms",
          ].flatMap((k) => (event[k] === undefined || event[k] === null ? [] : [k + " · " + text(event[k])])),
          "",
          "Event · untrusted",
          text(event.message, type),
        ],
      )
    })
}

export function healthLines(data: Snapshot) {
  const health = object(data.diagnostic_export?.health)
  const queues =
    object(data.diagnostic_export?.queues).available === false ? {} : object(data.diagnostic_export?.queues)
  return [
    "State · " + text(health.state) + "   orchestrator · " + text(health.orchestrator),
    "Log · " + text(health.log),
    "Pending · " + text(queues.pending) + "   in flight · " + text(queues.in_flight),
    "Uncertain · " + text(queues.uncertain) + "   failed · " + text(queues.failed),
    "Delivered · " + text(queues.delivered) + "   rejected · " + text(queues.rejected),
    "Oldest pending · " +
      (queues.oldest_pending_ms === null
        ? queues.pending === 0
          ? "none"
          : "unknown"
        : queues.oldest_pending_ms === undefined
          ? "unknown"
          : text(queues.oldest_pending_ms) + " ms"),
  ]
}

export function buildRows(selection: Selection, data: Snapshot, prefs: Preferences, project: string): Row[] {
  if (selection.timeline === unresolved) return recoveryRows(data)
  if (selection.timeline)
    return entries(data.messages_list?.messages)
      .reverse()
      .map((m) =>
        row(
          key(m, "message_id"),
          text(m.sender_role) + " → " + text(m.recipient_role),
          messageOrigin(m) + " · " + text(m.content).slice(0, 160),
          text(m.delivery_status),
          m,
          () => messageDetails(m),
        ),
      )
  const live = entries(data.sessions_list?.live)
  const tasks = entries(data.tasks_list?.tasks)
  switch (selection.view) {
    case "Overview": {
      const managed = entries(data.agents_list?.agents),
        linked = linkedRows(data)
      const stopped = data.capabilities?.coordination_stopped
      return [
        row(
          "health",
          "Coordination",
          object(data.diagnostic_export?.queues).available === false
            ? "Queue unavailable"
            : text(object(data.diagnostic_export?.queues).pending) + " pending messages",
          stopped === true ? "STOPPED" : stopped === false ? "active" : "unknown",
          {},
          () => [
            project,
            "",
            ...healthLines(data),
            "",
            "Views 1–9   A actions   / search   ? help",
            "Use Channels for join instructions and message history.",
            "Check provider trust and actual communication in Integrations.",
            ...data.issues,
          ],
          "Settings",
        ),
        row(
          "agents",
          "Agents",
          managed.length + " managed · " + linked.length + " linked memberships",
          data.scheduler_status?.controller_active === true && Array.isArray(data.agents_list?.agents)
            ? managed.filter((a) => dispatchAvailability(a, data.scheduler_status) === "idle").length +
                " idle for dispatch"
            : "Dispatch unknown",
          {},
          () => [
            ...managed.map((a) =>
              [
                text(a.name),
                text(a.host),
                text(a.model),
                "recorded " + text(a.status),
                "dispatch " + dispatchAvailability(a, data.scheduler_status),
              ].join(" · "),
            ),
            ...linked.map((a) =>
              [text(a.name, text(a.role)), text(a.host), text(a.model), text(a.status, text(a.state))].join(" · "),
            ),
            "Usage · unknown unless reported by a provider",
          ],
          "Agents",
        ),
        row(
          "channels",
          "Channels",
          live.length + " live",
          live.filter((c) => c.paused).length + " paused",
          {},
          () =>
            live.map(
              (c) =>
                text(c.name) + " · " + entries(c.agents).length + " members · " + date(c.last_activity, "no messages"),
            ),
          "Channels",
        ),
        row(
          "tasks",
          "Task board",
          taskSummary(tasks),
          String(tasks.length),
          {},
          () => [taskSummary(tasks), ...tasks.slice(-30).map((t) => text(t.title) + " · " + text(t.execution_state))],
          "Tasks",
        ),
        row(
          "activity",
          "Recent activity",
          "Coordinator and delivery events",
          "",
          {},
          () =>
            eventRows(data)
              .slice(0, 12)
              .map((e) => e.subtitle + " · " + e.title),
          "Activity",
        ),
      ]
    }
    case "Agents":
      return agentRows(data)
    case "Channels":
      return channelRows(data)
    case "Tasks":
      return taskRows(data)
    case "Workflows":
      return workflowRows(data)
    case "Context":
      return entries(data.context_list?.records).map((r) =>
        row(key(r, "id"), text(r.title), text(r.kind), text(r.status), r, () => [
          "Project context · untrusted",
          date(r.created_at),
          text(r.body),
          "References · " + join(r.references),
          text(r.id),
        ]),
      )
    case "Integrations":
      return integrationRows(data)
    case "Activity":
      return eventRows(data)
    case "Settings":
      return [
        row("project", "Project", project, "local", {}, () => [
          project,
          "Use A to select an existing project. Project switches clear the previous view.",
        ]),
        row("display", "Display and refresh", prefs.refreshMs + " ms", prefs.color ? "color" : "plain", {}, () => [
          "Refresh · " + prefs.refreshMs + " ms",
          "Split panes · " + on(prefs.split),
          "Color · " + on(prefs.color),
          "Display preferences are saved only in .opencomms/tui.json.",
        ]),
        row("diagnostics", "Diagnostics", "Local health and queues", "", {}, () => healthLines(data)),
        ...entries(data.workspace_state?.recent_projects)
          .filter((p) => p.path !== project && p.exists)
          .map((p) => row("recent/" + key(p, "path"), text(p.path), "Recent project", "", p, () => [text(p.path)])),
      ]
    case "Chat":
      return []
    case "Providers":
      return providerRows(data.providers)
    case "Network":
      return networkRows(data.network)
  }
}
