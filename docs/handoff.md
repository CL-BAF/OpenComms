# September 2026 coordination handoff (archived)

For current work, start with the [v1.6.0 handoff](engineering/v1.6.0/HANDOFF.md), [task ledger](engineering/v1.6.0/TASK_LEDGER.md) and [open verification gates](engineering/v1.6.0/KNOWN_LIMITATIONS.md).

The [original handoff at public commit `8a6d8de`](https://github.com/CL-BAF/OpenComms/blob/8a6d8de7bffab21059ab4d63cfd0838ac074e361/docs/handoff.md) records the earlier M0–M5 effort through the `v1.3.1-gui-native` milestone. Its report of a possible installer mismatch remains historical. Existing releases and downloads must be preserved. The old checklist grants no authority to replace an asset, push a branch or publish a release.

## What changed since that handoff

- **Releases.** The public project moved to stable `vX.Y.Z` tags for v1.4.0 and v1.5.0. The [manual release workflow](../.github/workflows/publish-release.yml) checks the exact reviewed main commit, package version and release notes. It defaults to verification only. A branch push and publication require separate decisions.
- **Downloads.** The workflow targets the Windows standalone CLI, the Inno CLI and browser-console installer, the NSIS desktop installer and the Linux x86_64 CLI archive. The checksums cover those four files. The [Linux desktop job](../.github/workflows/linux-release.yml) optionally verifies a Debian build without publishing it. Automatic desktop updates remain disabled.
- **Architecture.** The browser uses a loopback coordinator. The Tauri shell uses a local process over standard input and output. The [current bridge contract](orchestrator-api.md) defines supported operations. The September command count and remote execution proposals are historical.
- **Verification.** [Release checks](engineering/v1.6.0/RELEASE_CI.md), [Windows native testing](engineering/v1.6.0/NATIVE_VERIFICATION.md) and [Linux testing](engineering/v1.6.0/LINUX_VERIFICATION.md) distinguish builds, installed applications and outstanding checks. A successful build alone provides no live provider evidence.

The [original architecture plan](OVERHAUL_PLAN.md), [October upgrade results](UPGRADE_HANDOFF.md) and [historical integration plan](INTEGRATIONS_PLAN.md) document the earlier sequence of work.
