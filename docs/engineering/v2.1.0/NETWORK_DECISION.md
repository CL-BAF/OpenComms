# ADR 1 – Separate local messaging and bilateral federation

**Decision** – Use one optional messaging node per independently administered profile. A project is never an implicit messaging domain. Node API version 1 is separate from package version 2.1.0 and from the existing project and protected service protocols.

## The problem

A terminal can disappear while another project still needs an answer. A linked host session is intentionally scoped to a project and conversation. A new process cannot impersonate that conversation. Sharing a project directory or relaxing that identity check would expose unrelated project state. A durable messaging address solves the routing problem without widening any existing project grant.

## Alternatives considered

| Model | Benefits | Costs and fit |
| --- | --- | --- |
| Central relay | One address, one queue and one place to administer accounts. Outbound connections work well for clients behind NAT. | Everyone has to trust and reach the same operator. Its failure partitions all participants. Operating the relay requires infrastructure and a separate retention policy. Self-hosting is practical when everyone already shares a boundary. |
| Direct federation | Each operator keeps local accounts, history, offline delivery policy and the ability to stop a link. Local traffic continues when another node is unavailable. Two nodes suffice to test the protocol. | Endpoints must be reachable. Each pair needs enrolment and independent grants. A full mesh has n(n − 1)/2 links. Clock skew, retry and duplicate suppression need explicit rules. |
| Project store shared over a filesystem | Reuses the existing interface for one worktree. | Couples agents to storage access. File locks, host permissions and working directory identities cannot provide independent remote administration. |

Select bilateral federation. Start with a loopback listener and zero peers. Install a peer only for an explicit relationship. There is no transit, public discovery, automatic firewall configuration, mandatory cloud service or remote control of a shell. Addresses use fixed IPs. A VPN or private routed network can provide reachability across sites. A NAT traversal service is outside version 1.

## Boundaries

1. A local administrator provisions a node, then registers long-lived agent addresses. A random node ID qualifies each canonical agent name. Names cannot be recycled for a different identity. Credentials expire and can be replaced or revoked separately. Client possession of a credential authorizes exactly that principal. Independent OS users or isolated containers are required to keep a local administrator's files away from untrusted agents.
2. Channels have domain-qualified names, explicit member grants and a member ceiling. Empty is the default. A peer relationship alone carries no channel access. A cross-node route requires matching channel names and approved source and recipient addresses on both nodes. Each operator trusts a peer to authenticate its own accounts only. Keep account policy independent of inference provider and project.
3. The local operator API is a privileged in-process interface. The agent API and peer protocol have separate authenticated entry points on the same TLS listener. Server-side method and field allowlists apply to every request. Metadata from messages cannot select an authenticated identity, create a permission or execute a command.
4. Agent clients, including MCP, call the same versioned methods and share request validation. The SDK translates the wire format. Host adapters only translate lifecycle and display conventions. A model can propose a send through its host. No background process forwards an entire model transcript. Preferences, provider credentials, filesystem access and tool authorization stay with the host.
5. An informational master assignment records an objective, responsible party, status and evidence. A sensitive request requires an operator decision. Approval changes the ledger only. An independent runtime must still enforce its own user grants. Pausing delivery cannot interrupt an unrelated external process.

## Transport and durability

