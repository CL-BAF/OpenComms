/** Declarative operator forms. There is no shell or free-form bridge dispatch in the palette. */
import { MCP_PROFILE_HOSTS } from "../integrations/mcp-profiles.js"
import { lifecycleChoice } from "../gui/lifecycle-receipt.js"
import { dispatchAvailability } from "../gui/contracts.js"
import { dispatchView } from "../gui/dispatch-view.js"
import { handoffView } from "../gui/handoff-view.js"
import { cleanDisplayLine } from "../core/display.js"
import { WORKFLOW_TEMPLATES } from "../orchestrator/workflows.js"
import type { BridgeCommand } from "../orchestrator/bridge.js"
import type { Fields, Preferences } from "./backend.js"
import {
  date,
  entries,
  object,
  pageInfo,
  strings,
  stateOf,
  text,
  views,
  type Selection,
  type Snapshot,
  type View,
} from "./data.js"
import type { Row } from "./rows.js"
import { unresolved } from "./recovery.js"
import { clean } from "./text.js"

export interface Field {
  name: string
  label: string
  initial?: string
  optional?: boolean
  options?: string[]
  integer?: [number, number]
  list?: boolean
  toggle?: boolean
}
export interface Action {
  title: string
  key?: string
  command?: BridgeCommand
  target?: View
  local?:
    | "help"
    | "refresh"
    | "filter"
    | "history"
    | "unresolved"
    | "preferences"
    | "inspect"
    | "evidence"
    | "stage"
    | "pause"
    | "older"
    | "newer"
    | "latest"
  fields?: Field[]
  warning?: string
  review?: string[]
  confirm?: "yes" | "delete" | "authorize" | "accept" | "reject" | "retry" | "recover"
  args?: (values: Fields) => Fields
}
export const input = (name: string, label: string, optional = false, initial = ""): Field => ({
  name,
  label,
  optional,
  initial,
})
export const choose = (name: string, label: string, options: string[], initial = options[0]): Field => ({
  name,
  label,
  options,
  initial,
})
export const toggle = (name: string, label: string, current = false): Field => ({
  ...choose(name, label, ["no", "yes"], current ? "yes" : "no"),
  toggle: true,
})
const number = (name: string, label: string, min: number, max: number, initial?: number): Field => ({
  name,
  label,
  integer: [min, max],
  optional: initial === undefined,
  initial: initial === undefined ? "" : String(initial),
})
const list = (name: string, label: string): Field => ({ name, label, list: true, optional: true })

export function formValues(action: Action, raw: string[]): Fields {
  const values: Fields = {}
  for (const [index, field] of (action.fields ?? []).entries()) {
    const typed = raw[index] ?? ""
    const trimmed = typed.trim()
    if (!trimmed && field.optional) continue
    if (!trimmed) throw new Error(field.label + " is required.")
    const value = action.command === "message_send" && field.name === "content" ? typed : trimmed
    if (/[\x00-\x1f\x7f-\x9f]/.test(value) || clean(value) !== value)
      throw new Error("Remove credentials or control characters from " + field.label + ".")
    if (field.options && !field.options.includes(value))
      throw new Error("Choose a listed value for " + field.label + ".")
    if (field.integer) {
      const [min, max] = field.integer
      const n = Number(value)
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < min || n > max)
        throw new Error(`${field.label} must be ${min}–${max}.`)
      values[field.name] = n
    } else if (field.toggle) values[field.name] = value === "yes"
    else if (field.list)
      values[field.name] = value
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    else values[field.name] = value
  }
  return action.args?.(values) ?? values
}

function workflowArgs(fields: Fields): Fields {
  if (typeof fields.stage_roles !== "string") return fields
  const template = WORKFLOW_TEMPLATES.find((t) => t.id === fields.template)
  const names = Array.isArray(fields.stages) ? fields.stages : template?.stages
  const roles = fields.stage_roles.split(",").map((part) => part.trim())
  if (!names || roles.length !== names.length || roles.some((role) => !role))
    throw new Error("Enter one role per stage, separated by commas. Use * for any role.")
  return { ...fields, stage_roles: roles.map((role) => (role === "*" ? null : role)) }
}

const managedWarning =
  "Authorizes this managed runtime operation. Provider charges may apply. Linked sessions are separate."
