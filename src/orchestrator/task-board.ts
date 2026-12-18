/** Bounded projections for operator and member views. Full records stay in the task
 * journal. A cursor cannot be applied to a changed projection. */
import { createHash, createHmac } from "node:crypto"
import {
  HISTORY_BYTES,
  MAX_TRANSITION_HISTORY,
  ownershipConflictPositions,
  type indexTaskConstraints,
  type TaskRecord,
} from "./tasks.js"
import type { OrchestrationEvent } from "./state.js"
import type { ApiResult } from "./api.js"

export interface BoardTask extends TaskRecord {
  assignment_withdrawn?: boolean
  dependency_blockers: string[]
  ownership_conflicts: string[]
  ownership_conflict_count?: number
}
const conflictLimit = 8
export type BoardConflicts = { ownership_conflicts: string[]; ownership_conflict_count: number }

/** Retain one overlap set at a time, even with thousands of overlapping claims.
 * Positions always refer to the full snapshot. Hidden owners still count. */
export function boardConflictPreviews(
  tasks: readonly TaskRecord[],
  visible: readonly TaskRecord[],
  index: ReturnType<typeof indexTaskConstraints>,
) {
  const allowed = tasks === visible ? undefined : new Set(visible.map((t) => t.task_id))
  const positions: number[] = []
  for (const [i, task] of tasks.entries()) if (!allowed || allowed.has(task.task_id)) positions.push(i)
  // Sort positions, not copies of potentially large claim strings. Identical
  // claim lists can share one lookup regardless of their owners' states.
  function compare(a: number, b: number) {
    const x = tasks[a]!.ownership,
      y = tasks[b]!.ownership
    if (x.length !== y.length) return x.length - y.length
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i]! < y[i]! ? -1 : 1
    return 0
  }
  positions.sort(compare)
  const result = new Map<string, BoardConflicts>()
  for (let i = 0; i < positions.length;) {
    const start = positions[i]!
    const matches = ownershipConflictPositions(tasks[start]!.ownership, index)
    // Prefix, parent and exact matches arrive in path order. Keep the first
    // visible positions in task order, plus one in case the row owns itself.
    const first: number[] = []
    for (const p of matches) {
      if (first.length > conflictLimit && p > first[conflictLimit]!) continue
      if (allowed && !allowed.has(tasks[p]!.task_id)) continue
      let slot = first.length
      while (slot > 0 && p < first[slot - 1]!) slot--
      first.splice(slot, 0, p)
      if (first.length > conflictLimit + 1) first.pop()
    }
    do {
      const p = positions[i++]!
      const ids: string[] = []
      for (const match of first) {
        if (match !== p) ids.push(tasks[match]!.task_id)
        if (ids.length === conflictLimit) break
      }
      result.set(tasks[p]!.task_id, {
        ownership_conflicts: ids,
        ownership_conflict_count: matches.size - (matches.has(p) ? 1 : 0),
      })
    } while (i < positions.length && compare(start, positions[i]!) === 0)
  }
  return result
}
const shorten = (s: string, n: number) => (s.length <= n ? s : s.slice(0, n).replace(/[\uD800-\uDBFF]$/, "") + "…")
const label = (s: string) => shorten(s, 256)
const bad = (message: string): ApiResult => ({ ok: false, message, code: "invalid_input" })

interface McpBoardOptions {
  binding: string
  member: boolean
  clean: (value: string) => string
}