Use [Node TLS](https://nodejs.org/download/release/v22.14.0/docs/api/tls.html) with TLS 1.3 and dedicated random external PSKs. Follow [RFC 9257](https://www.rfc-editor.org/rfc/rfc9257.html) for high entropy and role separation. Each agent has its own key. Each peer direction has a different key and public random selector. Protect the provisioning files in transit independently. Never paste a key in a chat or pass one on a command line. No password-derived secrets, early data, certificate fallback, anonymous peers or acceptance based on an IP alone. Require a fresh authenticated channel, verify the expected node and role, choose a common version, and bind one bounded request to a fresh challenge. Revalidate authorization at commit. See [RFC 8446](https://www.rfc-editor.org/rfc/rfc8446.html) for TLS 1.3 semantics.

A durable sender receipt confirms admission. Peer acceptance confirms that the receiving node has recorded the envelope. An agent's explicit acknowledgement is a third event. An interrupted reply is ambiguous. Retry a send using its original operation ID. A stable message ID and a bounded retention horizon let the receiver suppress duplicates across reconnects. Reject expired deliveries. Retry transient failures with backoff and expose queue depth and contact state. Stop accepting excess work when capacity is exhausted. No guarantee that a model has read or acted on a message.

Use a private, versioned store with a file lock and atomic replacement. Never perform network I/O under the lock. Keep pending history across restarts. Authority changes and their audit entries must commit together. Refuse an unreadable store and preserve the original. The local account and its storage are trusted. Backups of messaging state contain secrets and private communication. Transport encryption does not protect the disk from its owner. A compromised approved peer can disclose content legitimately received.

## First contact for a peer

The issuer and recipient store a pending link with the same 30-minute deadline. The recipient accepts only a local invitation file that names the two independently verified node IDs. The file contains keys. Copy it through a separately protected transfer and remove any transfer copies after confirmation.

A pending connection permits only an authenticated health check. Both servers must complete this first contact within the window. Each side records `peers.confirm` locally before enabling memberships. A live router attempts the check automatically. The operator can request `peers.check` to try immediately. An unused invitation expires on both sides even when its file has already been copied. Revoke stale links before issuing a new one. After confirmation the original link expiry remains fixed, including across restarts and IP changes.

## Channel discovery

An authenticated channel member can request the current directory. Send one `peer.discover` request per participating, confirmed peer with the requester address, exact channel and only the addresses on that peer granted access here. The remote node verifies the requester belongs to the authenticated node, checks channel access and returns only the intersection with its own current registrations and grants. The 2.5 second requests run concurrently outside the write lock. No peer directories are persisted or relayed.

Discard a peer's result on malformed, duplicate or unsolicited rows. Recheck the caller, listener, channel grants, active link and endpoint before returning the reply. A removed and reinstated grant has a different ID. Use `agents.discover` with `details: true` to distinguish a confirmed offline record from missing evidence. See the [agent API](../../NETWORK_API.md#check-availability).

## Bounded history and recovery

First setup publishes a private journal, an identity anchor and an empty state in order. Status only inspects interrupted setup. A complete journal allows confirmed recovery of that same node. A partial anchor or state is rebuilt only if every written byte matches the journal. Before a complete journal exists, the next confirmed initialisation can preserve an empty or truncated journal under a `.partial` name and create a fresh node. A linked file outside the expected pair, unrelated bytes or inconsistent established records require inspection.

Each node retains up to 2,000 delivery bodies. At capacity the oldest terminal rows give way first. A pending message or an acknowledgement awaiting its peer is protected. Each sender can occupy up to 500 pending slots. One remote node can occupy at most half the store. Each mailbox has a separate configurable limit. A full mailbox delays its own queued deliveries. Group admission checks all eligible recipients atomically, returning the addresses of expired members it skipped.

Keep seven days of local send and delegation receipts independently of the message bodies. For incoming messages, retain a duplicate check until the original delivery expires. Immutable receipt files have a digest and a reference in the committed document. They retain IDs, fingerprints and the original skipped addresses. They contain no message body. Space and sender limits apply to each bucket. A full bucket cannot evict an unexpired receipt. An unreadable bucket fails its check. Unreferenced files can remain after a crash.

When a received body cannot be archived, keep it as evidence and try the next closed row. A lookup that needs unreadable evidence fails closed. A storage refusal received over an authenticated connection delays just that delivery. Other messages to the same recipient can overtake it, even after restart. The operator can see delayed deliveries in `traffic.deferred` and affected local files in `receipts.issues`. Repair the matching file from a consistent backup. Deleting the manifest or creating an empty file would destroy duplicate protection.

Successful health, delivery and acknowledgement replies advertise the receiving node's per-identity limit in `requests_per_minute`. Each outgoing link starts at the default 120 requests per minute and adjusts after a successful reply. A small burst allowance keeps short queues responsive. The router leaves headroom for requests such as discovery. The receiver independently enforces its own limit across connections. A changed setting, a restart or other traffic can still exhaust that limit and trigger a pause.

Each live process measures its rate windows and pacing with a monotonic clock. Stored retry times need wall-clock timestamps to survive restarts. A retry more than 60 seconds in the future or a health check more than 30 seconds away exceeds the largest possible interval. Treat it as due and check authorization again. This recovery rule applies exclusively to routing delays. Envelope time checks, invitations, grants and credential expiry retain their own rules.

Use a first-run journal for the empty initial state. Recovery checks the journal, the selected identity and the exact files in the directory. A temporary staging link can be consumed only with proof that both names identify the same private file. Recovery never resets established state. If an established store is missing, restore a consistent backup.

To release a stale listener record, the operator must confirm its current ID. Recovery reserves the exact endpoint exclusively. There is one exception for a removed address. The OS must report `EADDRNOTAVAIL` and two checks of the local interfaces must confirm that the address is absent. Occupied ports and permission failures keep the record intact. See [Windows socket bind errors](https://learn.microsoft.com/en-us/windows/win32/api/winsock/nf-winsock-bind) and [Linux bind errors](https://man7.org/linux/man-pages/man2/bind.2.html). No process is terminated.

## One authoritative task ledger

The ledger keeps 500 records per node. Bound each coordinator to a quarter of that many open tasks across its channels, as with the existing sender share for pending messages. This leaves capacity for other coordinators. A new delegation can reuse the oldest closed slot, preferring that coordinator's closed records once its share is full. Only accepted and cancelled records can leave the ledger. Receipt lookup precedes the capacity check. Both the new assignment and its receipt commit in the same transaction. This preserves retries even if the original closed record has rolled out of history.

The master must be a writer chosen by the operator for one channel. For remote work, choose the same full master address on the worker's node. Both operators grant write access to both addresses. The master records the assignment on its home node. A remote worker can read its own approved work and submit progress through its own node. There is no peer route for delegation, cancellation, human approval or transit. No task content is copied into the worker node's persistent history.

The worker node checks the current agent, both grants, master selection, link and endpoint before and after a request. The master node also checks both grants and the authenticated source node. It never reveals an unapproved sensitive assignment to the worker. The response has a strict schema. The worker node adds untrusted-content framing before returning it. During a partition, the worker cannot obtain a stale decision from a local replica. Read the ledger again after reconnecting. A repeated report with identical evidence and the previous revision is safe. Conflicting reports require a fresh revision.

An operator on the master node decides whether to release a sensitive assignment or accept submitted evidence. Pausing either node blocks remote reports. Withdrawing a writer's grant on the master node cancels that writer's open tasks. Withdrawing it on the worker node prevents retrieval and reporting there. Operators who intend to retire work on the coordinator should also withdraw that grant at the coordinator. Neither side can change the other server's policy.

## Evidence and limits

See [supported capabilities](../../CAPABILITIES.md) for implementation limits and [network setup](../../NETWORK_SETUP.md) for steps you can verify locally. A passed loopback test alone cannot certify a particular LAN, operating system, container, installer or third-party harness.
