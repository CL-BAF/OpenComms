# Linked OpenCode lifecycle review

This review covers the public plugin and its owner-side delivery controller. No OpenCode process, provider account or model was used. The managed serve adapter has a separate controller.

## Findings and corrections

- **P1 · Stale recovery.** A delayed root-session lookup could revive a deleted or replaced session. A later busy event, deletion, server disposal or membership change now cancels recovery. The plugin checks the native session, directory and project before reactivating the same channel memberships under the project lock.
- **P1 · Retired membership.** A new join reusing the same native ID could inherit an earlier idle event or a retry. The owner records the channels and membership fingerprints observed at idle. It checks them at drain and again before submission. Unsent or positively refused mail for a retired membership is rejected. New mail waits for its own idle event.
- **P1 · Late receipt.** An older completion could overwrite a new in-flight attempt in the same process. Recording a result now requires matching channel, recipient, process, attempt and start time. A transient write failure retries only the journal update. An ambiguous host response remains uncertain.
- **P2 · Lifecycle reporting.** Stale roles used to appear in the next system prompt. Role injection, active-channel tools and slash commands now use current, project-scoped memberships. Deletion events for other directories are ignored. Concurrent channel registrations remain independent unless their host session is deleted or disposed.

A repeated deletion through another controller can rewrite identical state, including an unchanged `stale_at`. Recovery checks the atomic file revision as well as the membership before clearing the stale flag. A concurrent write can defer recovery until another idle event. This preserves the original staleness timestamp. If a host has lost an idle event, check its actual session and return it to a normal idle boundary. Inspect an uncertain delivery at the receiving host before deciding whether to retry.

## Local evidence

Nine initial regressions failed before the changes. The final review adds sixteen deterministic cases in `test/unit/core/review-opencode.test.ts`. These include two controllers, a same-millisecond rejoin, interrupted registration, overlapping idle events and a subsequent attempt with the same PID.

The installed `@opencode-ai/sdk/client` 1.18.23 serialized a directory-scoped session lookup and a framed prompt through an in-memory fetch function. The fixture returned HTTP 204 from `/session/linked/prompt_async`. That demonstrates protocol acceptance only. Authentication, model output, real event ordering and live host interoperability remain unverified.

On Windows, the review file, `opencode-owner-delivery`, `linked-delivery-cleanup` and `test/unit/plugin.test.ts` passed **31 of 31** with no skips. The same cases passed **31 of 31** after bundling the plugin into the isolated test directory. These are two runs of the same cases. The direct controller cases use their compiled module in both runs.

Use an isolated test output so an installed plugin never changes during the review.

```sh
npx --no-install tsc -p tsconfig.test.json --outDir test/output/audit-runtime-operator
node --test --test-concurrency=1 test/output/audit-runtime-operator/test/unit/core/review-opencode.test.js test/output/audit-runtime-operator/test/unit/core/opencode-owner-delivery.test.js test/output/audit-runtime-operator/test/unit/core/linked-delivery-cleanup.test.js test/output/audit-runtime-operator/test/unit/plugin.test.js
node scripts/bundle.mjs --entry src/plugin.ts --format esm --outfile test/output/audit-runtime-operator/src/plugin.js
```

Repeat the same test command after bundling. The repository-wide test compilation initially passed. A later compilation during simultaneous CLI edits reported unrelated errors in `src/cli/main.ts`. The final focused runs rebuilt the four suites and their imports with the same strict TypeScript options.
