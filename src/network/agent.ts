import { accessFor, agentBySelector, availabilityOf, isCurrent } from "./access.js"
import { API_VERSION, isAgentMethod, NetworkError, operation, requireThat, type Fields } from "./contract.js"
import { acknowledge, expireMessages, history, inbox, send } from "./messages.js"
import { localAddress, nodeOf, type State } from "./model.js"
import { delegate, listTasks, reportTask, cancelTask } from "./tasks.js"

/**
 * Called with a principal established by the transport, never with a selector supplied as a request field.
 * Re-read the current account and grants inside the durable write even for an already authenticated socket.
 */
export function agentAction(s: State, selector: string, method: string, params: unknown, now: number): Fields {
  requireThat(isAgentMethod(method), "denied", "Unknown agent method.")
  const op = operation(method, params)
  const a = agentBySelector(s, selector, now)
  const me = localAddress(s.id, a.name)
  expireMessages(s, now)
  if (
    s.paused &&
    !["identity.get", "presence.set", "channels.list", "messages.history", "tasks.list", "tasks.cancel"].includes(
      method,
    )
  )
    throw new NetworkError("paused", "The operator has paused delivery.")
  switch (op.method) {
    case "identity.get":
      return {
        version: API_VERSION,
        node: s.id,
        agent: me,
        capabilities: a.capabilities,
        expires: a.credential!.expires,
        presence: availabilityOf(a, now),
        paused: s.paused,
      }
    case "channels.list":
      return {
        channels: s.channels.flatMap((c) => {
          const grant = c.grants.find((g) => g.member === me)
          return grant
            ? [{ channel: c.name, access: grant.access, notifications: grant.notifications, master: c.master }]
            : []
        }),
      }
    case "subscriptions.set": {
      const { grant } = accessFor(s, op.params.channel, me)
      grant.notifications = op.params.notifications
      return { channel: op.params.channel, notifications: grant.notifications }
    }
    case "presence.set":
      a.presence = op.params.status
      a.seen = now
      return { status: a.presence, valid_until: a.presence === "offline" ? now : now + 90000 }
    case "agents.discover": {
      const { channel } = accessFor(s, op.params.channel, me)
      return {
        channel: channel.name,
        agents: channel.grants.map((g) => {
          const member = s.agents.find((a) => localAddress(s.id, a.name) === g.member && isCurrent(a, now))
          return {
            address: g.member,
            access: g.access,
            master: channel.master === g.member,
            presence: member ? availabilityOf(member, now) : "offline",
            capabilities: member?.capabilities ?? [],
            ...(op.params.details ? { observed: !!member } : {}),
          }
        }),
      }
    }
    case "nodes.list": {
      const { channel } = accessFor(s, op.params.channel, me)
      return {
        nodes: [...new Set(channel.grants.map((g) => nodeOf(g.member)))].map((id) => ({
          id,
          local: id === s.id,
          available:
            id === s.id ||
            s.peers.some(
              (p) =>
                p.id === id &&
                !p.remote_paused &&
                p.expires > now &&
                p.failures === 0 &&
                p.last_contact > 0 &&
                now >= p.last_contact &&
                now - p.last_contact <= 90000,
            ),
        })),
      }
    }
    case "messages.send":
      return send(s, me, op.params, now)
    case "messages.inbox":
      return inbox(s, me, op.params)
    case "messages.history":
      return history(s, me, op.params)
    case "messages.ack":
      return acknowledge(s, me, op.params.id, now)
    case "tasks.list":
      return listTasks(s, op.params, me)
    case "tasks.delegate":
      return delegate(s, me, op.params, now)
    case "tasks.report":
      return reportTask(s, me, op.params, now)
    case "tasks.cancel":
      return cancelTask(s, me, op.params, now)
  }
}