export function taskBoardPage(tasks: BoardTask[], args: Record<string, unknown>, mcp?: McpBoardOptions): ApiResult {
  const { offset = 0, query = "", snapshot } = args
  if (
    typeof offset !== "number" ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    typeof query !== "string" ||
    query.length > 256 ||
    (offset > 0 && typeof snapshot !== "string")
  )
    return bad("Use a valid task board cursor and up to 256 search characters.")
  const term = query.trim().toLowerCase()
  const index = createHash("sha256").update(JSON.stringify([term, tasks.length]))
  // Authorize and filter before this call. A cursor protects continuity only.
  // Operator boards keep their stable whole-board fingerprint across pages.
  if (mcp) index.update(mcp.binding)
  const visible = mcp?.member ? new Set(tasks.map((t) => t.task_id)) : undefined
  // Scrub complete labels before shortening them. Keep counts even when a
  // related task is outside this member's view.
  const clean = mcp?.clean ?? ((value: string) => value)
  const preview = (value: string) => label(clean(value))
  const references = (ids: string[]) => (visible ? ids.filter((id) => visible.has(id)) : mcp ? ids.map(clean) : ids)
  function conflicts(ids: string[]) {
    if (!visible) return ids.slice(0, conflictLimit)
    const known = []
    for (const id of ids) {
      if (visible.has(id)) known.push(id)
      if (known.length === conflictLimit) break
    }
    return known
  }
  let bytes = 0
  const rows = []
  const isMatch = (s: string | null | undefined) => !!s && s.toLowerCase().includes(term)
  for (const [i, t] of tasks.entries()) {
    const matches =
      !term ||
      [
        t.title,
        t.task_id,
        t.channel,
        t.agent_id,
        t.owner,
        t.scope,
        t.blocker,
        t.workflow?.name,
        t.execution_state,
        t.body,
      ].some(isMatch) ||
      t.ownership.some(isMatch) ||
      t.acceptance_criteria.some(isMatch) ||
      t.artifacts.some(isMatch)
    let workflow = t.workflow
    if (mcp && workflow) {
      const { workflow_id, template, index, count, name } = workflow
      workflow = { workflow_id, template, index, count, name: clean(name) }
    }
    const row = {
      task_id: t.task_id,
      revision: t.revision,
      title: preview(t.title),
      matches,
      owner: t.owner && clean(t.owner),
      agent_id: t.agent_id && clean(t.agent_id),
      channel: clean(t.channel),
      channel_id: t.channel_id && clean(t.channel_id),
      execution_state: t.execution_state,
      delivery_state: t.delivery_state,
      assignment_withdrawn: t.assignment_withdrawn,
      dispatch_state: t.dispatch_state,
      updated_at: t.updated_at,
      assigned_at: t.assigned_at,
      blocker: t.blocker && preview(t.blocker),
      dependencies: references(t.dependencies),
      dependency_blockers: references(t.dependency_blockers),
      ...(mcp
        ? { dependency_count: t.dependencies.length, dependency_blocker_count: t.dependency_blockers.length }
        : {}),
      ownership_conflicts: conflicts(t.ownership_conflicts),
      conflict_count: t.ownership_conflict_count ?? t.ownership_conflicts.length,
      ownership: t.ownership.slice(0, 3).map(preview),
      ownership_count: t.ownership.length,
      criteria_count: t.acceptance_criteria.length,
      evidence_count: t.evidence.length,
      review_rounds: t.review_rounds,
      review_outcome: t.review?.outcome,
      workflow,
      schedule: t.schedule
        ? { priority: t.schedule.priority, requires_confirmation: t.schedule.requires_confirmation }
        : undefined,
    }
    if (mcp) index.update(JSON.stringify(t.recipient_endpoint ?? null))
    const wire = JSON.stringify(row)
    index.update(wire)
    if (i < offset || i !== offset + rows.length || (mcp && rows.length >= 100)) continue
    const size = Buffer.byteLength(wire) + 1
    if (bytes + size > 1_500_000) continue
    rows.push(row)
    bytes += size
  }
  const fingerprint = index.digest("hex")
  const cursor = (position: number) =>
    mcp
      ? createHash("sha256")
          .update(JSON.stringify([fingerprint, position]))
          .digest("hex")
      : fingerprint
  if (snapshot !== undefined && (snapshot !== cursor(offset) || (mcp && offset >= tasks.length)))
    return { ok: false, code: "snapshot_changed", message: "Tasks changed during the read. Refresh the board." }
  if (offset > tasks.length || (!rows.length && offset < tasks.length))
    return bad("Task board page unavailable. Inspect the task journal.")
  const end = offset + rows.length
  return {
    ok: true,
    message: "ok",
    data: { tasks: rows, total: tasks.length, next_offset: end < tasks.length ? end : null, snapshot: cursor(end) },
  }
}

/** Select complete transitions before rendering and applying the byte cursor.
 * Each page is chronological. Start with the newest page so current decisions
 * stay visible even when an older journal exceeds the interactive read limit. */
export function taskHistoryWindow(
  task: TaskRecord,
  args: Record<string, unknown>,
  projectDir: string,
  ownerToken: string,
) {
  const invalid = () => ({
    ok: false as const,
    code: "invalid_input",
    message:
      "Start with history_offset=0. Continue with history_offset and history_snapshot from the preceding history page.",
  })
  const offset = args.history_offset
  const expected = args.history_snapshot
  const history = task.history ?? []
  const total = history.length
  if (
    typeof offset !== "number" ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset >= MAX_TRANSITION_HISTORY ||
    (offset === 0 ? expected !== undefined : typeof expected !== "string" || !/^[a-f0-9]{64}$/.test(expected))
  )
    return invalid()

  // The window cursor covers retained records outside the returned page too.
  // Use a project-specific keyed digest so a cursor cannot disclose a plain
  // hash of a masked proof. It confers no permission to read a task.
  const digest = createHmac("sha256", ownerToken)
    .update("opencomms-task-history-v1\0")
    .update(JSON.stringify([projectDir, task.task_id, task.revision, task.history_omitted ?? 0, total]))
  const boundaries = [0]
  let used = 0
  for (let i = 0; i < total; i++) {
    const raw = JSON.stringify(history[total - 1 - i])
    const size = Buffer.byteLength(raw)
    if (size > HISTORY_BYTES)
      return {
        ok: false as const,
        code: "response_unavailable",
        message:
          "One task transition exceeds the history page limit. Preserve a private orchestrator backup and inspect it offline.",
      }
    if (used + size > HISTORY_BYTES) {
      boundaries.push(i)
      used = 0
    }
    used += size
    digest.update("\n").update(raw)
  }
  const snapshot = digest.digest("hex")
  if (expected !== undefined && expected !== snapshot)
    return {
      ok: false as const,
      code: "snapshot_changed",
      message: "Task history changed. Start again at history_offset=0.",
    }
  const index = boundaries.indexOf(offset)
  if (index < 0) return invalid()
  const next_offset = boundaries[index + 1] ?? null
  return {
    ok: true as const,
    history: history.slice(total - (next_offset ?? total), total - offset),
    page: { offset, next_offset, total, snapshot },
  }
}

