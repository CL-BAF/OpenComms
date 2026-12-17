/** Read the same revisioned operator projections as the browser and desktop.
 * Never render or authorize changes from a partially fetched snapshot. */
import { createHash } from "node:crypto"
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

function checkedDetail(data: unknown, selected: Fields): ApiResult {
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
  return { ok: true, message: "ok", data }
}

export async function readTask(call: Call, selected: Fields): Promise<ApiResult> {
  const pieces: Buffer[] = []
  let offset = 0,
    total = 0,
    snapshot = ""
  for (;;) {
    const response = await call("task_get", {
      view: "detail",
      task_id: selected.task_id,
      ...(offset ? { offset, snapshot } : {}),
    })
    if (!response.ok) return response
    const page = response.data
    if (!record(page)) return incomplete()
    if (!offset && page.task) return checkedDetail(page, selected)
    if (
      !digest(page.snapshot) ||
      typeof page.total !== "number" ||
      !Number.isSafeInteger(page.total) ||
      page.total < 1 ||
      page.total > 32 * 1024 * 1024 ||
      page.offset !== offset ||
      typeof page.fragment !== "string" ||
      !page.fragment ||
      page.fragment.length > 3_000_000 ||
      pieces.length >= 32 ||
      (offset && (snapshot !== page.snapshot || total !== page.total))
    )
      return incomplete()
    snapshot = page.snapshot
    total = page.total
    const bytes = Buffer.from(page.fragment, "base64")
    if (!bytes.length || bytes.toString("base64") !== page.fragment) return incomplete()
    offset += bytes.length
    if (offset > total || page.next_offset !== (offset === total ? null : offset)) return incomplete()
    pieces.push(bytes)
    if (offset === total) {
      const wire = Buffer.concat(pieces, total)
      if (createHash("sha256").update(wire).digest("hex") !== snapshot) return incomplete()
      try {
        return checkedDetail(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(wire)), selected)
      } catch {
        return incomplete()
      }
    }
  }
}