const reviewWarning = "Record the actual independent review. The local operator alone accepts completion."
const hostOptions = [
  "codex",
  "claude-code",
  "gemini-cli",
  "opencode",
  "claude-desktop",
  "chatgpt",
  ...MCP_PROFILE_HOSTS,
]

interface Scope {
  selection: Selection
  data: Snapshot
  row?: Row
  detail: Fields
  activityPaused: boolean
  filters: Fields
  prefs: Preferences
  permissions?: string[]
  permitsAllow?: boolean
}
function limits(channel?: Field): Action {
  return {
    title: "Change channel limits",
    command: "session_limits",
    fields: [
      ...(channel ? [channel] : []),
      number("rate_limit", "Messages per minute", 1, 1000),
      number("max_hops", "Hop limit", 1, 50),
      number("max_runtime_ms", "Runtime budget in ms", 60000, 2592000000),
      number("max_delivered_messages", "Delivery budget", 1, 1000000),
    ],
    args: (values) => {
      if (!Object.keys(values).some((k) => k !== "channel")) throw new Error("Enter a limit to change.")
      return values
    },
  }
}

function channelActions(scope: Scope, channel: Field | undefined, join: Action): Action[] {
  const row = scope.row?.value
  const name = scope.selection.timeline ?? row?.name
  const actions: Action[] = []
  if (scope.selection.timeline) {
    if (scope.selection.archived || !scope.data.messages_list?.messages) return []
    if (row?.delivery_status === "uncertain" && Number.isSafeInteger(row.attempts)) {
      for (const [decision, description] of [
        ["accepted", "Mark transport accepted"],
        ["retry", "Retry uncertain message"],
        ["reject", "Reject uncertain message"],
      ] as const) {
        if (
          decision === "retry" &&
          (row.retry_blocker !== null || scope.data.capabilities?.coordination_stopped === true)
        )
          continue
        actions.push({
          title: description,
          command: "delivery_resolve",
          confirm: decision === "retry" ? "retry" : "yes",
          warning:
            decision === "retry"
              ? "The receiver may already have acted. A retry can duplicate work."
              : "Reconcile the message with the receiving host first.",
          args: () => ({
            channel: name,
            message_id: row.message_id,
            decision,
            confirm: true,
            expected_attempts: row.attempts,
          }),
        })
      }
    }
  } else {
    actions.push({
      title: "Create channel",
      key: "n",
      command: "session_create",
      fields: [
        input("name", "Channel name"),
        number("max_members", "Maximum members", 2, 32, 8),
        number("rate_limit", "Messages per minute", 1, 1000, 20),
        number("max_hops", "Hop limit", 1, 50, 4),
        input("worktree_agent_id", "Managed worktree agent ID", true),
      ],
    })
    if (row?.archived) {
      actions.push(
        { title: "Archived message history", key: "h", local: "history" },
        {
          title: "Restore archive",
          command: "session_resume",
          fields: [input("new_name", "New channel name", true)],
          args: (values) => ({
            name: row.channel_id,
            channel_id: row.channel_id,
            expected_lifecycle: "saved",
            ...values,
          }),
          warning: "Creates a fresh channel. Members must rejoin.",
        },
      )
      return actions
    }
    if (!name || !channel) return actions
    actions.push(
      { title: "Message history", key: "h", local: "history" },
      join,
      {
        title: row?.paused ? "Resume channel" : "Pause channel",
        key: "p",
        command: row?.paused ? "session_unpause" : "session_pause",
        args: () => ({ name }),
      },
      limits(channel),
      {
        title: "Archive channel",
        command: "session_save",
        fields: [input("summary", "Handoff summary", true)],
        warning: "Saves an archive and removes the active channel.",
        args: (values) => ({ name, ...values }),
      },
      {
        title: "Delete channel",
        command: "session_delete",
        confirm: "delete",
        warning: "Permanently removes this live channel and its messages.",
        args: () => ({ name, confirm: true }),
      },
    )
  }
  const selected = entries(scope.data.sessions_list?.live).find((c) => c.name === name)
  const ids = entries(selected?.agents)
    .filter((m) => m.state !== "Offline" && !m.stale)
    .map((m) => text(m.session_id, ""))
    .filter(Boolean)
  if (ids.length && !selected?.paused)
    actions.unshift(
      {
        title: "Send direct message",
        key: "m",
        command: "message_send",
        fields: [choose("to", "Member ID", ids), input("content", "Message")],
        args: (values) => ({ channel: name, ...values }),
      },
      {
        title: "Broadcast to channel",
        key: "b",
        command: "message_send",
        fields: [input("content", "Message")],
        warning: "Broadcast to " + ids.length + " active members. Confirm the roster before sending.",
        review: ids,
        args: (values) => ({ channel: name, broadcast: true, ...values }),
      },
    )
  const replyTo = text(row?.reply_member_id, "")
  if (scope.selection.timeline && row && !selected?.paused && ids.includes(replyTo)) {
    actions.push({
      title: row.operator_origin ? "Follow up with recipient" : "Reply to sender",
      key: "y",
      command: "message_send",
      fields: [choose("to", "Member ID", [replyTo]), input("content", "Reply")],
      args: (values) => ({ channel: name, reply_to: row.message_id, to: replyTo, content: values.content }),
    })
  }
  return actions
}

