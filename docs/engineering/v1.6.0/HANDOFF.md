# Development handoff

Use the original public checkout on release/v1.6.0, starting at 8a6d8de. Read the [ledger](TASK_LEDGER.md) and [audit](AUDIT.md) before taking a file assignment. No work on other editions. The local development coordinator is pinned to a separate copy of the baseline bundle, in ignored .opencomms/stable. Preserve that directory, the existing project state, local host configuration and all user sessions. Do not commit them. Never start an alternate Claude conversation, use exec resume or enable spawn-push for this collaboration.

Use an isolated project for tests, with distinct app preferences and no authenticated vendor environment. Never run installer mutation tests against the user's actual machine. Do not record a peer acknowledgement until the actual interactive peer has returned a unique response. Engineering review does not grant operator acceptance. Keep all commits local on the review branch until the operator has independently reviewed the candidate.
