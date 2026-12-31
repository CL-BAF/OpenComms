/** Bind forms to the exact reviewed policy. The bridge rechecks it under the node's writer lock. */
import { networkReview, networkReceipt, type NetworkGuide, type NetworkSnapshot } from "../gui/network-guide.js"
import { networkPeerReceipt } from "../gui/network-peers.js"
import { networkTaskReceipt } from "../gui/network-tasks.js"
import { networkBody } from "../gui/network-activity.js"
import { PEER_FRAME } from "../network/framing.js"
import { OWNER_METHODS, type Fields } from "../network/contract.js"
import type { Call } from "./backend.js"
import type { Action } from "./actions.js"
import { clean } from "./text.js"
import { peerReview } from "./network-activity.js"

export type NetworkChange = { guide: NetworkGuide; status: NetworkSnapshot }

export function guidedAction(status: NetworkSnapshot, guide: NetworkGuide | null, key: string): Action[] {
  if (!guide) return []
  let word: Action["confirm"] = guide.caution && guide.method === "node.start" ? "authorize" : "yes"
  if (guide.method === "tasks.decide") {
    const decision = guide.fixed.decision
    if (decision !== "accept" && decision !== "approve" && decision !== "cancel") return []
    word = decision === "cancel" ? "cancel task" : decision
  }
  const fields = guide.fields.map((f) => ({
    name: f.key,
    label: f.label,
    initial: f.value,
    optional: f.optional,
    options: f.options?.map(([value]) => value),
    labels: f.options?.map(([, label]) => label),
    help: f.help ?? (f.example ? "Example · " + f.example : undefined),
  }))
  return [
    {
      title: guide.title,
      key,
      command: "network_action",
      network: { guide, status },
      fields,
      warning: guide.description,
      confirm: word,
    },
  ]
}

/** The same checklist as the GUI. A raw field may not carry terminal sequences or masked values. */
export function reviewNetwork(change: NetworkChange, values: string[]) {
  const { guide } = change
  if (
    guide.method === "tasks.decide" &&
    (!guide.evidence?.length || guide.evidence.some((item) => networkBody(item.framed, PEER_FRAME) === null))
  )
    return { error: "The task evidence could not be verified. Refresh and review it again.", key: "" }
  if (
    guide.method === "tasks.decide" &&
    guide.fixed.decision !== "cancel" &&
    guide.evidence?.some((item) => peerReview(item.framed).hidden)
  )
    return { error: "Hidden text. Ask for a new task without sensitive values or invisible formatting.", key: "" }
  const raw: Fields = {}
  for (const [i, field] of guide.fields.entries()) {
    const value = values[i] ?? ""
    if (clean(value) !== value || /[\x00-\x1f\x7f-\x9f]/.test(value))
      return { error: "Remove credentials or control characters from " + field.label + ".", key: field.key }
    raw[field.key] = value
  }
  return networkReview(guide, raw, OWNER_METHODS[guide.method])
}

function success(method: string, params: Fields, status: NetworkSnapshot) {
  switch (method) {
    case "node.init":
      return "Node created. L starts listening."
    case "node.start":
      return "Listening. Keep this window open."
    case "node.stop":
      return "Listener stopped. State saved."
    case "node.configure":
      return "Network settings saved."
    case "node.pause":
      return params.paused ? "Network paused. No new work." : "Network resumed."
    case "node.recover":
      return status.initialized ? "Reservation cleared. L to listen." : "Ready. Use L to start listening."
    case "node.sync":
      return "Queue checked. 4 for History."
    case "agents.register":
      return "Agent registered. 2 for Channels."
    case "agents.rotate":
      return "New credential. C for settings."
    case "agents.revoke":
      return "Credential and access revoked."
    case "channels.create":
      return "Channel created. Add a member."
    case "channels.master":
      if (typeof params.expected_open === "number" && params.expected_open >= 100)
        return (params.agent ? "Saved. " : "Removed. ") + params.expected_open + " tasks cancelled."
      return (
        (params.agent ? "Coordinator saved." : "Coordinator removed.") +
        (params.expected_open === undefined ? "" : " Cancelled " + params.expected_open + ".")
      )
    case "tasks.decide":
      return params.decision === "approve"
        ? "Approved. Access unchanged."
        : params.decision === "accept"
          ? "Work accepted."
          : "Cancelled. Check external work."
    case "permissions.grant":
      return params.access === "read" ? "Read-only access saved." : "Read and send access saved."
    case "permissions.revoke":
      return "Channel access removed."
    case "permissions.notify":
      return "Agent alerts saved."
    case "peers.invite":
      return "Invited. Enter for private path."
    case "peers.accept":
      return "Accepted. C checks connection."
    case "peers.configure":
      return "Address saved. C checks the link."
    case "peers.check":
      return "Connection check completed."
    case "peers.revoke":
      return "Peer and local grants removed."
    default:
      return "Network updated."
  }
}

type Result = { ok: true; message: string; data: Fields } | { ok: false; message: string; uncertain: boolean }
export async function submitNetwork(call: Call, change: NetworkChange, params: Fields): Promise<Result> {
  const { guide, status } = change
  const uncertain: Result = {
    ok: false,
    uncertain: true,
    message: "Result unconfirmed. Check the updated network before retrying.",
  }
  try {
    const result = await call("network_action", {
      method: guide.method,
      policy: status.policy,
      params: { ...params, confirm: true },
    })
    const receipt = result as unknown as Fields
    const data = result.data as Fields | undefined
    if (result.ok === false) {
      if (
        receipt.outcome === "uncertain" ||
        receipt.outcome === "unknown" ||
        data?.network_code === "uncertain" ||
        (typeof data?.network_code !== "string" && receipt.outcome !== "not_executed")
      )
        return uncertain
      return { ok: false, uncertain: false, message: clean(result.message) || "The node refused this change." }
    }
    if (
      result.ok !== true ||
      receipt.code != null ||
      receipt.error != null ||
      receipt.outcome != null ||
      !data ||
      !(status.initialized && guide.method.startsWith("peers.")
        ? networkPeerReceipt(guide.method, data, status, params)
        : guide.method === "tasks.decide" || guide.method === "channels.master"
          ? networkTaskReceipt(guide.method, data, params)
          : networkReceipt(guide.method, data, status, params))
    )
      return uncertain
    return { ok: true, message: success(guide.method, params, status), data }
  } catch {
    return uncertain
  }
}
