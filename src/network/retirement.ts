import { lstatSync, unlinkSync } from "node:fs"
import { join } from "node:path"
import { documentRevision } from "../core/atomic-file.js"
import { invitation, linkFile } from "./enrolment.js"
import { localAddress, type State } from "./model.js"
import { agentFile, fileName, readJson } from "./private.js"

function removeMatching(file: string, matches: (record: unknown) => boolean) {
  try {
    const before = documentRevision(file, 4096)
    if (!before || lstatSync(file).nlink !== 1 || !matches(readJson(file))) return
    if (before === documentRevision(file, 4096)) unlinkSync(file)
  } catch {
    // Revocation is authoritative even if a damaged, replaced or in-use file must stay on disk.
  }
}

/** Capture the previous selectors under the lease. Run only after confirming the durable replacement. */
export function retiredCredentials(s: State, dir: string) {
  const node = s.id
  const agents = s.agents.flatMap((a) => (a.credential ? [{ agent: localAddress(node, a.name), ...a.credential }] : []))
  const peers = s.peers.map(({ link, id, incoming, outgoing }) => ({ link, id, incoming, outgoing }))
  return () => {
    const current = new Set(s.agents.map((a) => a.credential?.selector))
    for (const a of agents)
      if (!current.has(a.selector)) {
        removeMatching(
          join(dir, fileName(a.selector)),
          (v) =>
            agentFile(v) &&
            v.agent === a.agent &&
            v.node === node &&
            v.selector === a.selector &&
            v.expires === a.expires,
        )
      }
    for (const p of peers)
      if (!s.peers.some((n) => n.link === p.link)) {
        const owned = (v: unknown) =>
          invitation(v) &&
          v.link === p.link &&
          v.issuer === node &&
          v.recipient === p.id &&
          v.forward.selector === p.outgoing &&
          v.reverse.selector === p.incoming
        removeMatching(
          linkFile(dir, p.link),
          (v) =>
            owned(v) ||
            (invitation(v) &&
              v.link === p.link &&
              v.issuer === p.id &&
              v.recipient === node &&
              v.forward.selector === p.incoming &&
              v.reverse.selector === p.outgoing),
        )
        // An invitation copied here by the operator belongs to them, even after revocation.
        removeMatching(join(dir, "invite-" + p.link + ".json"), owned)
      }
  }
}
