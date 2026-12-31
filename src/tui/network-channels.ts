import { networkChannelGuide, type SetupReady } from "../gui/network-guide.js"
import type { Fields } from "./backend.js"
import type { Row } from "./rows.js"
import type { Action } from "./actions.js"
import { date } from "./data.js"
import { guidedAction } from "./network-change.js"

export type Room = SetupReady["channels"][number]
export const channelRowId = (channel: string) => "channel:" + channel
export const memberRowId = (channel: string, member: string) => channelRowId(channel) + ":" + member
export const selectedRoom = (s: SetupReady, name?: string) => s.channels.find((c) => c.name === name)
const accessLabel = (access: string) => (access === "write" ? "Read and send" : "Read only")

/** Show an explicit channel selector before any content is requested. */
export function channelRows(s: SetupReady, description = "members"): Row[] {
  if (!s.channels.length)
    return [
      {
        id: "channels",
        title: "Create a private channel",
        subtitle: "N creates a channel such as studio/dev",
        badge: "N add",
        value: {},
        details: () => [
          "Each domain and channel has separate access.",
          "Choose who may read or write after creation.",
          "Both nodes must approve a remote conversation.",
        ],
      },
    ]
  return s.channels.map((c) => ({
    id: channelRowId(c.name),
    title: c.name,
    subtitle: "Enter for " + description + (c.master ? " · " + c.master.split("@")[0] + " coordinates" : ""),
    badge: c.members.length + " / " + c.limit,
    value: { room: c.name },
    details: () => [
      "Channel · " + c.name,
      "Members · " + c.members.length + " of " + c.limit,
      "Coordinator · " + (c.master || "Not assigned"),
      "",
      ...c.members.map((m) => m.member + " · " + accessLabel(m.access)),
      "",
      "Enter opens " + description + ".",
    ],
  }))
}

export function channelActions(s: SetupReady, room: Room | undefined, row?: Row): Action[] {
  const guide = (action: string, key: string, target = "") =>
    guidedAction(s, networkChannelGuide(action, s, room?.name, target), key)
  if (!room)
    return [
      ...(typeof row?.value.room === "string"
        ? [{ local: "openRoom" as const, title: "Manage members", key: "g" }]
        : []),
      ...guide("new-channel", "n"),
    ]
  const member = room.members.find((m) => memberRowId(room.name, m.member) === row?.id)
  const actions = [...guide("add-local", "g"), ...guide("add-remote", "m")]
  if (member)
    actions.push(
      ...guide("change-access", "e", member.member),
      ...guide("member-alerts", "u", member.member),
      ...guide("remove-member", "x", member.member),
    )
  actions.push({ local: "closeRoom", key: "b", title: "Channel list" })
  return actions
}

export function memberRows(s: SetupReady, c: Room): Row[] {
  const local = networkChannelGuide("add-local", s, c.name)
  const remote = networkChannelGuide("add-remote", s, c.name)
  const step = local ? "G adds a local agent." : "Press 1 to register a local agent."
  const addHints =
    c.members.length >= c.limit
      ? ["Member limit reached."]
      : [step, remote ? "M adds a remote address." : "Open Nodes with 3 to connect another computer."]
  if (!c.members.length) {
    return [
      {
        id: "empty:" + c.name,
        title: "No members in " + c.name,
        subtitle: step,
        badge: "0 / " + c.limit,
        value: {},
        details: () => [
          ...addHints,
          "New members start with read access. Choose Read and send for a writer.",
          "Membership gives no permission to use tools or files.",
          "Esc returns to the channel list.",
        ],
      },
    ]
  }
  const agents = new Map(s.agents.map((a) => [a.address, a]))
  return c.members.map((m) => {
    const agent = agents.get(m.member)
    const [name, node] = m.member.split("@")
    const lead = c.master === m.member
    const label = agent
      ? agent.status === "active"
        ? agent.presence
        : agent.status
      : "Remote node · " + (s.peers.find((p) => p.id === node)?.status ?? "unknown")
    const title = agent ? agent.name : name + "@" + node?.slice(0, 8)
    const rights = accessLabel(m.access)
    const value: Fields = { member: m.member }
    return {
      id: memberRowId(c.name, m.member),
      title: title + (lead ? " · coordinator" : ""),
      value,
      subtitle: label + (agent ? " · alerts " + m.notifications : " · " + m.member),
      badge: rights,
      details: () => [
        "Channel · " + c.name,
        "Address",
        m.member,
        "",
        "Access · " + rights,
        ...(lead ? ["Channel coordinator"] : []),
        "Member since · " + date(m.since),
        ...(agent
          ? ["Presence · " + label, "Message alerts · " + m.notifications, "U changes this agent’s alerts."]
          : [
              label,
              "Check presence with agents.discover as a channel member.",
              "The agent manages alerts on its home node.",
            ]),
        "",
        "E reviews access. X reviews removal.",
        ...addHints,
        "B returns to the channel list.",
      ],
    }
  })
}
