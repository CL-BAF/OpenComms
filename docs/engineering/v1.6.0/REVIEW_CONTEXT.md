# Independent context and handoff review

An independent Codex reviewer inspected the journal, context projection, task transfer, operator bridge and member MCP paths. This review carries no operator approval and makes no claim of external vendor interoperability.

## CTX-R1 · P1 · Resolved and retested

The journal records the intended recipient and envelope before the engine publishes a task handoff. Between these writes, the channel can still contain only the old assignment. An interrupted transfer previously let the proposed recipient read private context from the staged journal. The same recipient check affected MCP task reads and reports.

The runtime implementer introduced a shared committed-assignment check. The relevant paths are `commitTaskHandoff` and `taskViews` in [tasks.ts](../../../src/orchestrator/tasks.ts), `committedTaskForMember` and `browseContext` in [context.ts](../../../src/orchestrator/context.ts), and `owns` in [orchestrator-tools.ts](../../../src/mcp/orchestrator-tools.ts). A member must match the assignment and channel incarnation. An unpublished transfer remains uncertain for operator reconciliation. A matching published envelope lets the read path reconcile an interrupted final journal write without replaying the assignment or mutating either store.

The [independent fixtures](../../../test/unit/core/review-context.test.ts) inject an exception immediately before or immediately after the real channel store write. The checks covered both context views and MCP task listing, detail and reporting. A deterministic refusal retained the previous owner. A refused initial assignment gave the proposed member no access to private notes. Missing links and replaced channel IDs were denied.

## Other checks

- Explicit supersession, competing decisions and older revisions stayed within the permitted task scope. Invalid references and reused operation digests failed validation.
- A stale workspace could not append a note. A retried operation returned its prior record, while changed content with the same key failed. Member tools exposed read-only context.
- Unicode search matched the same records through bridge and MCP. Multibyte excerpts preserved surrogate pairs. Handoffs stayed within 64 KiB and list responses within 384 KiB for the tested payloads. Pagination returned every retained record exactly once on a stable snapshot.
- Unknown fields on new requests were refused. Unknown persisted extension data remained on disk and outside projections and search. A 500-record journal preserved replay, rejected new appends and bounded displayed conflict hints to eight per record.

## Reproduction and limits

Compile into an isolated target. Run with a temporary profile, disposable configuration and provider spawning disabled.

```sh
node node_modules/typescript/bin/tsc -p tsconfig.test.json --outDir test/output/context-review
node --test test/output/context-review/test/unit/core/review-context.test.js test/output/context-review/test/unit/core/context-history.test.js test/output/context-review/test/unit/core/context-transports.test.js test/output/context-review/test/unit/core/tasks.test.js test/output/context-review/test/unit/core/mcp-principal.test.js
```

The isolated TypeScript build passed. Nine new review tests passed. The combined Windows run passed 54 tests with zero failures or skips, including local OpenComms stdio and loopback HTTP fixtures. The tests use a deterministic write exception to exercise both persistence boundaries. They do not measure power-loss durability, atomicity across multiple physical volumes or live AI session delivery. Pagination assumes a stable snapshot. Re-run from the beginning after concurrent appends.