function agentActions(scope: Scope, channel: Field | undefined, join: Action): Action[] {
  const actions: Action[] = channel ? [join] : []
  const agent = scope.row?.value
  if (agent?.session_id && agent.channel) {
    actions.push(
      {
        title: "Change linked role",
        key: "e",
        command: "member_role",
        fields: [input("role", "Role", false, text(agent.role, "")), input("role_prompt", "Role instructions", true)],
        args: (v) => ({ channel: agent.channel, member_id: agent.session_id, ...v }),
      },
      {
        title: "Remove channel member",
        command: "member_remove",
        confirm: "delete",
        warning: "Disconnects this member from the selected channel. Its host remains open.",
        args: () => ({ name: agent.channel, target_session_id: agent.session_id, confirm: true }),
      },
    )
  }
  if (agent?.id) {
    const agent_id = agent.id
    const pending = !!agent.lifecycle_operation || agent.status === "starting"
    const op = object(agent.lifecycle_recovery)
    const choice = lifecycleChoice(agent)
    if (choice)
      actions.push({
        title: "Resolve interrupted operation",
        command: "agent_recover",
        confirm: "recover",
        warning:
          "Inspect the original coordinator and host first. This marks the agent failed. It leaves the session, routes and work untouched.",
        review: [
          "Agent · " + text(agent_id),
          "Host · " + text(agent.host) + " / " + text(agent.host_session_id),
          "Operation · " + text(op.kind) + " / " + text(op.operation_id),
          "Started · " + date(op.at),
          text(op.reason),
        ],
        args: () => ({ ...choice }),
      })
    if (
      !pending &&
      !agent.control_issue &&
      channel &&
      ["running", "idle"].includes(text(agent.status)) &&
      agent.host_session_id
    )
      actions.push({
        title: "Link managed agent to a channel",
        key: "l",
        command: "agent_link",
        fields: [channel],
        args: (v) => ({ agent_id, ...v }),
      })
    if (!pending && !agent.control_issue && object(agent.permission_capability).state === "supported") {
      actions.push({
        title: "Inspect host permission requests",
        command: "permissions_list",
        args: () => ({ agent_id }),
      })
      if (scope.permissions?.length)
        actions.push({
          title: "Answer host permission request",
          command: "permission_respond",
          confirm: "authorize",
          warning: "This answers a single pending host request. Confirm the exact action below.",
          fields: [
            choose("permission_id", "Request", scope.permissions),
            choose("response", "Decision", scope.permitsAllow ? ["deny", "allow"] : ["deny"]),
          ],
          args: (v) => ({ agent_id, ...v }),
        })
    }
    if (agent.designated !== "lead" && !pending && !agent.control_issue) {
      if (agent.status !== "stopped")
        actions.push({
          title: "Stop managed agent",
          command: "agent_stop",
          warning: "Interrupts only this managed agent.",
          args: () => ({ agent_id }),
        })
      if (agent.host_session_id && object(agent.capabilities).resume === "supported")
        actions.push({
          title: "Resume existing managed session",
          command: "agent_restart",
          confirm: "authorize",
          warning: managedWarning + " No replacement is authorized.",
          args: () => ({ agent_id, allow_replacement: false }),
        })
    }
  }
  for (const host of strings(scope.data.capabilities?.managed_runtimes).filter(
    (h) => h === "opencode" || h === "acp" || h === "codex",
  )) {
    actions.push({
      title: "Start managed " + host,
      command: "agent_create",
      confirm: "authorize",
      warning: managedWarning,
      fields: [
        input("name", "Name"),
        input("role", "Role"),
        input("role_prompt", "Role instructions"),
        ...(host === "opencode"
          ? [input("model", "Provider/model")]
          : host === "codex"
            ? [input("model", "Native model ID", true)]
            : []),
        list("required_capabilities", "Required capabilities"),
        ...(object(scope.data.capabilities?.isolated_worktrees).state === "supported"
          ? [toggle("isolated_worktree", "Create isolated worktree")]
          : []),
      ],
      args: (v) => ({ host, ...v }),
    })
  }
  return actions
}

