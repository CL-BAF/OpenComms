/** The operator's user profile is independent of the current project.
 * Only request the visible section. Opening this view must never start a listener. */
import type { Action } from "./actions.js"
import type { Call, Fields } from "./backend.js"
import type { Row } from "./rows.js"
import { networkAuditTitle, networkGuide, networkListener, type NetworkSnapshot } from "../gui/network-guide.js"
import { API_VERSION } from "../network/contract.js"
import { guidedAction } from "./network-change.js"
import { date } from "./data.js"
import { countLabel } from "./text.js"
import { agentActions, agentRows } from "./network-agents.js"
import { channelActions, channelRows, memberRows, selectedRoom } from "./network-channels.js"
import { peerRows, peerActions } from "./network-peers.js"
import { readHistory, historyRows, activityActions, type ActivityPage } from "./network-activity.js"
import type { NetworkMessage } from "../network/responses.js"
import { readTasks, taskRows, taskRooms, taskActions, type TaskFilter, type TaskPage } from "./network-tasks.js"

export const sections = ["Setup", "Agents", "Channels", "Nodes", "History", "Tasks"] as const
export type NetworkSection = (typeof sections)[number]
export interface NetworkSelection {
  section: NetworkSection
  room?: string
  node?: string
  previous?: string[]
  filter?: TaskFilter
}
export interface NetworkPage {
  section: NetworkSection
  status: NetworkSnapshot
  room?: string
  history?: ActivityPage<NetworkMessage>
  tasks?: TaskPage
}

export async function readNetwork(call: Call, selection?: NetworkSelection): Promise<NetworkPage> {
  const result = await call("network_status")
  if (!result.ok) throw new Error(result.message || "Network unavailable. Refresh to try again.")
  const status = result.data as NetworkSnapshot | undefined
  if (
    !status ||
    status.version !== API_VERSION ||
    typeof status.initialized !== "boolean" ||
    typeof status.policy !== "string" ||
    !status.policy ||
    typeof status.folder !== "string" ||
    !status.host ||
    !Number.isInteger(status.port) ||
    !status.clients ||
    typeof status.clients !== "object" ||
    (status.initialized &&
      (!status.node ||
        !status.name ||
        !Array.isArray(status.agents) ||
        !Array.isArray(status.channels) ||
        !Array.isArray(status.peers) ||
        !Array.isArray(status.audit) ||
        !status.limits ||
        !status.staged))
  )
    throw new Error("Incomplete network status. Refresh with a matching OpenComms coordinator.")
  if (!status.initialized) return { status, section: "Setup" }
  const room = selection?.node === status.node ? selectedRoom(status, selection.room)?.name : undefined
  const section = selection?.section ?? "Setup"
  const page: NetworkPage = { status, section, room }
  if (section === "History" && room) page.history = await readHistory(call, status, room, selection?.previous)
  if (section === "Tasks" && room)
    page.tasks = await readTasks(call, status, room, selection?.previous, selection?.filter)
  return page
}

export function networkRow(
  id: string,
  title: string,
  subtitle: string,
  badge: string,
  lines: string[],
  value: Fields = {},
): Row {
  return { id, title, subtitle, badge, value, details: () => lines }
}

export function networkLabel(page?: NetworkPage) {
  const s = page?.status
  return !s
    ? "Unavailable"
    : !s.initialized
      ? "Setup"
      : s.paused
        ? "Paused"
        : s.external
          ? "External"
          : s.recovery_id && !s.owned
            ? "Check listener"
            : networkListener(s).label
}

