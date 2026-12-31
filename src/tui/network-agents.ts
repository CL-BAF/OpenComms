/** Local registrations are visible to the operator. Peers discover only authorized channel members. */
import { networkGuide, type SetupReady } from "../gui/network-guide.js"
import type { Row } from "./rows.js"
import type { Action } from "./actions.js"
import { guidedAction } from "./network-change.js"
import { date } from "./data.js"
import { countLabel, hiddenPath, readablePath } from "./text.js"

export const agentRowId = (address: string) => "agent:" + address

export function agentRows(s: SetupReady): Row[] {
  if (!s.agents.length)
    return [
      {
        id: "agents",
        title: "Register your first agent",
        badge: "N add",
        subtitle: "One private connection per identity",
        value: {},
        details: () => [
          "Press N to choose a name and optional capabilities.",
          "Register each agent separately. An agent keeps its address across sessions and projects.",
          "",
          "Choose which channels it may use. A registration alone grants no access.",
          "Keep all connection files private.",
        ],
      },
    ]
  const grants = new Map<string, string[]>()
  for (const c of s.channels)
    for (const m of c.members) {
      const lines = grants.get(m.member) ?? []
      lines.push(
        c.name + " · " + m.access + " · alerts " + m.notifications + (c.master === m.member ? " · coordinator" : ""),
      )
      grants.set(m.member, lines)
    }
  return s.agents.map((agent) => {
    const rights = grants.get(agent.address) ?? []
    const count = countLabel(rights.length, "channel")
    const active = agent.status === "active"
    const badge = active ? agent.presence : agent.status
    const caps = agent.capabilities.join(", ")
    return {
      id: agentRowId(agent.address),
      title: agent.name,
      subtitle: count + (caps ? " · " + caps : ""),
      badge,
      value: { agent: agent.name },
      details: () => [
        "Agent address",
        agent.address,
        "",
        "Credential · " + agent.status,
        ...(agent.expires ? [(active ? "Expires · " : "Expired · ") + date(agent.expires)] : []),
        "Presence · " + agent.presence,
        ...(agent.status === "revoked" ? [] : ["Capabilities · " + (caps || "None declared")]),
        "",
        ...(active
          ? [
              readablePath(s.folder) ? "C shows connection settings." : hiddenPath,
              "E replaces the credential. X revokes access.",
            ]
          : [
              agent.status === "expired"
                ? "E renews this identity and keeps its grants."
                : "E restores this address with no channel grants.",
            ]),
        "",
        count,
        ...(rights.length ? rights : ["No channel access."]),
      ],
    }
  })
}

export function agentActions(s: SetupReady, row?: Row): Action[] {
  const add = guidedAction(s, networkGuide("register", s), "n")
  const agent = s.agents.find((a) => agentRowId(a.address) === row?.id)
  if (!agent) return add
  return [
    ...(agent.status === "active"
      ? [
          {
            title: readablePath(s.folder) ? "Connect agent" : "Connection path hidden",
            key: "c",
            local: "connect" as const,
          },
        ]
      : []),
    ...add,
    ...guidedAction(s, networkGuide("rotate", s, agent.name), "e"),
    ...guidedAction(s, networkGuide("revoke", s, agent.name), "x"),
  ]
}
