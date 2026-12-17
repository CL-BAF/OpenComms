import type { BridgeCommand } from "../orchestrator/bridge.js"
import { MAX_ORCHESTRATOR_EVENTS } from "../orchestrator/state.js"
import type { Call, Fields } from "./backend.js"
import { clean } from "./text.js"
import { readBoard } from "./task-pages.js"
import { recoveryPage, recoveryPageSize, unresolved } from "./recovery.js"

export const views = [
  "Overview",
  "Agents",
  "Channels",
  "Tasks",
  "Workflows",
  "Context",
  "Integrations",
  "Activity",
  "Settings",
] as const
export type View = (typeof views)[number]
export type Selection = {
  view: View
  timeline?: string
  channelId?: string
  archived?: boolean
  search: string
  /** History uses opaque message IDs. Context uses offsets into journal order. */
  pages?: Array<string | number>
}
export type Snapshot = Partial<Record<BridgeCommand, Fields>> & { issues: string[] }

export function object(value: unknown): Fields {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Fields) : {}
}
export function entries(value: unknown): Fields[] {
  return Array.isArray(value) ? value.filter((row) => row && typeof row === "object" && !Array.isArray(row)) : []
}
export function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((s): s is string => typeof s === "string") : []
}
export function text(value: unknown, fallback = "unknown"): string {
  return clean(value).trim() || fallback
}
export function date(value: unknown, fallback = "unknown"): string {
  if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > 8.64e15) return fallback
  return new Date(value).toISOString().slice(0, 19).replace("T", " ") + " UTC"
}
export function operationFeedback(response: { message: string }): string[] {
  const recovery = object(object(response).error).recovery
  return [
    clean(response.message),
    ...(typeof recovery === "string" && recovery.trim() ? ["Recovery · " + clean(recovery)] : []),
  ]
}
export function stateOf(data: Snapshot, cmd: BridgeCommand) {
  return object(object(data.capabilities?.actions)[cmd])
}

/** Only offer cursors returned for the current query. A stale read may still
 * navigate back towards the latest page without reusing the failed cursor. */
export function pageInfo(selection: Selection, data: Snapshot) {
  if (!selection.timeline && selection.view !== "Context") return
  const result = selection.timeline ? data.messages_list : data.context_list
  const pages = selection.pages ?? []
  const total = typeof result?.total === "number" ? result.total : undefined
  const cursor = selection.timeline ? result?.next_before_id : result?.next_offset
  const next = selection.timeline
    ? typeof cursor === "string" && cursor
      ? cursor
      : undefined
    : typeof cursor === "number" && Number.isSafeInteger(cursor) && cursor > Number(pages.at(-1) ?? 0)
      ? cursor
      : undefined
  const older = next !== undefined && total !== undefined && pages.length < total && !pages.includes(next)
  if (!older && !pages.length) return
  return { number: pages.length + 1, total, next: older ? next : undefined }
}

/** Bound the amount of work per refresh. Request details and transcripts only for the active view. */
export async function snapshot(call: Call, selection: Selection) {
  const { view, timeline, search } = selection
  const result: Snapshot = { issues: [] }
  const read = async (cmd: BridgeCommand, args: Fields = {}) => {
    const response =
      cmd === "tasks_list" ? await readBoard(call, view === "Tasks" ? search : "") : await call(cmd, args)
    if (!response.ok) {
      result.issues.push(cmd + " · " + operationFeedback(response).join(" · "))
      return {}
    }
    return object(response.data)
  }
  result.capabilities = await read("capabilities")
  const cursor = selection.pages?.at(-1)
  if (timeline === unresolved) {
    if (stateOf(result, "messages_list").state !== "supported") {
      result.issues.push("Recovery list unavailable. Check the selected project and coordinator.")
      return result
    }
    const page = recoveryPage(
      await read("messages_list", {
        channel: unresolved,
        limit: recoveryPageSize,
        ...(typeof cursor === "string" ? { before_id: cursor } : {}),
      }),
      selection.pages,
    )
    if (page) result.messages_list = page
    else if (!result.issues.length) result.issues.push("Incomplete recovery page. Refresh before deciding.")
    return result
  }
  const wanted = (...list: View[]) => list.includes(view)
  if (wanted("Overview", "Agents", "Channels", "Tasks", "Settings", "Workflows"))
    result.sessions_list = await read("sessions_list")
  if (wanted("Overview", "Agents", "Tasks")) result.agents_list = await read("agents_list")
  if (wanted("Overview", "Agents", "Tasks")) result.tasks_list = await read("tasks_list")
  if (wanted("Overview", "Settings", "Activity")) result.diagnostic_export = await read("diagnostic_export")
  if (wanted("Overview", "Activity")) {
    const events: Fields[] = []
    let since = 0
    for (let i = 0; i < Math.ceil(MAX_ORCHESTRATOR_EVENTS / 100); i++) {
      const page = await read("events_list", { since })
      const items = entries(page.events)
      events.push(...items)
      if (items.length < 100 || typeof page.cursor !== "number" || page.cursor <= since) break
      since = page.cursor
    }
    result.events_list = { events }
  }
  if (wanted("Workflows", "Tasks", "Overview", "Agents")) result.scheduler_status = await read("scheduler_status")
  if (wanted("Workflows")) result.workflows_list = await read("workflows_list")
  if (wanted("Integrations")) result.integrations_overview = await read("integrations_overview")
  if (wanted("Settings")) result.workspace_state = await read("workspace_state")
  if (wanted("Context"))
    result.context_list = await read("context_list", {
      ...(search ? { query: search } : {}),
      ...(typeof cursor === "number" ? { offset: cursor } : {}),
    })
  if (timeline)
    result.messages_list = await read("messages_list", {
      channel: selection.archived ? selection.channelId : timeline,
      ...(selection.channelId ? { channel_id: selection.channelId } : {}),
      limit: 500,
      ...(typeof cursor === "string" ? { before_id: cursor } : {}),
      ...(search ? { search } : {}),
    })
  return result
}

export function selectedDetail(view: View, record: Fields, data: Snapshot) {
  if (view === "Channels" && record.name && !record.archived)
    return { cmd: "session_detail" as const, args: { name: record.name } }
  if (view === "Agents" && record.channel && record.session_id) {
    const selected = entries(data.sessions_list?.live).some((c) => c.name === record.channel)
    if (selected) return { cmd: "session_detail" as const, args: { name: record.channel } }
  }
  return null
}

export function linkedRows(data: Snapshot) {
  const managed = entries(data.agents_list?.agents)
  return entries(data.sessions_list?.live).flatMap((channel) =>
    entries(channel.agents)
      .filter(
        (member) =>
          member.operating_mode !== "managed" &&
          !managed.some(
            (agent) => agent.member_id && member.session_id === agent.member_id && member.host === agent.host,
          ),
      )
      .map((member): Fields => ({ ...member, channel: channel.name })),
  )
}

/** Track host status as recorded. A roster row by itself is not proof of contact. */
export function taskSummary(tasks: Fields[]) {
  const count = (status: string) => tasks.filter((task) => task.execution_state === status).length
  return `${count("running")} running  ${count("ready")} ready  ${count("blocked")} blocked  ${count("review")} in review`
}
