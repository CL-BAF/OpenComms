# Archived orchestration plan · September 2026

The [original plan and decision log at public commit `8a6d8de`](https://github.com/CL-BAF/OpenComms/blob/8a6d8de7bffab21059ab4d63cfd0838ac074e361/docs/OVERHAUL_PLAN.md) captured proposals made against v1.1.0. The earlier roster, file assignments and release directions have expired. Current implementation and verification are covered by the [architecture](ARCHITECTURE.md), [orchestrator design](orchestrator-design.md), [decision log](engineering/v1.6.0/DECISIONS.md) and [roadmap](engineering/v1.6.0/ROADMAP.md).

## Original engineering question

Could a coordinator manage explicitly authorised workers while keeping communication between existing user sessions intact? The plan proposed runtime adapters over the existing project channel engine, a shared operator API and a desktop shell. It treated machine pairing, remote execution and signed updates as separate research topics.

## Progress by original milestone

| Milestone | Earlier goal                                         | Where to check current behavior                                                                                              |
| --------- | ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| M0        | Establish host contracts and local test cases        | [Historical OpenCode experiment](spike-spawn-opencode.md) and [current verification boundaries](INTEGRATION_VERIFICATION.md) |
| M1        | Launch a local worker and join a channel             | [Managed and linked capabilities](CAPABILITIES.md)                                                                           |
| M2        | Supervise a worker and assign work with evidence     | [Tasks and review](TASK_EXECUTION.md)                                                                                        |
| M3        | Explore opt-in registration of other machines        | [Operator API](orchestrator-api.md). A registry entry grants no remote execution authority.                                  |
| M4        | Share project operations across desktop and terminal | [Interface comparison](gui-cli-parity.md) and [desktop packaging](../desktop/README.md)                                      |
| M5        | Harden handovers, limits, auditing and packaging     | [Verification ledger](engineering/v1.6.0/TEST_RESULTS.md) and [release checks](engineering/v1.6.0/RELEASE_CI.md)             |

## Decisions that shaped the implementation

- **Separate identities.** A managed runtime record, native host session, channel member and task have different lifetimes. The original OpenCode experiment suggested a dedicated managed record keyed separately from provider identity. A noninteractive resume starts a separate process and cannot establish collaboration with an existing interactive terminal.
- **Reuse the engine.** Store orchestrator data beside the channel journal and route handovers through that channel. The operator and a peer have distinct authorities. Keep owner decisions outside peer tools.
- **Keep platform details at the boundary.** The early desktop prototype used loopback HTTP. The current native shell uses matching offline assets and an adjacent coordinator over standard input and output. The browser continues to use loopback.
- **Test installation from outside the source tree.** Earlier Linux reports described a standalone executable depending on its working directory and an OpenCode installation that needed checkout files. That work prompted the standalone asset and working-directory tests. See the [Linux gap analysis](headless-linux-plan.md) and [installation review](engineering/v1.6.0/INSTALLATION_REVIEW.md).
- **Retain control over releases.** Early proposals discussed automatic update signatures and build targets. The native updater remains disabled. Historical tag plans do not grant permission to merge, upload or publish.

## Historical decision records

The original [milestones and Linux reports](https://github.com/CL-BAF/OpenComms/blob/8a6d8de7bffab21059ab4d63cfd0838ac074e361/docs/OVERHAUL_PLAN.md#L44-L63) and [September decisions](https://github.com/CL-BAF/OpenComms/blob/8a6d8de7bffab21059ab4d63cfd0838ac074e361/docs/OVERHAUL_PLAN.md#L89-L118) preserve the sequencing and unresolved tradeoffs. The research files under [research](research/) and [architecture decisions](adr/) describe the assumptions available then. Consult current runtime and release evidence before applying any proposal.

<details>
<summary>Original milestone criteria and planning notes</summary>

These dated proposals preserve the design discussions. The deployment, remote transport and update mechanisms described here were goals. Follow the current release and provider guides for supported operations.

### Original target architecture

```
Owner → GUI (Tauri desktop | loopback console | CLI/headless)
          │ (single Orchestrator API, see docs/orchestrator-api.md)
          ▼
      Orchestrator core (new, src/orchestrator/)
          │  Lead agent (built-in, runs as an agent runtime instance)
          ├── AgentRuntime abstraction (per-host adapters: opencode, claude-code, codex, …)
          ├── NodeRegistry (local node always present; remote nodes explicit opt-in)
          ├── Trust/permission gate (owner-approved machine list, per-node grants)
          └── State: .opencomms/ (orchestrator state beside channel state)
```

- **Local node** is implicit and always available; remote nodes are additive and require explicit owner approval per machine (trust gate).
- Lead is a special AgentRuntime instance with the built-in Lead role; it coordinates other agents, assigns tasks, verifies via Reviewer.
- The existing channel/messaging engine remains the transport; orchestration builds on top, not beside.

### Original milestones

- **M0 — Ground truth & spikes** (now): repo surveys, API contract v0, Tauri scaffold spike, same-machine spawn spike (OpenCode), Linux headless gap analysis, research batch-1, ADR stubs.
- **M1 — Same-machine agent spawn (vertical slice)**: `AgentRuntime` (opencode first) + orchestrator state + Lead "create agent" tool + spawn/stop/status + GUI "Team" view showing real spawned agents. Exit: owner creates a worker agent from the GUI/CLI and it joins a channel as a member. Needs Reviewer verification.
- **M2 — Supervision & tasking**: lifecycle (stop/restart/status), task assignment via channels, structured progress, stale/crash detection + restart policy.
- **M3 — Multi-node opt-in**: NodeRegistry, remote agent spawn behind explicit approval + pairing flow; every remote action gated; multi-machine never assumed.
- **M4 — Tauri GUI parity + headless CLI**: full parity across GUI surfaces (Sessions/Team/Nodes/Activity/Settings), CLI command parity, headless daemon mode for server Linux.
- **M5 — Hardening**: budgets, audit log, permissions UI, docs, release installers for Win+Linux.

### Original decision log

- 2026-09-11 (Lead): Orchestration state lives in `.opencomms/` beside channel state (single project-local data dir).
- 2026-09-11 (Lead): AgentRuntime is host-adapter-based; OpenCode is the first runtime target (only host installed on dev machine).
- 2026-09-11 (Lead): Tauri app owns no business logic; it consumes the Orchestrator API (contract v0 in docs/orchestrator-api.md). The loopback HTTP server remains for CLI/headless + console, and Tauri wraps it in M0 spike.
- 2026-09-11 (Lead): Remote nodes = explicit pairing + per-machine owner approval; never auto-discovered, never assumed.

### Selected research decisions from September 2026

- 2026-09-11 (Lead, ADR-0001): Node transport v1 = outbound-only WSS node→coordinator (Buildkite model); no mesh VPN dependency; bearer token over wss only (Codex --remote token rule as security floor); framing identical local vs remote. M3.
- 2026-09-11 (Lead, ADR-0003): Node pairing = short-lived credentials + auto-rotation (SPIFFE pattern) over either Noise-XX-pinned-keys or owner-rooted mTLS — exact mechanism decided at M3 planning; pairing-code UX (Tailscale/codex style) is the model. Private keys never leave the node.
- 2026-09-11 (Lead, ADR-0003): Secrets tiering: OS keyring first (DPAPI user-scope Win / libsecret Linux), encrypted-file fallback for headless (keyring absent), never plaintext; DPAPI non-interactive path only (prompt flow removed Feb 2027). (Researcher §6)
- 2026-09-11 (Lead, ADR-0005): Node daemon = outbound registration + heartbeat + job pull + output streaming (Buildkite-shaped); systemd Type=notify + watchdog on Linux; supervisor/worker split (daemon owns registration, agent workers resumable/killable); ephemeral/JIT node mode is a designed trust-tier option from M3. (Researcher §4)
- 2026-09-11 (Lead, ADR-0002): One git worktree per spawned agent (never share a checkout); stop preserves worktree, cleanup only after unpushed-commit check; `git worktree list --porcelain -z` for parsing. (Researcher §8)
- 2026-09-11 (Lead, ADR-0004): Tauri ships the Node coordinator as sidecar (per-triple externalBin, capability-scoped spawn); updater = static JSON + Ed25519-signed artifacts in CI, passive install on Windows; signing key custody = CI secret, never a dev-machine file. (Researcher §5)
- 2026-09-11 (Lead, contract v0.1): Trust/approve endpoints are unauthenticated-hostile on loopback (Reviewer flag accepted); owner-action mechanism required before M3; agent-facing tools must not reach approve/revoke.
- 2026-09-11 (Lead, ADR-0005): Linux packaging split approved — tarball (exe + systemd user unit + README + sha256) at M0/M1, `.deb` at M5 via dpkg-deb (no auto-enable of services, postinst prints instructions only). Per docs/headless-linux-plan.md §4.
- 2026-09-11 (Lead, ADR-0005): Headless daemon = `opencomms gui --server --no-open` is canonical; `opencomms serve` added in M4 as a thin alias (stable name for systemd units), NOT a separate binary/code path.
- 2026-09-11 (Lead, contract v0.1): CLI consumes the Orchestrator API over loopback HTTP only — `src/cli/**` never imports `src/orchestrator/**` directly (single protocol surface; keeps file ownership clean).
- 2026-09-11 (Lead, contract v0.2): CLI exit-code taxonomy adopted: 0 ok · 1 generic (conn-refused hints "is opencomms gui running?") · 2 CLI validation · 3 conflict 409 · 4 trust_denied 403 · 5 unknown 404 · 6 internal 500. Additive to existing 0/1. Authoritative mapping lives in the contract addendum.
- 2026-09-11 (Lead, ADR-0002, answers to Researcher open questions): (a) M1 spike uses ONE `opencode serve` instance with MULTIPLE sessions (shared server, per-agent session ids) — cheapest and matches the SDK model; per-agent isolation is revisited only if supervision/kill evidence demands it. (b) Orchestrator-chosen deterministic agent keys are adopted where the host supports them (Claude `--session-id`); opencode/codex session ids captured at create and persisted in the agent record — canonical key = OpenComms `agt_*` id, host session id is a tracked attribute, never the primary key. (c) Tauri sidecar spike = Frontend (already tasked).
- 2026-09-11 (Lead, M0 close-out, Backend sign-off): Backend M0 deliverables ACCEPTED — docs/orchestrator-design.md + spike PASS (3x reproduced). Managed-vs-user session question DECIDED: `agt_*` primary key + `managed` marker lives in orchestrator state ONLY; engine untouched (join keys on `ctx.sessionID` = captured host_session_id, spike-proven). Model pinning is now policy: orchestrator always pins a pre-verified model at spawn, never server defaults (spike: default model hard-failed, another hung silently); turn-waits are timeout-based. Status is event-driven (SSE), never GET /session/status (returns {} mid-turn). Engine §8 items routed to Lead integration: (1) operator-created channels keep sentinel project ids — VERIFIED engine already handles this correctly (joinChannel sentinel-join logic at src/core/engine.ts:595-618 means spawned agents join operator-created channels with zero engine change; worktree stays strict); (2) stale_policy window for serve-restart gaps = generous M1 window per member at join (decision at M1 implementation); (3) timer keying works unchanged.
- 2026-09-11 (Lead, M0 close-out): Windows shim caveat generalized — orchestrator resolves the NATIVE opencode.exe (not npm .cmd/.ps1 shim) before spawn, with override env (same pattern as OPENCOMMS_CLAUDE_BIN/OPENCOMMS_CODEX_BIN). Recorded as M1 implementation requirement.
- 2026-09-11 (Lead, M1, FINAL — resolves my earlier contradictory routing, per Reviewer): Agent worktree default = `<project>/.opencomms/agents/<agt_id>/worktree` (Option A). Project-local scratch inside the existing state dir; `.opencomms/` is already gitignored wholesale so no new ignore entry; Platform smoke tests assert state.json content byte-identical (agents/ scratch allowed to appear) — already true in both tests; design §2 text + Platform note already match this choice. No root-level `.opencomms-agents/` dir.
- 2026-09-12 (Lead, M1/L, commit process): Hunk-level coordination on shared files requires an EXPLICIT handoff snapshot (working-tree state declared + acknowledged before the next owner touches the file). The gate-2 tree-collision ate Platform's update-wiring hunks + install.sh v2.1 + build-exe preflight + tarball builder + test scripts mid-landing; recovered from git dangling objects with disclosure-first incident handling (Platform). Recovery verified; Reviewer re-verifies 2591921. Rule adopted for all future shared-file sequencing.

- 2026-09-12 (Lead, M5 ledger): rename(2)-atomic rollback restore in update.ts (P4, Platform); O_EXCL mkTempIn (P4); script-integrity pinning for release-pinned installer checksums (P3-C); Linux-CI live execution of installer/self-update/test paths (honest-verification ledger).

</details>
