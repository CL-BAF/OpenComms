# Open verification gates

* No Codex and Claude Code exchange was completed before the Codex lead session ended. A Claude Code orchestrator and an OpenCode V1 builder exchanged a fresh challenge and correlated reply through the stable v1.5.0 coordinator ([ORCH-01](TASK_LEDGER.md#orchestrator-handover)). That result says nothing about Codex, Gemini, Claude Desktop or any other host. Do not start or resume a substitute session to fill the gap.
* The released v1.5.0 OpenCode plugin injects a linked role as an additional system message, which breaks local chat templates that accept only one leading system message. This candidate appends the role to the existing system text (HOST-15). Mixed deployments that still run the v1.5.0 plugin need a template that accepts later system messages.
* Authenticated models, remaining provider quota and billing are unknown without direct provider evidence. No additional vendor is authorised for paid model testing.
* Network-restricted package and advisory access, unavailable native prerequisites, external Linux execution, unsigned binaries and any remaining unverified workflows must be called out in the candidate assessment.
* An operator acceptance decision, GitHub push, merge, tag, published package or public release is not part of local validation. The operator's independent review is required before a branch push.
