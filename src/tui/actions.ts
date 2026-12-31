/** Declarative operator forms. There is no shell or free-form bridge dispatch in the palette. */
import { randomUUID } from "node:crypto"
import { MCP_PROFILE_HOSTS } from "../integrations/mcp-profiles.js"
import { lifecycleChoice } from "../gui/lifecycle-receipt.js"
import { dispatchAvailability } from "../gui/contracts.js"
import { dispatchView } from "../gui/dispatch-view.js"
import { handoffView } from "../gui/handoff-view.js"
import { cleanDisplayLine, showFormatting } from "../core/display.js"
import { WORKFLOW_TEMPLATES } from "../orchestrator/workflows.js"
import { isReworkRevision, reworkView } from "../runtime/rework-view.js"
import { SETTING_RANGES, type AgentLimits } from "../runtime/settings.js"
import { WORKER_TEXT_LIMITS } from "../runtime/tool-policy.js"
import { deploymentEffect } from "../runtime/deployment-view.js"
import { startupRetry, withheldRuntime } from "../runtime/startup-view.js"
import type { BridgeCommand } from "../orchestrator/bridge.js"
import type { Fields, Preferences } from "./backend.js"
import {
  date,
  entries,
  object,
  pageInfo,
  runtimeFacts,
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
import { setupRequest } from "./session-setup.js"
import { networkActions } from "./network.js"
import type { NetworkChange } from "./network-change.js"
import { clean, clip, clusterStart } from "./text.js"
import { deploymentContext, type Deployment } from "./deployment.js"
import { providerActions, type ProviderChange } from "./provider-actions.js"

export interface Field {
  name: string
  label: string
  initial?: string
  optional?: boolean
  options?: string[]
  labels?: string[]
  help?: string
  hints?: string[]
  numeric?: readonly [min: number, max: number, step: 1 | "any"]
  list?: boolean
  toggle?: boolean
}
export interface Action {
  title: string
  network?: NetworkChange
  provider?: ProviderChange
  deployment?: Deployment
  key?: string
  command?: BridgeCommand
  target?: View
  local?:
    | "providerSettings"
    | "connect"
    | "openRoom"
    | "closeRoom"
    | "taskFilter"
    | "copyNode"
    | "copyNodePath"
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
    | "toggle_panel"
    | "decide_permission"
    | "inspect_permissions"
  fields?: Field[]
  warning?: string
  review?: string[]
  reviewQuote?: string[]
  confirm?: "yes" | "delete" | "authorize" | "accept" | "reject" | "retry" | "recover" | "approve" | "cancel task"
  args?: (values: Fields) => Fields
  /**
   * For a settings edit: the settings revision and the stored values this form was opened with. They are taken once, when
   * the action is built for the form, and carried to its save: a refresh behind the form never changes them.
   */
  opened?: { revision: string; stored: Fields }
  /** For a rework: the version of the task this form was opened with. A changed task is never sent. */
  version?: string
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
  numeric: [min, max, 1],
  optional: initial === undefined,
  initial: initial === undefined ? "" : String(initial),
})
const list = (name: string, label: string): Field => ({ name, label, list: true, optional: true })
const workerLimit = (key: keyof AgentLimits, label: string): Field => ({
  ...input("limits_" + key, label, true),
  numeric: SETTING_RANGES[key],
})

