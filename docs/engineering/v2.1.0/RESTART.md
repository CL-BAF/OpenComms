# OpenComms 2.1.0 release checklist

The [source beta](../../releases/v2.1.0-beta.1.md) is available for evaluation. Stable packages remain pending.

## Verification log

- [x] Exercise local messaging, cross-project channels, direct delivery and recovery on independently configured loopback nodes.
- [x] Check API, SDK, MCP and CLI operations against the shared permission model.
- [x] Test task ownership, pause controls, operator decisions and permission withdrawal.
- [x] Run Windows unit, contract, browser and installed terminal checks. See the [results and exclusions](VERIFICATION.md).
- [ ] Complete [dependency checks](DEPENDENCIES.md), the remaining platform tests and live integration checks.
- [ ] Review the GUI and TUI and validate the Windows installer on the approved release revision.
- [ ] Verify the GUI-only installer, terminal package, Linux archive and published checksums before approving a stable release.

Read the [architecture decision](NETWORK_DECISION.md) for the federation model and [network setup](../../NETWORK_SETUP.md) to try it.