function taskActions(scope: Scope, channel?: Field): Action[] {
  const actions: Action[] = [
    {
      title: "Filter execution state",
      key: "f",
      local: "filter",
      fields: [
        choose(
          "execution_state",
          "Execution",
          ["all", "ready", "assigned", "running", "blocked", "review", "verified_complete", "failed", "cancelled"],
          text(scope.filters.execution_state, "all"),
        ),
      ],
    },
  ]
  const agents = entries(scope.data.agents_list?.agents).filter(
    (a) =>
      !a.lifecycle_operation &&
      a.host_session_id &&
      ["running", "idle"].includes(text(a.status)) &&
      strings(a.channel_ids).length,
  )
  const agent = choose(
    "agent_id",
    "Managed agent",
    agents.map((a) => text(a.id)),
  )
  if (channel) {
    const projectFields = [
      list("acceptance_criteria", "Acceptance criteria"),
      list("dependencies", "Dependency IDs"),
      list("ownership", "Owned paths"),
    ]
    actions.unshift({
      title: "Plan work",
      key: "n",
      command: "task_plan",
      fields: [
        channel,
        input("description", "Description"),
        number("priority", "Priority", 0, 100, 50),
        ...projectFields,
        list("required_capabilities", "Required capabilities"),
        input("required_role", "Required role", true),
        input("required_model", "Required model", true),
        list("preferred_agents", "Preferred agent IDs"),
      ],
      warning: "An enabled scheduler may dispatch this task once it is ready.",
    })
    if (agents.length)
      actions.push({
        title: "Assign work now",
        command: "task_assign",
        fields: [agent, channel, input("title", "Title"), input("body", "Instructions"), ...projectFields],
        args: ({ agent_id, ...task }) => ({ agent_id, task }),
        warning: "Dispatch work to an existing linked managed agent.",
      })
  }
  const task = object(scope.detail.task)
  if (!task.task_id || task.task_id !== scope.row?.value.task_id) return actions
  actions.unshift({ title: "Inspect task records", key: "i", local: "inspect" })
  const preview = dispatchView(scope.detail, cleanDisplayLine) ?? handoffView(scope.detail, cleanDisplayLine)
  if (preview?.choice) {
    const { label, ...target } = preview.choice
    actions.push({
      title: label,
      command: "task_recover",
      confirm: "recover",
      warning: preview.warning,
      review: [...preview.fields.map((f) => f.label + " · " + f.value), preview.reason],
      args: () => ({ ...target, actor_id: "operator", confirm: true }),
    })
  }
  const id = { task_id: task.task_id, expected_revision: task.revision }
  const status = text(task.execution_state)
  const transitions = strings(scope.detail.transitions)
  const destinations = agents.filter((a) => a.id !== task.owner).map((a) => text(a.id))
  if (task.dispatch_state === "planned") {
    const policy = scope.data.scheduler_status
    const plan = [...entries(policy?.ready), ...entries(policy?.blocked)].find(
      (entry) => entry.task_id === task.task_id && entry.revision === task.revision,
    )
    const eligible = agents
      .filter((a) => strings(plan?.manual_agents).includes(text(a.id)) && dispatchAvailability(a, policy) === "idle")
      .map((a) => text(a.id))
    if (eligible.length && policy?.enabled && !policy.paused && !policy.emergency_stopped && !policy.dispatch_hold)
      actions.push({
        title: "Dispatch plan to a chosen agent",
        command: "task_schedule",
        fields: [choose("agent_id", "Eligible managed agent", eligible)],
        args: (v) => ({ ...id, ...v }),
      })
  } else if (
    destinations.length &&
    channel &&
    scope.detail.handoff === true &&
    !strings(task.ownership_conflicts).length
  ) {
    actions.push({
      title: "Reassign task",
      command: "task_reassign",
      fields: [
        choose("agent_id", "Managed agent", destinations),
        channel,
        input("reason", "Reason"),
        toggle("handoff_confirmed", "Previous worker stopped and handoff confirmed"),
      ],
      args: (v) => ({ ...id, ...v }),
      warning: "Confirm a handoff only after checking the previous worker and unresolved delivery.",
    })
  }
  const last =
    status === "review" && typeof scope.detail.review_limit === "string" ? scope.detail.review_limit : undefined
  const transition = (title: string, state: string, fields: Field[] = [], review?: string) => {
    if (!transitions.includes(state)) return
    actions.push({
      title,
      command: "task_transition",
      fields,
      confirm: state === "verified_complete" ? "accept" : last && state === "running" ? "reject" : "yes",
      warning:
        last && state === "running" ? last : review ? reviewWarning : "Change execution state as the local operator.",
      args: (v) => ({ ...id, state, actor_id: "operator", ...(review ? { review: { outcome: review, ...v } } : v) }),
    })
  }
  if (status === "review") {
    const fields = [input("reviewer", "Independent reviewer"), input("summary", "Recorded findings")]
    transition(
      last ? "Request changes without another review" : "Request changes",
      "running",
      fields,
      "changes_requested",
    )
    if (last && transitions.includes("failed"))
      actions.push({
        title: "Record final review failure",
        command: "task_transition",
        fields: [...fields, input("blocker", "Cause and next step")],
        confirm: "reject",
        warning: last,
        args: ({ blocker, reviewer, summary }) => ({
          ...id,
          actor_id: "operator",
          state: "failed",
          blocker,
          review: { outcome: "changes_requested", reviewer, summary },
        }),
      })
    transition("Accept verified completion", "verified_complete", fields, "accepted")
  } else transition("Mark running", "running")
  transition("Mark blocked", "blocked", [input("blocker", "Blocker")])
  if (transitions.includes("review"))
    actions.push({
      title: "Prepare evidence and request review",
      key: "e",
      command: "task_transition",
      local: "evidence",
    })
  if (transitions.includes("failed") && clean(task.blocker).includes("[REDACTED]"))
    actions.push({
      title: "Record failure",
      command: "task_transition",
      warning: "Keep the existing masked blocker. Inspect its original record separately before deciding.",
      args: () => ({ ...id, actor_id: "operator", state: "failed", blocker: task.blocker }),
    })
  else transition("Record failure", "failed", [input("blocker", "Cause and recovery")])
  transition("Cancel task", "cancelled")
  return actions
}

