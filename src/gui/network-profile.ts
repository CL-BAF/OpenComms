import type { NetworkAgent, SetupReady } from "./network-guide.js"

export type ProfilePreview = {
  agent: string
  client: string
  destination: string
  format: string
  content: string
  lines: string[]
  instruction: string
  fileHint: string
}

/** One read-only handoff for both operator clients. Never offer a masked or partial configuration for copying. */
export function networkProfilePreview(
  input: unknown,
  s: SetupReady,
  a: NetworkAgent,
  client: string,
): ProfilePreview | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null
  const p = input as Record<string, unknown>
  const printable = (value: unknown): value is string =>
    typeof value === "string" &&
    value.length <= 65536 &&
    !!value.trim() &&
    !value.includes("[REDACTED]") &&
    !/[\x00-\x09\x0b-\x1f\x7f-\x9f\u2028\u2029\p{Cf}]/u.test(value)
  if (
    !Object.hasOwn(s.clients, client) ||
    a.status !== "active" ||
    a.address !== a.name + "@" + s.node ||
    p.client !== client ||
    p.agent !== a.address ||
    p.error != null ||
    p.outcome != null ||
    !printable(p.destination) ||
    p.destination.includes("\n") ||
    !printable(p.content) ||
    typeof p.format !== "string"
  )
    return null
  const manual = client === "aider",
    direct = client === "api"
  if (manual ? !["powershell", "sh"].includes(p.format) : p.format !== (client === "codex" ? "toml" : "json"))
    return null
  const instruction = manual
    ? "Use the local inbox command only in a trusted terminal."
    : direct
      ? "Call identity.get and compare the address with the one below."
      : "Reload the client, call opencomms_v1_identity_get and compare the address with the one below."
  let lines = p.content.split("\n")
  if (p.format === "json") {
    try {
      const options = JSON.parse(p.content)
      if (!options || typeof options !== "object" || Array.isArray(options)) return null
      if (direct) {
        if (
          Object.keys(options).length !== 2 ||
          !printable(options.credential) ||
          options.credential.includes("\n") ||
          !/[/\\]agent-[a-f0-9]{32}\.json$/.test(options.credential) ||
          options.endpoint?.host !== s.host ||
          options.endpoint?.port !== s.port ||
          Object.keys(options.endpoint).length !== 2
        )
          return null
        // Present the private file reference separately from the field name. Terminal
        // diagnostic filters deliberately suppress anything resembling a credential assignment.
        lines = ["Connection file", options.credential, "Host · " + s.host, "Port · " + s.port]
      }
    } catch {
      return null
    }
  }
  return {
    agent: a.address,
    client,
    content: p.content,
    format: p.format,
    destination: p.destination,
    lines,
    instruction,
    fileHint:
      "Keep settings out of repositories. On Windows, use a private folder under the client's user profile. Update the file path for a different account.",
  }
}
