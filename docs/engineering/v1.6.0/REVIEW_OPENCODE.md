# OpenCode lifecycle and protocol review

This review covers the public plugin and its owner-side delivery controller, followed by a separate review of the managed serve adapter and verification harnesses. No OpenCode process, provider account or model was used.

## Findings and corrections

- **P1 · Stale recovery.** A delayed root-session lookup could revive a deleted or replaced session. A later busy event, deletion, server disposal or membership change now cancels recovery. The plugin checks the native session, directory and project before reactivating the same channel memberships under the project lock.
- **P1 · Retired membership.** A new join reusing the same native ID could inherit an earlier idle event or a retry. The owner records the channels and membership fingerprints observed at idle. It checks them at drain and again before submission. Unsent or positively refused mail for a retired membership is rejected. New mail waits for its own idle event.
- **P1 · Late receipt.** An older completion could overwrite a new in-flight attempt in the same process. Recording a result now requires matching channel, recipient, process, attempt and start time. A transient write failure retries only the journal update. An ambiguous host response remains uncertain.
- **P2 · Lifecycle reporting.** Stale roles used to appear in the next system prompt. Role injection, active-channel tools and slash commands now use current, project-scoped memberships. Deletion events for other directories are ignored. Concurrent channel registrations remain independent unless their host session is deleted or disposed.

A repeated deletion through another controller can rewrite identical state, including an unchanged `stale_at`. Recovery checks the atomic file revision as well as the membership before clearing the stale flag. A concurrent write can defer recovery until another idle event. This preserves the original staleness timestamp. If a host has lost an idle event, check its actual session and return it to a normal idle boundary. Inspect an uncertain delivery at the receiving host before deciding whether to retry.

## Local evidence

Nine initial regressions failed before the changes. The final review adds sixteen deterministic cases in `test/unit/core/review-opencode.test.ts`. These include two controllers, a same-millisecond rejoin, interrupted registration, overlapping idle events and a subsequent attempt with the same PID.

The installed `@opencode-ai/sdk/client` 1.18.23 serialized a directory-scoped session lookup and a framed prompt through an in-memory fetch function. The fixture returned HTTP 204 from `/session/linked/prompt_async`. That demonstrates protocol acceptance only. Authentication, model output, real event ordering and live host interoperability remain unverified.

## Managed V1 compatibility and ownership

