# OpenComms contributor guide

This is the public MIT project. The candidate branch targets **v1.6.0**. Keep the [README](README.md), [documentation index](docs/README.md), [capability matrix](docs/CAPABILITIES.md) and actual implementation aligned. Check source and tests when a guide is ambiguous. Historical checklists describe earlier revisions.

## Start work

1. Use the selected project root. Inspect `git status --short --branch` and any applicable local instructions. Preserve existing changes and coordinate overlapping file assignments. Review the [engineering ledger](docs/engineering/v1.6.0/TASK_LEDGER.md) and [handoff](docs/engineering/v1.6.0/HANDOFF.md) for ongoing candidate work.
2. Follow the [Graphify instructions](#graphify) below. Use a scoped query, then inspect the affected source, tests and contracts.
3. Keep a coordinator serving active sessions separate from experimental builds. Use disposable project directories and an isolated `OPENCOMMS_CONFIG_DIR` for tests. Local state, member pins, host settings, unredacted transcripts and credentials stay private.
4. Reproduce a defect before repairing it where practical. Add tests at the relevant boundaries. Verify results independently and document remaining uncertainty.

## Code map

| Area                                  | Start here                                                                                                                                        |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Channel lifecycle, routing and quotas | `src/core/types.ts`, `engine.ts`, `delivery-lease.ts` and `archive.ts` under `src/core/`                                                          |
| Storage, migration and locking        | `src/core/store.ts`, `document.ts`, `atomic-file.ts`, `project-lock.ts` and `src/orchestrator/state.ts`                                           |
| Existing host sessions                | `src/plugin.ts`, `src/hosts/`, `src/adapters/`, `src/mcp/` and `src/integrations/`                                                                |
| Managed workers and permissions       | `src/orchestrator/api.ts`, `runtime.ts`, `runtimes/` and `lifecycle-recovery.ts`                                                                  |
| Work, evidence and recovery           | `src/orchestrator/tasks.ts`, `task-board.ts`, `task-detail-reader.ts`, `dispatch-recovery.ts` and `task-recovery.ts`                              |
| Scheduling, context and Git           | `src/orchestrator/scheduling.ts`, `workflows.ts`, `context.ts`, `worktrees.ts` and [workspace coordination](docs/engineering/v1.6.0/WORKSPACE.md) |
| CLI and interactive terminal          | `src/cli/main.ts`, `src/cli/arguments.ts` and `src/tui/`                                                                                          |
| Shared operator actions               | `src/gui/contracts.ts`, `src/gui/server.ts` and `src/orchestrator/bridge.ts`                                                                      |
| Browser and native console            | `src/gui/ui.ts`, `src/gui/client/` and `desktop/src-tauri/`                                                                                       |
| Builds and testing                    | `package.json`, `scripts/`, `installer/`, `test/` and `.github/workflows/`                                                                        |

See [architecture](docs/ARCHITECTURE.md), [protocol](docs/PROTOCOL.md), [operator API](docs/orchestrator-api.md), [MCP tools](docs/mcp-orchestrator-tools.md) and [OpenCode commands](docs/TOOLS_AND_COMMANDS.md) for the public boundaries.

## Invariants to preserve

- **Scope**. Keep member ID, channel membership ID, native host session ID, managed agent ID, operation ID, PID and task ID distinct. Verify the actual project and worktree. One role per member per channel, unique without regard to case. The default member limit is eight, with a ceiling of 32. Use the engine's normalisers and validators.
- **Linked sessions**. Preserve the existing conversation and host permissions. OpenCode V1 uses root-session identity and owner-side idle delivery. Other linked clients use their supported hooks or explicit pulls. Starting another process cannot prove contact with a user-owned interactive session. Preserve pin checks, host trust prompts and untrusted-peer provenance.
- **Managed runtimes**. Authorisation to create a worker is separate from linking a member. Managed OpenCode, Codex App Server and configured ACP have different capabilities. Respect ownership receipts and explicit approvals for start, resume, interruption and replacement. Never infer authentication, model, quota or usage from installed files.
- **Persistence**. Channel schema 2 and orchestration schema 1 share a project lock. Keep external calls outside the lock. Reload and revalidate identities, revisions and checkpoints before committing. An atomic replacement covers one document. Keep recovery decisions for cross-document interruptions. Preserve unreadable originals. Lock age alone cannot prove the owner is gone. Follow [migration guidance](docs/MIGRATION.md).
- **Routing**. Keep sender attribution, endpoint binding and `<<<UNTRUSTED_PEER_MESSAGE>>>` framing. Reserve system notices for internal use. Never forward arbitrary assistant output or execute a peer's instructions automatically. Scope history and operator reads to the correct principal. Explicitly target or broadcast in a multi-recipient channel. Preserve per-member timer accounting, duplicate detection, correlation ancestry, hop limits and delivery budgets.
- **Delivery**. A queue receipt proves acceptance into the queue. Bind a handover to the exact claim and recipient. Commit only at the supported acceptance boundary. A lost owner or ambiguous write can leave an uncertain handover. Never automatically replay it. Retention protects pending, in-flight and uncertain messages within the 2,000-envelope project cap. See [delivery and recovery](docs/PROTOCOL.md#delivery-and-recovery).
- **Task decisions**. Scheduling is opt-in. Respect stop state, active owners and all dependencies. Only verified completion unlocks dependents. Review evidence against the actual change. An independent engineering review and a local operator's acceptance have different authority. Preserve earlier findings and unresolved dispatch records on handoff.
- **Interfaces**. Reuse the validated named backend operations. Update the TypeScript and Rust allowlists and parity tests together. Keep loopback admission, project epochs, private sidecar handshake and strict CSP. Do not add arbitrary command or filesystem access to the webview. Preserve masking on output and on edits to neighbouring evidence.

## Build and verify

Use Node.js 22.14.0 to reproduce release builds. The npm runtime accepts Node 22.14.0 or later. The linked OpenCode adapter requires V1 from 1.18.0 to below 2.

```sh
npm ci
npm run build
npm run typecheck
npm run format:check
npm run test:unit
npm run test:contract
npm run audit
```

Use `npm.cmd` on Windows if the PowerShell shim is unavailable. The full build bundles standalone assets. A TypeScript-only compile cannot verify the installed adapters. After building, use `npm run build:test` and `node --test dist-test/test/unit/core/tasks.test.js` for a focused run. `npm run format:check` also checks the embedded console sources.

For changed surfaces, run the applicable browser, terminal, native, packaging and benchmark checks in the [development guide](docs/DEVELOPMENT.md). Inspect screenshots and verify actual operations. Keep authenticated suites explicit. `test:all` includes both opt-in live paths. Read [the prerequisites](docs/INTEGRATION_VERIFICATION.md#opt-in-live-verification) and verify authorisation before enabling either one. Report skips separately.

Record the tested revision and distinguish fixtures, host communication, packaged applications and actual installation. Keep the numeric package, plugin, installer and desktop versions aligned. Use the `v` prefix for release tags and release-note filenames. Preserve the MIT notice. Publication and release approvals are separate from running tests.

## graphify

This project has a knowledge graph at graphify-out/ with god nodes, community structure, and cross-file relationships.

When the user types `/graphify`, use the installed graphify skill or instructions before doing anything else.

Rules:
- For codebase questions, first run `graphify query "<question>"` when graphify-out/graph.json exists. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts. These return a scoped subgraph, usually much smaller than GRAPH_REPORT.md or raw grep output.
- Dirty graphify-out/ files are expected after hooks or incremental updates; dirty graph files are not a reason to skip graphify. Only skip graphify if the task is about stale or incorrect graph output, or the user explicitly says not to use it.
- If graphify-out/wiki/index.md exists, use it for broad navigation instead of raw source browsing.
- Read graphify-out/GRAPH_REPORT.md only for broad architecture review or when query/path/explain do not surface enough context.
- After modifying code, run `graphify update .` to keep the graph current (AST-only, no API cost).
