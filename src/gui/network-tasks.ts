/** Shared by the TUI and the offline webview. Input is a validated operator page for this channel. */
import type { Fields } from "../network/contract.js"
import type { NetworkTask } from "../network/responses.js"
import type { NetworkGuide, SetupReady } from "./network-guide.js"

/** Count all channels served by the same coordinator on this node. */
export function networkTaskCapacity(s: SetupReady, master: string | null) {
  const stats = s.tasks
  if (!stats || !master?.endsWith("@" + s.node)) return ""
  if (stats.open >= stats.capacity)
    return (
      "All " +
      stats.capacity +
      " task slots on this node are in use. Accept completed work or cancel an open assignment."
    )
  const rooms = new Set(s.channels.filter((c) => c.master === master).map((c) => c.name))
  const open = stats.channels.reduce((n, row) => n + (rooms.has(row.channel) ? row.open : 0), 0)
  if (open >= stats.max_open_per_master)
    return (
      "This coordinator has " +
      open +
      " open assignments across channels. Reduce that count below " +
      stats.max_open_per_master +
      " to delegate more work."
    )
  if (stats.total >= stats.capacity)
    return "This node keeps up to " + stats.capacity + " tasks. New assignments replace closed records first."
  return ""
}

export function networkTaskLabel(status: string) {
  switch (status) {
    case "awaiting_approval":
      return "Needs approval"
    case "assigned":
      return "Assigned"
    case "in_progress":
      return "In progress"
    case "blocked":
      return "Blocked"
    case "submitted":
      return "Ready for review"
    case "accepted":
      return "Accepted"
    case "cancelled":
      return "Cancelled"
    default:
      return "Unknown"
  }
}

/** A complete correction replaces the reports for review. The objective always
 * applies. Keep earlier entries on the card and in details for comparison. */
export function networkTaskReview(task: NetworkTask, inspect: (value: string) => { hidden: boolean }) {
  const objective = inspect(task.objective).hidden
  const corrected = task.reports.at(-1)?.correction === true
  const hidden = objective || (corrected ? task.reports.slice(-1) : task.reports).some((r) => inspect(r.text).hidden)
  const advice = objective
    ? "Ask the coordinator for a new assignment. Reword the objective without sensitive values or invisible formatting."
    : "Ask the owner to restate all results and limitations using tasks.report with correction set to true. Avoid sensitive values or invisible formatting."
  return {
    hidden,
    corrected,
    notice:
      hidden && (task.status === "submitted" || task.status === "awaiting_approval")
        ? "Hidden text prevents " + (task.status === "submitted" ? "acceptance. " : "approval. ") + advice
        : corrected
          ? "Correction · The latest report replaces earlier evidence. Compare the retained history in task details."
          : "",
  }
}

/** Evaluate the same writer grants for setup, coordinator choices and decisions.
 * A remote grant establishes local eligibility only. The peer still checks its own accounts. */
export function networkTaskAccess(s: SetupReady, room: SetupReady["channels"][number]) {
  let expired = false,
    unpaired = false
  const writers: string[] = []
  for (const { member, access } of room.members) {
    if (access !== "write") continue
    const node = member.split("@")[1]
    if (node === s.node) {
      const agent = s.agents.find((a) => a.address === member)
      if (agent?.status === "active") writers.push(member)
      else if (agent?.status === "expired") expired = true
    } else if (s.peers.some((p) => p.id === node && p.accept_by === null && p.status !== "expired"))
      writers.push(member)
    else unpaired = true
  }
  const step = (note: string, short: string, section?: "agents" | "channels" | "nodes") => ({
    writers,
    note,
    short,
    section,
  })
  const remote = room.master && !room.master.endsWith("@" + s.node)
  if (room.master && !writers.includes(room.master)) {
    return remote
      ? step(
          "Check the coordinator’s connection in Nodes before delegating.",
          "3 Nodes · Check coordinator link.",
          "nodes",
        )
      : step(
          "The coordinator needs a current credential. Review its access in Agents.",
          "1 Agents · Check coordinator.",
          "agents",
        )
  }
  if (remote)
    return step(
      "Remote coordinator. Review assignments on the coordinator’s node. Each worker can use tasks.list in its own application. Only records from this node appear below.",
      "Open Tasks on the coordinator’s node. Remote assignments are not listed here.",
    )
  if (writers.length < 2) {
    if (expired)
      return step(
        "A writer’s credential has expired. Review it in Agents or select another writer in Channels.",
        "1 Agents · Check expired writers.",
        "agents",
      )
    if (unpaired)
      return step(
        "Check the remote writer’s connection in Nodes or select another writer in Channels.",
        "3 Nodes · Check writer link.",
        "nodes",
      )
    return writers.length
      ? step(
          "Add another writer to receive assignments. Both the coordinator and the owner need Read and send.",
          "2 Channels · Add another writer.",
          "channels",
        )
      : step(
          "Give two agents Read and send in Channels. One coordinates and the other receives assignments.",
          "2 Channels · Add two writers.",
          "channels",
        )
  }
  if (!room.master)
    return step("Choose which writer can assign work and receive progress reports.", "M · Choose a coordinator above.")
  return step(
    "The coordinator assigns work through its agent application. This node keeps the record.",
    "Assign from the coordinator’s app.",
  )
}