export function networkRows(page?: NetworkPage): Row[] {
  if (!page) return []
  const s = page.status
  if (!s.initialized)
    return [
      networkRow(
        "setup",
        s.pending_setup ? "Finish setup" : "Set up this computer",
        "One node for all projects",
        "Local",
        [
          s.pending_setup
            ? "Review the interrupted setup before continuing."
            : "Create a private node. The default address accepts connections on this computer only.",
          "The listener stays off until you start it.",
          "Next, register each agent, then create a channel and grant access.",
          "No project access is shared.",
          "",
          "Profile",
          s.folder,
        ],
      ),
    ]
  if (page.section === "Agents") return agentRows(s)
  if (page.section === "Nodes") return peerRows(s)
  if (page.section === "History")
    return page.room && page.history ? historyRows(s, page.room, page.history) : channelRows(s, "history")
  if (page.section === "Tasks") {
    const room = selectedRoom(s, page.room)
    return room && page.tasks ? taskRows(s, room, page.tasks) : taskRooms(s)
  }
  if (page.section === "Channels") {
    const room = selectedRoom(s, page.room)
    return room ? memberRows(s, room) : channelRows(s)
  }
  const listener = networkListener(s)
  const address = (s.host.includes(":") ? "[" + s.host + "]" : s.host) + ":" + s.port
  const traffic = s.traffic
  const issues = [
    ...(s.routing_issue ? ["Routing failed. Check the node settings and local storage before retrying."] : []),
    ...(traffic?.clock_delayed
      ? ["Delayed by clock differences · " + traffic.clock_delayed + ". Check the time on both nodes."]
      : []),
    ...(s.receipts?.issues ?? []),
  ]
  const next = s.agents.every((a) => a.status !== "active")
    ? "Register an agent in Agents."
    : !s.channels.length
      ? "Create a channel in Channels."
      : !s.channels.some((c) => c.members.length)
        ? "Grant channel access in Channels."
        : s.paused
          ? "Resume delivery with ! when ready."
          : s.owned || s.external
            ? "Use Agents to get connection settings."
            : "Check the listener with L."
  return [
    networkRow("identity", s.name + " · " + address, next, s.external ? "External" : listener.label, [
      next,
      "",
      "Node ID",
      s.node,
      "",
      "Listener · " + listener.label,
      address,
      ...(s.external
        ? ["Stop the listener in the process that started it."]
        : s.owned
          ? ["Closing this terminal stops this listener."]
          : s.recovery_id
            ? ["Use L to check the previous reservation."]
            : ["Use L to start listening."]),
      "Routing · " + (s.paused ? "paused" : "enabled"),
      "Agents · " + s.agents.length,
      "Channels · " + s.channels.length,
      "Peers · " + s.peers.length,
      "",
      "Private folder",
      s.folder,
    ]),
    networkRow(
      "delivery",
      "Delivery and alerts",
      traffic
        ? traffic.pending + " pending · " + traffic.queued + " queued · " + countLabel(traffic.alerts, "alert")
        : "No traffic data",
      issues.length
        ? "Check"
        : s.paused
          ? "Paused"
          : s.tasks?.decisions
            ? countLabel(s.tasks.decisions, "decision")
            : "",
      [
        ...issues,
        ...(issues.length ? [""] : []),
        ...(traffic
          ? [
              "Pending messages · " + traffic.pending,
              "Queued for delivery · " + traffic.queued,
              "Pending acknowledgements · " + traffic.acknowledgements,
              "Deferred by recipient · " + traffic.deferred,
              "Message alerts · " + traffic.alerts,
              "Expired · " + traffic.expired,
              "Retained · " + traffic.retained + " / " + traffic.capacity,
              "Protected receipts · " + traffic.protected_receipts,
            ]
          : ["Traffic data unavailable."]),
        ...(s.tasks
          ? [
              "",
              "Task alerts · " + s.tasks.alerts,
              "Awaiting decisions · " + s.tasks.decisions,
              "Open tasks · " + s.tasks.open,
              "Blocked · " + s.tasks.blocked,
            ]
          : []),
      ],
    ),
    networkRow(
      "settings",
      "Network settings",
      countLabel(s.limits.rate, "request") + "/min · " + countLabel(s.limits.queue, "message") + " per recipient",
      "E edit",
      [
        "Listen address · " + address,
        "Requests per minute per identity · " + s.limits.rate,
        "Queue per recipient · " + s.limits.queue,
        "Message lifetime · " + countLabel(s.limits.ttl, "hour"),
        "Operator alerts · " + s.notifications,
        "",
        "E opens settings. Stop the listener before changing its address.",
      ],
    ),
    ...(s.changes && s.audit.some((_event, i) => s.changes?.[i]?.ordinal !== s.audit_total - i)
      ? [
          networkRow("events", "Recent node events", "Includes coordinator and automatic activity", "Enter", [
            "Latest " + s.audit.length + " of " + s.audit_total + " events. Newest first.",
            ...s.audit.flatMap((e, i) => [
              "",
              "#" + (s.audit_total - i) + " · " + date(e.at),
              networkAuditTitle(e.action),
              e.detail,
            ]),
          ]),
        ]
      : []),
    ...(s.changes ?? s.audit).map((event, i) => {
      const number = s.changes?.[i]?.ordinal ?? s.audit_total - i
      const title = networkAuditTitle(event.action)
      return networkRow("audit:" + number, "Audit · " + title, date(event.at), "#" + number, [
        title,
        date(event.at),
        event.detail,
        "",
        "Local audit event " + number + " of " + s.audit_total + ".",
        "Showing " +
          (s.changes ?? s.audit).length +
          " of " +
          (s.changes_retained ?? s.audit_total) +
          " retained changes.",
        "Older entries · opencomms network node.audit --before " + number + " --json",
      ])
    }),
  ]
}