/** Never include a second full transcript with a task, or transfer raw event
 * descriptions that could include sensitive provider output. */
export function taskActivity(task: TaskRecord, events: OrchestrationEvent[]) {
  const retained = events.filter((e) => e.task_id === task.task_id)
  return {
    events: retained.slice(-100).map((e) => ({ seq: e.seq, at: e.at, type: label(e.type), agent_id: e.agent_id })),
    omitted_events: Math.max(retained.length - 100, 0),
  }
}

// The native host caps each UTF-8 JSON line at four million bytes. Paginate
// the already redacted projection, so a page boundary cannot split a secret
// before it is filtered. Hash every byte to prevent mixing revisions.
const DETAIL_CHUNK = 1_800_000
const INLINE_BYTES = 2_500_000

/** Operator detail uses the data hash for its existing byte cursor. A
 * member-scoped record additionally binds the next offset to the caller. */
export function taskDetailPage(result: ApiResult, args: Record<string, unknown>, binding?: string): ApiResult {
  if (!result.ok || !result.data) return result
  const wire = Buffer.from(JSON.stringify(result.data))
  const { offset = 0, snapshot } = args
  if (
    typeof offset !== "number" ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    (!binding && offset >= wire.length) ||
    offset % DETAIL_CHUNK !== 0 ||
    (offset !== 0 && typeof snapshot !== "string")
  )
    return bad("Invalid task detail cursor. Reopen this task.")
  if (wire.length <= INLINE_BYTES && offset === 0 && snapshot === undefined) return result
  const fingerprint = createHash("sha256").update(wire).digest("hex")
  const cursor = (position: number) => (binding ? taskPageCursor(binding, fingerprint, position) : fingerprint)
  if ((snapshot !== undefined && snapshot !== cursor(offset)) || offset >= wire.length)
    return { ok: false, code: "snapshot_changed", message: "Task changed during the read. Reopen the latest revision." }
  const end = Math.min(wire.length, offset + DETAIL_CHUNK)
  return {
    ...result,
    data: {
      fragment: wire.subarray(offset, end).toString("base64"),
      snapshot: cursor(end),
      ...(binding ? { sha256: fingerprint } : {}),
      offset,
      next_offset: end < wire.length ? end : null,
      total: wire.length,
    },
  }
}

/** Scope is checked again on every read. Cursors only ensure continuity. */
export function taskPageCursor(binding: string, fingerprint: string, position: number) {
  return createHash("sha256")
    .update(JSON.stringify([binding, fingerprint, position]))
    .digest("hex")
}

/** A successful write must not look like a transport failure just because
 * its accumulated evidence no longer fits in a single response. */
export function taskReceipt(result: ApiResult): ApiResult {
  if (!result.ok || !result.data || Buffer.byteLength(JSON.stringify(result)) <= INLINE_BYTES) return result
  const data = result.data as {
    task?: TaskRecord
    task_id?: string
    tasks?: TaskRecord[]
    replayed?: boolean
    workflow_id?: string
    request_id?: string
    resolution?: "restored" | "confirmed_queued" | TaskRecord["dispatch_resolution"]
    dispatch_id?: string
    reassignment?: { request_id: string }
  }
  const summary = (t: TaskRecord) => ({
    task_id: t.task_id,
    revision: t.revision,
    execution_state: t.execution_state,
    agent_id: t.agent_id,
    delivery_state: t.delivery_state,
    dispatch_state: t.dispatch_state,
  })
  return {
    ...result,
    data: {
      truncated: true,
      task_id: data.task_id ?? data.task?.task_id,
      task: data.task && summary(data.task),
      tasks: Array.isArray(data.tasks) ? data.tasks.map(summary) : undefined,
      request_id: data.request_id,
      workflow_id: data.workflow_id,
      replayed: data.replayed,
      ...(data.dispatch_id
        ? { dispatch_id: data.dispatch_id, resolution: data.resolution }
        : data.resolution
          ? { resolution: data.resolution, handoff_request_id: data.reassignment?.request_id }
          : {}),
    },
  }
}