The package requires V1 from 1.18.0 to below 2. [OpenCode's V2 migration guide](https://opencode.ai/docs/migrate-v1/) describes incompatible plugins and changed server APIs. The earlier managed path accepted a listening banner and could submit V1 requests to an incompatible server.

- **P1 · Protocol compatibility.** New serve children must print a complete, matching [V1 listening line](https://github.com/anomalyco/opencode/blob/v1.18.23/packages/opencode/src/cli/cmd/serve.ts). A port prefix at a chunk boundary or fragments from different streams cannot satisfy readiness. The controller then requires a [V1 health report](https://github.com/anomalyco/opencode/blob/dev/services/site/src/docs/v1/content/server.mdx) from the selected loopback origin. It sends the configured Basic authorization header and the same directory selector used for operations. No redirects or alternate discovery routes are allowed.
- **P1 · Session operations.** Each managed HTTP operation checks the server again. A five-second deadline bounds the health check, shortened by the remaining startup budget when applicable. The parser accepts at most 4 KiB of strict UTF-8 and unique-key JSON. It requires positive health and a supported stable V1 version. Only the numeric release can appear in diagnostics. A failed preflight prevents the operation. A lost acknowledgment after sending a prompt remains uncertain. An already recorded native identity survives either outcome.
- **P1 · Runtime ownership.** Reuse requires a live child registered to this project and port. Cancellation, shutdown, ownership change or close invalidates pending checks. Startup failure can signal only the child launched by that invocation. Its claim remains held until close. Passive detection checks a local executable and can report the matching owned process's startup version. It starts no process, performs no HTTP request and infers no provider authentication.
- **P1 · Approval timing.** The first implementation could answer a changed permission if the host reused the same ID while a reply preflight was pending. The transport now obtains the final session-specific request after the preflight. It checks current ownership and the operator's reviewed snapshot immediately before the reply. A changed request requires a fresh decision.

## Verification harness review

- **P1 · Paid test isolation.** Linked and managed suites require independent explicit opt-ins. The linked suite validates the selected endpoint, model and empty disposable project, confirms newly created root identities and attempts scoped cleanup. The managed suite rejects an unspecified or unsupported host when enabled. [Exact setup and side effects](../../INTEGRATION_VERIFICATION.md#opt-in-live-verification) are documented separately.
- **P1 · Evidence and resume.** The linked suite now ties a tool result to the exact prompt and assistant ID, distinguishes an empty pending inbox from delivery, and checks the journal, framed recipient input, completed turn and correlated reply. Its autonomous case sends a single test prompt and requires an independent return. The managed OpenCode case rejects failed, incomplete and wrong-session replies. The ACP case carries the original managed agent ID, host, runtime, worktree, role and native session through explicit load.

Local coverage includes [health and process fixtures](../../../test/unit/core/opencode-health.test.ts), [opt-in and evidence fixtures](../../../test/unit/core/provider-guides.test.ts), loopback HTTP, SDK, permission and controller tests. A health check is a server-reported compatibility observation. It does not authenticate a model, establish account access or guarantee atomicity across separate HTTP requests. No live or managed vendor suite was executed in this review.

On 17 December 2026 UTC the final two focused regressions first reproduced acceptance of port zero and the approval timing change. Both passed after correction. A fresh isolated TypeScript build with separately bundled plugin, MCP and hook artifacts then passed all 212 local tests across 15 suites, with no skips. The suites were `provider-guides`, `opencode-health`, `opencode-runtime`, `runtime-ownership`, `review-runtime`, `orchestrator`, `managed-delivery`, `review-board`, `review-opencode`, `acp-runtime`, `safe-runtime`, `linked-cli`, `linked-delivery-cleanup`, `cli-capabilities` and `integration-stages`.

On Windows, the review file, `opencode-owner-delivery`, `linked-delivery-cleanup` and `test/unit/plugin.test.ts` passed **31 of 31** with no skips. The same cases passed **31 of 31** after bundling the plugin into the isolated test directory. These are two runs of the same cases. The direct controller cases use their compiled module in both runs.

Use an isolated test output so an installed plugin never changes during the review.

```sh
npx --no-install tsc -p tsconfig.test.json --outDir test/output/audit-runtime-operator
node --test --test-concurrency=1 test/output/audit-runtime-operator/test/unit/core/review-opencode.test.js test/output/audit-runtime-operator/test/unit/core/opencode-owner-delivery.test.js test/output/audit-runtime-operator/test/unit/core/linked-delivery-cleanup.test.js test/output/audit-runtime-operator/test/unit/plugin.test.js
node scripts/bundle.mjs --entry src/plugin.ts --format esm --outfile test/output/audit-runtime-operator/src/plugin.js
```

Repeat the same test command after bundling. The repository-wide test compilation initially passed. A later compilation during simultaneous CLI edits reported unrelated errors in `src/cli/main.ts`. The final focused runs rebuilt the four suites and their imports with the same strict TypeScript options.

### Integration review

The linked plugin's `opencomms_inbox` previews pending messages without consuming them. The provider record now advertises `inbox_preview` and owner-side push separately from the explicit pull available in MCP hosts. Both V1 setup records show the required version range and separate server health from authentication. A parent Windows build of both modes and the channel lifecycle changes passed 316 local checks, then 325 with the capability regression and bridge parity tests. No authenticated vendor execution took place.

### Root lifecycle and reviewed targets

The independent runtime review held the project writer, started a saved channel resume and signalled either server disposal or deletion of the originating session. The old call created a durable channel after the lifecycle change. A disposed plugin could also read another archive page.

Commit `22a025d` groups only outstanding calls for each root. A matching deletion invalidates that group immediately. Disposing the matching host invalidates all groups. A fresh SDK lookup is required for archive reads and resume. The plugin releases the provider call before acquiring the project writer. Within that writer it checks the original channel or archive and rechecks the roster for live member operations. A changed target requires a new decision by the caller.

[Plugin fixtures](../../../test/unit/plugin.test.ts) exercised two simultaneous roots, a changed native project or parent, delayed deletion and disposal, actor and recipient rejoin, same-name archive rollover and live channel recreation during a join. The earlier build passed 11 of 19 tests. All eight new cases failed against it, then passed in a 243-test run with the plugin, engine, operator and managed delivery suites. The tests use synthetic OpenCode callbacks, with no authenticated OpenCode runtime.