export function formValues(action: Action, raw: string[], focus?: (index: number) => void): Fields {
  const values: Fields = {}
  for (const [index, field] of (action.fields ?? []).entries()) {
    const invalid = (message: string): never => {
      focus?.(index)
      throw new Error(message)
    }
    const typed = raw[index] ?? ""
    if (action.deployment && Object.hasOwn(WORKER_TEXT_LIMITS, field.name)) {
      const limit = WORKER_TEXT_LIMITS[field.name as keyof typeof WORKER_TEXT_LIMITS]
      if (typed.length > limit) invalid(field.label + " limit " + limit + ". Shorten the entry. Nothing was sent.")
    }
    if (action.deployment && showFormatting(typed) !== typed)
      invalid("Invisible formatting in " + field.label + ". Remove it before deploying.")
    const trimmed = typed.trim()
    if ((action.provider?.kind === "master" || action.provider?.kind === "price-id") && typed !== trimmed)
      invalid("Remove surrounding spaces from the model ID.")
    if (action.deployment && field.name === "model" && typed !== trimmed)
      invalid("Use a model ID without surrounding spaces or clear the field to inherit.")
    if (!trimmed && field.optional) continue
    if (!trimmed) invalid(field.label + " is required.")
    const preserve =
      (action.command === "message_send" && field.name === "content") ||
      (action.deployment && field.name === "instructions")
    const value = preserve ? typed : trimmed
    if (action.deployment && clean(value) !== value)
      invalid(field.label + " hidden. Rephrase ordinary text or remove credentials and control characters.")
    if (/[\x00-\x1f\x7f-\x9f]/.test(value) || clean(value) !== value)
      invalid("Remove credentials or control characters from " + field.label + ".")
    if (field.options && !field.options.includes(value)) invalid("Choose a listed value for " + field.label + ".")
    if (field.numeric) {
      const [min, max, step] = field.numeric
      const n = Number(value)
      // Match decimal form inputs. Do not let a non-zero cost underflow to zero.
      const valid =
        step === 1
          ? /^\d+$/.test(value) && Number.isSafeInteger(n)
          : /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value) &&
            Number.isFinite(n) &&
            (n !== 0 || !/[1-9]/.test(value.split(/[eE]/, 1)[0]!))
      if (!valid || n < min || n > max) invalid(`${field.label} must be ${min}–${max}.`)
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

/** Runtime palette actions. Available in every view while the native runtime is up. */
const blankable = (name: string, label: string, options: string[]): Field => ({
  ...choose(name, label, options, ""),
  optional: true,
})

const masterAction = (state: Fields = {}): Action => {
  const revision = typeof state.settings_revision === "string" ? state.settings_revision : ""
  const stored = object(object(state.settings).master)
  const opened = {
    revision,
    stored: { provider: text(stored.provider, ""), model: text(stored.model, "") } as Fields,
  }
  return {
    title: "Set master provider and model",
    command: "runtime_settings",
    fields: [input("provider", "Provider", true), input("model", "Model", true)],
    opened,
    args: (v) => {
      // The revision the form was opened at is what the change is based on. Without one there is nothing to base it on.
      if (!opened.revision) throw new Error("The settings revision is not known. Refresh and open this form again.")
      const master: Fields = {}
      if (typeof v.provider === "string" && v.provider) master.provider = v.provider
      if (typeof v.model === "string" && v.model) master.model = v.model
      return { master, expected_revision: opened.revision }
    },
  }
}

function runtimeActions(scope: Scope): Action[] {
  const state = object(scope.data.runtime_state)
  const stop: Action = {
    title: "Stop all agents (runtime)",
    command: "runtime_control",
    confirm: "delete",
    args: () => ({ action: "emergency_stop" }),
  }
  const hidden = withheldRuntime(state)
  if (hidden) return hidden.canStop ? [stop] : []
  const facts = runtimeFacts(scope.data)
  const agents = entries(state.agents)
  const pending = entries(object(state.permissions).pending)
  const actions: Action[] = []
  const interrupted = startupRetry(state)
  if (interrupted) {
    actions.push({
      title: "Start native runtime",
      command: "runtime_control",
      args: () => ({ action: "activate", expected_startup: interrupted }),
      warning:
        (facts.waiting
          ? facts.waiting + " queued message" + (facts.waiting === 1 ? "" : "s") + " may be delivered. "
          : "Nothing is queued. ") + "Provider charges may apply. Check workers before retrying startup.",
    })
  }
  if (facts.kind !== "active") {
    // Not running here. Only deliberate, valid routes are offered, and nothing starts by itself. Starting is its own
    // action. Deploying an agent is an intent to use the runtime, so for an idle project with nothing waiting it is
    // offered too (the backend opens it for that request); with something waiting, Start comes first.
    if (facts.kind === "idle" && state.settings_unavailable === undefined) {
      actions.push({
        title: "Start native runtime",
        command: "runtime_control",
        args: () => ({ action: "activate" }),
        warning:
          "Opens this project's native runtime. " +
          (facts.waitingUnknown
            ? "Some stored messages from an earlier run (the count is not known) will be delivered to its agents. "
            : facts.waiting
              ? facts.waiting +
                " stored message" +
                (facts.waiting === 1 ? "" : "s") +
                " from an earlier run will be delivered to its agents. "
              : "") +
          "Provider charges may apply.",
      })
      if (!facts.waiting && !facts.waitingUnknown && entries(state.templates).length) actions.push(deployAction(state))
    }
    if (facts.kind !== "none" && state.settings_unavailable === undefined) actions.push(masterAction(state))
    return actions
  }
  if (state.settings_unavailable === undefined && state.startup_pending !== true) actions.push(deployAction(state))
  for (const agent of agents) {
    const id = text(agent.id, "")
    if (!id) continue
    const name = text(agent.name, id)
    actions.push({ title: "Pause " + name, command: "runtime_agent", args: () => ({ action: "pause", agent_id: id }) })
    if (!agent.control_pending)
      actions.push({
        title: "Resume " + name,
        command: "runtime_agent",
        ...(agent.command_exit_unconfirmed === true
          ? { confirm: "yes" as const, warning: "A command may still be running. Check the workspace before resuming." }
          : {}),
        args: () => ({ action: "resume", agent_id: id }),
      })
    if (!agent.control_pending && !agent.command_exit_unconfirmed)
      actions.push({
        title: "Restart " + name,
        command: "runtime_agent",
        args: () => ({ action: "restart", agent_id: id }),
      })
    // The backend refuses stopping the master ("Pause it instead"), and the
    // browser console hides the same control. Never offer a dead-end action.
    if (agent.is_master !== true && agent.control_pending !== "stop")
      actions.push({
        title: "Stop " + name,
        command: "runtime_agent",
        confirm: "delete",
        args: () => ({ action: "stop", agent_id: id, reason: "Stopped by the operator." }),
      })
  }
  if (pending.length) actions.push({ title: "Decide pending permission", local: "decide_permission" })
  actions.push({ title: "Inspect runtime permissions", local: "inspect_permissions" })
  if (state.settings_unavailable === undefined) actions.push(masterAction(state))
  actions.push({ title: "Toggle side panel", local: "toggle_panel" })
  actions.push(stop)
  // After every fixed action: a task's title is written by an agent and must not come before a control it imitates.
  const labels = new Map<string, string>()
  for (const task of entries(state.tasks).reverse()) {
    const action = reworkAction(task, agents, labels)
    if (action) actions.push(action)
  }
  return actions
}

const noteLimit = 4000
/** A new assignment for failed, cancelled or rejected work. The earlier task stays closed. `labels` keeps cleaned worker labels. */
function reworkAction(task: Fields, agents: Fields[], labels: Map<string, string>): Action | undefined {
  const view = reworkView(task, agents)
  const revision = task.rework_revision
  if (!isReworkRevision(revision)) return
  if (!view?.workers.length) return
  const workers = new Map(
    view.workers.map((worker) => {
      const raw = [clip(worker.name, 40), worker.note, clip(worker.role, 40), worker.status, worker.id]
        .filter(Boolean)
        .join(" · ")
      let label = labels.get(raw)
      if (label === undefined) {
        label = clean(raw).trim()
        // The form refuses text that cleaning would change again. The ID alone always identifies the worker.
        if (clean(label) !== label || !label.endsWith(worker.id)) label = worker.id
        labels.set(raw, label)
      }
      return [label, worker.id]
    }),
  )
  const title = clip(text(view.title), 60)
  return {
    title: "Rework: " + title + " · " + view.id,
    command: "runtime_task",
    version: view.version,
    fields: [
      choose("worker", "Worker", [...workers.keys()]),
      input("note", "What needs to change"),
      ...(view.effects ? [toggle("checked", "I checked what the earlier work already did")] : []),
    ],
    warning:
      "Runtime task " +
      view.id +
      " (" +
      view.state +
      ") · " +
      title +
      ". This creates a new task. The earlier task and its evidence stay closed. Waiting tasks move to the new one only if they have not started. The new result needs an independent review." +
      (view.effects === "none"
        ? " The earlier work was stopped before it started."
        : view.effects
          ? " The earlier work was stopped. What it already did is not confirmed or undone."
          : "") +
      " Provider charges may apply. Scroll to check the worker, note and earlier evidence.",
    review: view.evidence.map((item) => {
      // This list is rebuilt on every key, and a result can hold 40,000 characters.
      const shown = text(item.text.slice(0, 2000))
      const long = shown.length > 600
      const excerpt = long ? shown.slice(0, clusterStart(shown.slice(0, 700), 601)) : shown
      return item.label + " (untrusted) · " + excerpt + (long || item.text.length > 2000 ? " … (shortened)" : "")
    }),
    args: (values) => {
      const note = String(values.note)
      if (note.length > noteLimit) throw new Error(`The note is ${note.length} characters. Shorten it to ${noteLimit}.`)
      if (view.effects && values.checked !== true)
        throw new Error("Check what the earlier work already did, then choose yes.")
      return {
        action: "rework",
        task_id: view.id,
        expected_task: revision,
        agent_id: workers.get(String(values.worker)),
        note,
        ...(view.effects ? { confirm_stopped: true } : {}),
        // Belongs to the reviewed request. Repeating that request after an unclear answer cannot assign the work twice.
        operation_id: "tui_rework_" + randomUUID(),
      }
    },
  }
}

function deployAction(state: Fields): Action {
  const current = deploymentContext(state)
  const templates = current.templates.map((t) => text(t.id, ""))
  const revision = current.revision
  return {
    title: "Deploy agent",
    deployment: { current },
    key: "d",
    command: "runtime_agent",
    warning: deploymentEffect(state.available !== true),
    // The directive's order. A blank optional field keeps the template's default.
    fields: [
      input("name", "Name"),
      choose("template", "Template", templates),
      input("role", "Role", true),
      input("provider", "Provider", true),
      input("model", "Model", true),
      blankable("reasoning_effort", "Reasoning effort", ["low", "medium", "high"]),
      input("instructions", "Instructions", true),
      toggle("isolated", "Isolated workspace", false),
      list("tools", "Tools (comma separated)"),
      blankable("permission_profile", "Permission profile", ["read_only", "supervised", "standard", "trusted"]),
      blankable("communication", "Communication", ["master_only", "team", "none"]),
      workerLimit("max_tokens", "Max tokens"),
      workerLimit("max_cost", "Max cost"),
      workerLimit("max_tool_calls", "Max tool calls"),
      workerLimit("max_runtime_ms", "Max runtime ms"),
      workerLimit("max_steps_per_turn", "Max steps per turn"),
      blankable("execution_mode", "Execution mode", ["autonomous", "supervised"]),
      input("objective", "Objective", true),
      {
        ...toggle("listed", "Only listed tools"),
        help: "Yes grants only the named tools. A blank list then grants none.",
      },
    ],
    args: (v) => {
      const args: Fields = { action: "deploy", name: v.name, template: v.template }
      if (typeof revision === "string" && revision) args.expected_revision = revision
      for (const [name, value] of [
        ["role", v.role],
        ["objective", v.objective],
        ["instructions", v.instructions],
        ["provider", v.provider],
        ["model", v.model],
        ["reasoning_effort", v.reasoning_effort],
        ["permission_profile", v.permission_profile],
        ["communication", v.communication],
        ["execution_mode", v.execution_mode],
      ] as Array<[string, unknown]>)
        if (typeof value === "string" && value) args[name] = value
      if (v.listed === true) {
        args.tools_mode = "listed"
        args.tools = Array.isArray(v.tools) ? v.tools : []
      } else if (Array.isArray(v.tools) && v.tools.length) args.tools = v.tools
      const limits: Fields = {}
      if (v.limits_max_tokens !== undefined) limits.max_tokens = v.limits_max_tokens
      if (v.limits_max_cost !== undefined) limits.max_cost = v.limits_max_cost
      if (v.limits_max_tool_calls !== undefined) limits.max_tool_calls = v.limits_max_tool_calls
      if (v.limits_max_runtime_ms !== undefined) limits.max_runtime_ms = v.limits_max_runtime_ms
      if (v.limits_max_steps_per_turn !== undefined) limits.max_steps_per_turn = v.limits_max_steps_per_turn
      if (Object.keys(limits).length) args.limits = limits
      if (v.isolated === true) args.isolated = true
      return args
    },
  }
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
      input("member_id", "Member ID for Claude or Codex", true),
      input("role", "Role", true),
      input("instructions", "Role instructions", true),
    ],
    args: setupRequest,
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
        { title: "Provider settings", key: "p", local: "providerSettings" },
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
    case "Chat":
      return runtimeActions(scope)
    case "Providers":
      return [
        ...providerActions(data.providers, row?.value.provider),
        { title: "Refresh", key: "r", local: "refresh" },
        { title: "Keyboard help", key: "?", local: "help" },
        { title: "Open Network", target: "Network" },
      ]
    case "Network":
      const options = networkActions(data.network, row)
      if (!data.network || data.network.section === "Setup")
        options.push({ title: "Provider settings", key: "p", local: "providerSettings" })
      return options
  }
}

export function actions(scope: Scope): Action[] {
  const selected = operations(scope)
  if (scope.selection.view === "Network" || scope.selection.view === "Providers") return selected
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
  // Runtime actions are offered in every view; outside Chat they have no shortcut key
  // so they never shadow a view's own keys.
  const runtime =
    scope.selection.view === "Chat"
      ? []
      : runtimeActions(scope)
          .filter(
            (a) =>
              a.local !== "toggle_panel" && stateOf(scope.data, a.command ?? "runtime_state").state === "supported",
          )
          .map(({ key: _key, ...action }) => action)
  return [
    ...active,
    ...runtime,
    { title: "Refresh", key: "r", local: "refresh" },
    { title: "Keyboard help", key: "?", local: "help" },
    { title: "Open Network · shared across projects", target: "Network" },
    ...(scope.selection.view === "Settings"
      ? []
      : [{ title: "Provider settings · shared across projects", target: "Providers" as const }]),
    ...views.filter((view) => view !== scope.selection.view).map((target) => ({ title: "Go to " + target, target })),
  ]
}