function operations(scope: Scope): Action[] {
  const { selection, data, row, filters, prefs } = scope
  const current = row?.value
  const channels = entries(data.sessions_list?.live).map((c) => text(c.name))
  const active = text(current?.channel, text(current?.name, ""))
  const channel = channels.length
    ? choose("channel", "Channel", channels, channels.includes(active) ? active : channels[0])
    : undefined
  const join: Action = {
    title: "Connect an existing host",
    key: "u",
    command: "session_join_command",
    fields: [
      ...(channel ? [channel] : []),
      choose(
        "host",
        "Existing host",
        hostOptions,
        hostOptions.includes(text(current?.host)) ? text(current?.host) : undefined,
      ),
    ],
    args: ({ channel: name, host }) => ({ name, host }),
  }
  switch (selection.view) {
    case "Overview":
      return row?.jump ? [{ title: "Open " + row.jump, target: row.jump as View, key: "o" }] : []
    case "Channels": {
      if (selection.timeline === unresolved) {
        const choices = strings(current?.allowed_decisions)
        const decisions: Action[] = []
        for (const decision of ["accepted", "reject"] as const) {
          if (!choices.includes(decision)) continue
          const accept = decision === "accepted"
          decisions.push({
            title: accept ? "Record transport acceptance" : "Reject unresolved delivery",
            confirm: accept ? "accept" : "reject",
            command: "delivery_resolve",
            warning: accept
              ? "Confirm only after verifying the original host accepted this exact handover. This does not accept a task."
              : "Verify the original host first. Rejection ends delivery and cannot undo work already performed.",
            review: row?.details({}),
            args: () => ({
              message_id: current?.message_id,
              expected_attempts: current?.attempts,
              decision,
              confirm: true,
            }),
          })
        }
        return decisions
      }
      const list = channelActions(scope, channel, join)
      if (stateOf(scope.data, "messages_list").state === "supported")
        list.unshift({ title: "Unresolved deliveries", key: "d", local: "unresolved" })
      return list
    }
    case "Agents":
      return agentActions(scope, channel, join)
    case "Tasks":
      return taskActions(scope, channel)
    case "Workflows": {
      const settings = data.scheduler_status ?? {}
      const actions: Action[] = []
      const stages = entries(current?.stages).filter((s) => typeof s.task_id === "string" && s.task_id)
      const held = object(settings.dispatch_hold).task_id
      if (stages.length) {
        const labels = stages.map((s, i) => i + 1 + ". " + text(s.name) + " · " + text(s.task_id))
        actions.push({
          title: "Open stage task",
          local: "stage",
          key: "o",
          fields: [choose("stage", "Stage", labels)],
          args: (v) => ({ task_id: stages[labels.indexOf(String(v.stage))]?.task_id }),
        })
      }
      if (!stages.length && typeof held === "string" && held)
        actions.push({
          title: "Review interrupted assignment",
          local: "stage",
          key: "o",
          args: () => ({ task_id: held }),
        })
      if (channel)
        actions.push({
          title: "Create workflow",
          key: "n",
          command: "workflow_create",
          fields: [
            channel,
            input("description", "Description"),
            choose("template", "Template", ["implement", "research", "audit", "plan"]),
            list("stages", "Custom stages in order"),
            input("stage_roles", "Roles in order · commas · * for any", true),
          ],
          args: workflowArgs,
          warning:
            "Creates dependent work. Review, Verify, Validate and Retest need a worker independent of their dependencies. Scheduling can start when enabled.",
        })
      if (typeof settings.enabled === "boolean") {
        const revision = settings.policy_revision
        const guarded = typeof revision === "string" && /^[a-f0-9]{64}$/.test(revision)
        if (guarded)
          actions.push({
            title: "Configure scheduler",
            args: (v) => ({ ...v, expected_policy: revision }),
            key: "e",
            command: "scheduler_configure",
            fields: [
              toggle("enabled", "Enabled", settings.enabled),
              toggle("paused", "Paused", settings.paused === true),
              number("concurrency", "Concurrency", 1, 64, Number(settings.concurrency)),
              toggle("fallback", "Allow eligible fallback", settings.fallback === true),
            ],
            warning: "When enabled and unpaused, work can be sent to eligible existing agents.",
          })
        if (
          settings.enabled &&
          (!settings.paused || (guarded && settings.controller_active === true && !settings.emergency_stopped))
        )
          actions.push({
            title: settings.paused ? "Resume scheduling" : "Pause scheduling",
            key: "p",
            command: "scheduler_configure",
            args: () => (settings.paused ? { paused: false, expected_policy: revision } : { paused: true }),
          })
        if (
          settings.controller_active === true &&
          settings.enabled &&
          !settings.paused &&
          !settings.emergency_stopped &&
          !settings.dispatch_hold
        )
          actions.push({
            title: "Run one scheduling pass",
            command: "task_schedule",
            warning: "This may dispatch ready work.",
          })
      }
      return actions
    }
    case "Context":
      return [
        {
          title: "Record context",
          key: "n",
          command: "context_add",
          fields: [
            choose("kind", "Category", ["proposal", "question", "decision", "constraint", "finding", "rejected"]),
            input("title", "Title"),
            input("body", "Body"),
            list("references", "Evidence references"),
          ],
          args: (v) => ({
            ...v,
            status: (
              {
                proposal: "proposed",
                question: "open",
                decision: "accepted",
                constraint: "accepted",
                finding: "verified",
                rejected: "rejected",
              } as Record<string, string>
            )[String(v.kind)],
          }),
          warning: "Findings require references. Review any externally supplied text first.",
        },
        { title: "Read project handoff", key: "h", command: "context_handoff" },
        { title: "Inspect workspace changes", command: "workspace_changes" },
      ]
    case "Integrations":
      return ["install", "repair", "update", "verify", "uninstall"].flatMap((action) =>
        object(current?.actions)[action] === true
          ? [
              {
                title: action[0]!.toUpperCase() + action.slice(1) + " " + text(current?.name),
                command: "integration_action" as const,
                confirm: action === "uninstall" ? ("delete" as const) : ("yes" as const),
                warning:
                  action === "verify"
                    ? "Verifies local settings and artifacts only."
                    : "Manage project integration files. Trust and login remain under host control.",
                args: () => ({
                  id: current?.id,
                  action,
                  expected: { status: current?.status, installed_version: current?.installedVersion ?? null },
                }),
              },
            ]
          : [],
      )
    case "Activity":
      return [
        {
          title: scope.activityPaused ? "Resume activity display" : "Pause activity display",
          key: "p",
          local: "pause",
        },
        {
          title: "Filter activity",
          key: "f",
          local: "filter",
          fields: [
            choose("level", "Severity", ["all", "debug", "info", "warn", "error"], text(filters.level, "all")),
            input("component", "Component", true, text(filters.component, "")),
            input("agent_id", "Agent ID", true, text(filters.agent_id, "")),
          ],
        },
        {
          title: "Trace activity by ID",
          key: "t",
          local: "filter",
          fields: [
            input("task_id", "Exact task ID", true, text(filters.task_id, "")),
            input("correlation_id", "Exact correlation ID", true, text(filters.correlation_id, "")),
            input("message_id", "Exact message ID", true, text(filters.message_id, "")),
          ],
        },
        {
          title: filters.level === "error" ? "Show all severities" : "Show errors only",
          key: "e",
          local: "filter",
          args: () => ({ level: filters.level === "error" ? "all" : "error" }),
        },
        { title: "Inspect diagnostic export", command: "diagnostic_export" },
      ]
    case "Settings":
      return [
        {
          title: "Select project",
          key: "o",
          command: "workspace_select",
          fields: [input("path", "Project path", false, text(current?.path, ""))],
          warning:
            "Switches projects and updates the shared recent list. Check active managed work first. This controller will close its previous runtimes.",
        },
        {
          title: "Display and refresh preferences",
          key: "e",
          local: "preferences",
          confirm: "yes",
          fields: [
            number("refreshMs", "Refresh interval in ms", 500, 60000, prefs.refreshMs),
            toggle("color", "Color", prefs.color),
            toggle("split", "Split panes on wide screens", prefs.split),
          ],
          warning: "Saves .opencomms/tui.json in this project.",
        },
        ...(channel ? [limits(channel)] : []),
        { title: "Inspect diagnostic export", command: "diagnostic_export" },
      ]
  }
}

