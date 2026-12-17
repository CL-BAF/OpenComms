/** Read the same revisioned operator projections as the browser and desktop.
 * Never render or authorize changes from a partially fetched snapshot. */
import { readOperatorDetail, validHistoryWindow } from "../orchestrator/task-detail-reader.js"
import type { ApiResult } from "../orchestrator/api.js"
import { MAX_RETAINED_TASKS } from "../orchestrator/tasks.js"
import type { Call, Fields } from "./backend.js"

const digest = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)
const record = (v: unknown): v is Fields => !!v && typeof v === "object" && !Array.isArray(v)
const incomplete = (): ApiResult => ({ ok: false, message: "Incomplete task snapshot. Refresh before acting." })
const stale = (): ApiResult => ({
  ok: false,
  code: "snapshot_changed",
  message: "The selected task changed. Refresh and review the latest revision.",
})

async function board(call: Call, query: string): Promise<ApiResult> {
  const tasks: Fields[] = []
  const seen = new Set<string>()
  let snapshot: string | undefined
  let total: number | undefined
  for (;;) {
    const response = await call("tasks_list", {
      view: "board",
      ...(query ? { query } : {}),
      ...(snapshot ? { snapshot, offset: tasks.length } : {}),
    })
    if (!response.ok) return response
    const page = response.data
    if (
      !record(page) ||
      !digest(page.snapshot) ||
      !Array.isArray(page.tasks) ||
      typeof page.total !== "number" ||
      !Number.isSafeInteger(page.total) ||
      page.total < 0 ||
      page.total > MAX_RETAINED_TASKS ||
      (snapshot !== undefined && (snapshot !== page.snapshot || total !== page.total))
    )
      return incomplete()
    snapshot = page.snapshot
    total = page.total
    if (tasks.length + page.tasks.length > total || (!page.tasks.length && total > 0)) return incomplete()
    for (const task of page.tasks) {
      if (
        !record(task) ||
        typeof task.task_id !== "string" ||
        !task.task_id ||
        seen.has(task.task_id) ||
        !Number.isSafeInteger(task.revision)
      )
        return incomplete()
      seen.add(task.task_id)
      tasks.push(task)
    }
    if (page.next_offset !== (tasks.length === total ? null : tasks.length)) return incomplete()
    if (page.next_offset === null) return { ...response, data: { tasks, snapshot, total } }
  }
}

export async function readBoard(call: Call, query = ""): Promise<ApiResult> {
  const result = await board(call, query)
  return result.code === "snapshot_changed" ? board(call, query) : result
}

export interface HistoryWindow {
  offset: number
  next_offset: number | null
  total: number
  snapshot: string
}

// Only consume a window after readTask has validated the whole projection.
export function historyRange(page: HistoryWindow) {
  const start = page.total - (page.next_offset ?? page.total) + 1
  const end = page.total - page.offset
  if (!page.total) return "0/0"
  return start === end ? `${start}/${page.total}` : `${start}–${end}/${page.total}`
}

export type HistoryRequest = Pick<HistoryWindow, "offset" | "total" | "snapshot"> & {
  omitted: number
  beforeRevision?: number
}

function checkedDetail(data: unknown, selected: Fields, request?: HistoryRequest): ApiResult {
  if (!record(data) || !record(data.task) || !Array.isArray(data.transitions) || typeof data.handoff !== "boolean")
    return incomplete()
  // Delivery can change without a new task revision.
  const task = data.task
  for (const key of [
    "task_id",
    "revision",
    "owner",
    "execution_state",
    "channel_id",
    "dispatch_state",
    "delivery_state",
  ]) {
    if (selected[key] !== task[key]) return stale()
  }
  // Older coordinators can still supply the initial unpaged detail. Never
  // accept an unpaged response as a continuation, including a reset to zero.
  if (request || Object.hasOwn(data, "history_page")) {
    if (
      request &&
      record(data.history_page) &&
      digest(data.history_page.snapshot) &&
      data.history_page.snapshot !== request.snapshot
    )
      return stale()
    if (!validHistoryWindow(data, request?.offset ?? 0, request?.snapshot)) return incomplete()
    const omitted = task.history_omitted === undefined ? 0 : task.history_omitted
    if (typeof omitted !== "number" || !Number.isSafeInteger(omitted) || omitted < 0 || omitted > Number(task.revision))
      return incomplete()
    if (request) {
      const page = data.history_page as HistoryWindow
      if (page.total !== request.total || omitted !== request.omitted) return stale()
      const last = (task.history as Array<{ revision: number }>).at(-1)
      if (request.beforeRevision !== undefined && (!last || last.revision >= request.beforeRevision))
        return incomplete()
    }
  }
  return { ok: true, message: "ok", data }
}

export async function readTask(
  call: Call,
  selected: Fields,
  epoch?: string,
  request?: HistoryRequest,
): Promise<ApiResult> {
  const input = {
    view: "detail",
    task_id: selected.task_id,
    history_offset: request?.offset ?? 0,
    ...(request?.offset ? { history_snapshot: request.snapshot } : {}),
    ...(epoch ? { __workspace_epoch: epoch } : {}),
  }
  const result = await readOperatorDetail((cursor) => call("task_get", { ...input, ...cursor }))
  return result.ok ? checkedDetail(result.data, selected, request) : result
}
