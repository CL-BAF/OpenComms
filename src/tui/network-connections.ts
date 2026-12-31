import type { NetworkAgent, SetupReady } from "../gui/network-guide.js"
import { networkProfilePreview, type ProfilePreview } from "../gui/network-profile.js"
import type { Call } from "./backend.js"
import type { LocalClipboard } from "./network-clipboard.js"
import { clean, readablePath } from "./text.js"

/** Fetch exactly one approved agent profile. A displayed connection is never a durable copy or an authorization. */
export class ConnectionPicker {
  query = ""
  index = 0
  scroll = 0
  profile?: ProfilePreview
  constructor(
    readonly status: SetupReady,
    readonly agent: NetworkAgent,
  ) {}
  get choices() {
    const filter = this.query.trim().toLowerCase()
    return Object.entries(this.status.clients).filter(([id, label]) =>
      (id + " " + label).toLowerCase().includes(filter),
    )
  }
  get lines() {
    const p = this.profile
    return p
      ? [
          p.destination,
          p.fileHint,
          "",
          p.format.toUpperCase(),
          ...p.lines,
          "",
          p.instruction,
          p.agent,
          "",
          "To view unwrapped output in another terminal",
          "opencomms network profiles.export --agent " + this.agent.name + " --client " + p.client,
        ]
      : []
  }
  back() {
    this.profile = undefined
    this.scroll = 0
  }
  async load(call: Call, copy?: LocalClipboard): Promise<string> {
    const previous = this.profile
    const previousScroll = this.scroll
    const client = this.choices[this.index]?.[0]
    if (!client || !/^[a-z][a-z0-9_-]{0,31}$/.test(client) || (copy && previous?.client !== client))
      throw new Error("Select an application first.")
    this.back()
    let response
    try {
      response = await call("network_profile", { policy: this.status.policy, agent: this.agent.name, client })
    } catch {
      throw new Error("Unavailable. Esc to reopen agent.")
    }
    if (!response.ok) {
      if (response.code === "snapshot_changed") throw new Error("Changed. Esc then C to reopen.")
      throw new Error(clean(response.message) || "Unavailable. Esc to reopen agent.")
    }
    if (response.code != null || "error" in response || "outcome" in response)
      throw new Error("Unconfirmed. Esc to reopen agent.")
    const p = networkProfilePreview(response.data, this.status, this.agent, client)
    if (!p) throw new Error("Unverified. Esc then C to retry.")
    if (![p.destination, ...p.lines].every(readablePath)) throw new Error("Path hidden. Cannot copy safely.")
    this.profile = p
    if (!copy) return ""
    if (
      !previous ||
      previous.content !== p.content ||
      previous.format !== p.format ||
      previous.destination !== p.destination
    )
      throw new Error("Settings changed. Review again.")
    this.scroll = previousScroll
    let success = false
    try {
      success = await copy(p.content)
    } catch {
      /* A missing or unavailable OS clipboard does not change the node. */
    }
    if (!success) throw new Error("Clipboard unavailable. Press End.")
    return client === "aider" ? "Command copied. Nothing was run." : "Connection settings copied."
  }
}