export function actions(scope: Scope): Action[] {
  const selected = operations(scope)
  const page = pageInfo(scope.selection, scope.data)
  if (page?.next !== undefined) selected.push({ title: "Older page", key: "[", local: "older" })
  if (page && page.number > 1)
    selected.push(
      { title: "Newer page", key: "]", local: "newer" },
      { title: "Latest page", key: "l", local: "latest" },
    )
  const paused = scope.data.capabilities?.coordination_stopped
  if (typeof paused === "boolean")
    selected.push({
      title: paused ? "Resume coordination" : "Emergency stop",
      key: "!",
      command: "emergency_stop",
      args: () => ({ resume: paused, interrupt_managed: false }),
      warning: paused
        ? "Resume only the channels paused by this emergency stop."
        : "Pause delivery across this project. Running hosts remain open.",
    })
  const active = selected.filter((a) => {
    if (!a.command) return true
    if (
      paused === true &&
      ["agent_create", "agent_restart", "message_send", "task_schedule", "task_assign", "task_reassign"].includes(
        a.command,
      )
    )
      return false
    const state = stateOf(scope.data, a.command).state
    return state === "supported"
  })
  return [
    ...active,
    { title: "Refresh", key: "r", local: "refresh" },
    { title: "Keyboard help", key: "?", local: "help" },
    ...views.filter((view) => view !== scope.selection.view).map((target) => ({ title: "Go to " + target, target })),
  ]
}