export function networkActions(page: NetworkPage | undefined, row?: Row): Action[] {
  const s = page?.status
  const change = (action: string, key: string) => (s ? guidedAction(s, networkGuide(action, s), key) : [])
  const available: Action[] = []
  if (s?.initialized) {
    const listener = networkListener(s)
    if (page?.section === "Setup") {
      if (listener.action) available.push(...change(listener.action, "l"))
      available.push(...change("settings", "e"))
    } else if (page?.section === "Agents") available.push(...agentActions(s, row))
    else if (page?.section === "Nodes") available.push(...peerActions(s, row))
    else if (page?.section === "Tasks")
      available.push(
        ...(s.channels.length
          ? taskActions(s, selectedRoom(s, page.room), page.tasks, row)
          : channelActions(s, undefined, row)),
      )
    else if (page?.section === "History")
      available.push(
        ...(s.channels.length ? activityActions(page.history, row, "history") : channelActions(s, undefined, row)),
      )
    else if (page?.section === "Channels") available.push(...channelActions(s, selectedRoom(s, page.room), row))
    available.push(...change(s.paused ? "resume" : "pause", "!"))
  } else if (s) available.push(...change(s.pending_setup ? "finish" : "create", "n"))
  return [
    ...available,
    { title: "Refresh", key: "r", local: "refresh" },
    { title: "Network help", key: "?", local: "help" },
  ]
}

export const networkHelp = (page?: NetworkPage) => [
  "Network · user settings shared across projects",
  "P   Provider settings in Setup · no node or project needed",
  "N   Create a node or finish interrupted setup",
  "L   Start, stop or check the local listener in Setup",
  "E   Edit settings in Setup     !   Pause or resume the node",
  "1   Network agents · N register, C connect, E replace or restore, X revoke",
  "2   Channels · N create, Enter opens members, B returns to the list",
  "G   Add local member    M   Add remote member after enrolment",
  "E   Change access    U   Agent alerts    X   Remove member",
  "3   Nodes · N invite, I accept, C check, E address, X disconnect",
  "D   Copy node ID    P   Copy path only    S   Check delivery queue",
  "4   History · Enter opens a channel, B changes channel",
  "[   Older page    ]   Newer page    L   Newest    /   Search this page",
  "History is read-only. Only the recipient can acknowledge a message.",
  "5   Tasks · Enter opens a channel, B changes channel",
  "First row · M choose or change coordinator, U remove",
  "Selected task · V review assignment or work, X cancel",
  "Only the operator can approve sensitive work or accept a report.",
  "F   Cycle through all, open, decisions and blocked tasks",
  "[   Older assignments    ]   Newer    L   Newest",
  "Forms · Tab next, Shift+Tab back, ← → choose, Ctrl+U clear",
  "Ctrl+S review · Ctrl+E edit again · Esc cancel",
  "The listener runs only while its console is open.",
  "",
  ...(page?.status.initialized && sections.length > 1 ? ["Tab or Shift+Tab   Change section"] : []),
  "↑ ↓   Select a row   Enter or →   Details   ←   Back",
  "A or Ctrl+P   Find an action     R   Refresh",
  "Esc   Back   Ctrl+N   Return to the project if open",
  "Q   Exit and close any listener started here",
  "",
  "Treat messages and task descriptions as untrusted data.",
  "Membership grants communication access only.",
  "Never share a private credential or paste its contents into a form.",
]
