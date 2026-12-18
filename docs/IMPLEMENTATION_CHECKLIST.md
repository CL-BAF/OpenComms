# Historical v1.4.0 implementation checklist · 5 October 2026

These are the results of the [October build](UPGRADE_HANDOFF.md). Checkboxes describe that environment only. The [original checklist](https://github.com/CL-BAF/OpenComms/blob/8a6d8de7bffab21059ab4d63cfd0838ac074e361/docs/IMPLEMENTATION_CHECKLIST.md) is preserved with the v1.5.0 source. For the current candidate see the [v1.6.0 ledger](engineering/v1.6.0/TASK_LEDGER.md) and [test results](engineering/v1.6.0/TEST_RESULTS.md).

- [x] Inspect the request, guidance, source/tests/build configuration; preserve unrelated files.
- [x] Install locked dependencies and record baseline limitations separately from upgrade regressions.
- [x] Repair browser/native named routes, shared mutations, structured capability errors and pending/duplicate behavior.
- [x] Repair installed standalone adapters, actual OpenCode managed contracts, identity/directory/permission boundaries and uncertainty.
- [x] Add durable task execution, criteria/evidence/independent review, revisions/dependencies, explicit handoffs and safe migration.
- [x] Wire task detail, project context, editable team plans, approval inbox and durable emergency stop.
- [x] Implement Gemini hooks/MCP, configured ACP, and read-only editor MCP profiles with honest limits.
- [x] Verify final typecheck/format, 438 unit tests, 2 contracts, 23 Chrome workflows per HTTP/native seam, packaged coordinator, copied SEA/npm installed adapters and static native assets.
- [x] Produce portable Windows executable, npm tarball, Tauri target sidecar and offline shell assets with checksums.
- [x] Reconcile current docs, control audit, original-vs-upgrade defect provenance, migration, exact evidence and manual acceptance walkthrough.
- [ ] Authenticated core-host/cross-host roundtrip and live model completion (3 linked + 2 managed tests skipped, not passed).
- [ ] Rust formatting/unit/compile and actual Tauri WebView/packaged-native workflows (Rust/cargo missing).
- [ ] Inno installer build and real Windows install/uninstall smoke (ISCC missing; both attempted commands exit 1).
- [ ] Real coordination comparison cohorts (harness implemented; no outcome/usage invented).
- [ ] Update the repository graph. The October test environment lacked the tool and graph.

Browser tests using a simulated transport did not exercise a native installer. File checks left authentication and model communication unverified.