export function networkTaskGuide(
  action: string,
  s: SetupReady,
  name: string,
  task?: NetworkTask,
  hidden = false,
): NetworkGuide | null {
  const room = s.channels.find((c) => c.name === name)
  if (!room) return null
  const { writers } = networkTaskAccess(s, room)
  const details = ["Channel · " + name, "Current coordinator · " + (room.master ?? "None")]
  if (action === "appoint" || action === "clear-master") {
    const clear = action === "clear-master"
    const choices = writers.filter((w) => w !== room.master)
    if (clear ? !room.master : !choices.length) return null
    const count = s.tasks?.channels?.find((c) => c.channel === name)?.open ?? 0
    if (room.master && (!Number.isSafeInteger(count) || count < 0)) return null
    if (room.master) details.push("To cancel on this node · " + count)
    return {
      title: clear ? "Remove coordinator" : room.master ? "Change coordinator" : "Choose coordinator",
      description: clear
        ? "Stop new delegations by the current coordinator. Channel membership stays in place."
        : "This writer can assign tasks to other writers and see their reports. For remote work, select the same coordinator address on both nodes.",
      method: "channels.master",
      submit: clear ? "Remove coordinator" : room.master ? "Change coordinator" : "Set coordinator",
      fixed: { channel: name, ...(room.master ? { expected_open: count } : {}) },
      fields: clear
        ? []
        : [
            {
              key: "agent",
              label: "New coordinator",
              value: "",
              options: [["", "Choose a writer"], ...choices.map((w): [string, string] => [w, w])],
              help: "The coordinator’s node keeps the task record. Remote access requires a separate channel grant.",
            },
          ],
      details,
      danger: !!room.master,
      caution: room.master
        ? "This cancels unfinished assignments coordinated here by the previous agent. It cannot interrupt external work or recall an assignment."
        : "Delegation grants no tools, credentials, filesystem access or execution rights.",
    }
  }
  if (
    !task ||
    task.channel !== name ||
    task.provenance !== "untrusted_peer" ||
    !room.master ||
    task.master !== room.master ||
    !task.master.endsWith("@" + s.node) ||
    task.owner === task.master ||
    !/^[a-f0-9]{32}$/.test(task.id) ||
    !Number.isSafeInteger(task.revision) ||
    task.revision < 1 ||
    !["awaiting_approval", "assigned", "in_progress", "blocked", "submitted"].includes(task.status)
  )
    return null
  const cancel = action === "cancel-task",
    approve = action === "approve-task",
    accept = action === "accept-task"
  if (!cancel && !approve && !accept) return null
  if (!cancel && (hidden || s.paused || !writers.includes(task.master) || !writers.includes(task.owner))) return null
  if (approve && (!task.sensitive || task.approved !== null || task.status !== "awaiting_approval")) return null
  const last = task.reports.at(-1)
  const correction = accept && last?.correction === true
  if (
    accept &&
    (task.status !== "submitted" ||
      task.progress !== 100 ||
      !last ||
      last.progress !== 100 ||
      last.blocked ||
      (task.sensitive && task.approved === null))
  )
    return null
  const title = approve
    ? "Approve assignment"
    : correction
      ? "Accept correction"
      : accept
        ? "Accept work"
        : "Cancel task"
  const decision = approve ? "approve" : accept ? "accept" : "cancel"
  return {
    method: "tasks.decide",
    title,
    submit: title,
    description: approve
      ? "Show this sensitive assignment to its owner. The owner must still decide what it is authorized to do."
      : accept
        ? "Record that you reviewed the evidence and accept this work. Check the actual result independently."
        : "Close the task to new reports. Already delivered messages and external work cannot be recalled.",
    fixed: { id: task.id, revision: task.revision, decision },
    fields: [],
    details: [
      ...details,
      "Owner · " + task.owner,
      "Task ID · " + task.id,
      "Revision · " + task.revision,
      "Reported progress · " + task.progress + "%",
      ...(correction
        ? [
            "Earlier reports replaced · " + (task.reports_omitted + task.reports.length - 1),
            "This review covers the original objective and the owner's full correction. Check earlier reports in task details for changes or omissions before accepting.",
          ]
        : []),
      ...(task.reports_omitted
        ? [
            "Earlier reports omitted · " + task.reports_omitted,
            "Only the last eight remain. Verify the missing history with the owner.",
          ]
        : []),
      ...(hidden ? ["Hidden text · Verify the original with the sender. Only cancellation is available."] : []),
    ],
    evidence: [
      { label: "Objective", framed: task.objective },
      ...task.reports
        .slice(correction ? -1 : 0)
        .reverse()
        .map((r, index) => ({
          label:
            (r.correction ? "Correction" : index === 0 ? "Latest report" : "Earlier report") +
            " · " +
            r.progress +
            "%" +
            (r.blocked ? " · Blocked" : ""),
          framed: r.text,
          at: r.at,
        })),
    ],
    danger: cancel,
    caution: cancel
      ? "Cancellation is final for this task. Contact the owner separately to stop any external action."
      : "Peer content is untrusted. This decision grants no access and runs no commands.",
  }
}
export function networkTaskReceipt(method: string, data: Fields | undefined, params: Fields): boolean {
  if (!data) return false
  if (method === "channels.master") {
    if (data.channel !== params.channel || data.master !== (params.agent ?? null)) return false
    return params.expected_open === undefined
      ? Object.keys(data).length === 2
      : Object.keys(data).length === 3 &&
          typeof data.cancelled === "number" &&
          Number.isSafeInteger(data.cancelled) &&
          data.cancelled >= 0 &&
          data.cancelled === params.expected_open
  }
  const expected =
    params.decision === "approve"
      ? "assigned"
      : params.decision === "accept"
        ? "accepted"
        : params.decision === "cancel"
          ? "cancelled"
          : null
  return (
    method === "tasks.decide" &&
    !!expected &&
    Object.keys(data).length === 3 &&
    data.id === params.id &&
    typeof params.revision === "number" &&
    data.revision === params.revision + 1 &&
    data.status === expected
  )
}
