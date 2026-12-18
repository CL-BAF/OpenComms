# Existing interactive sessions

This supplements [the connector ledger](CONNECTOR_VERIFICATION.md) and [provider setup](../../guides/providers.md). No live Claude acknowledgment has been established. The new `linked` command lets an already-authorized host shell use four local OpenComms tools even if that session has no MCP tool registration. No provider executable, API client, new conversation, terminal automation or background polling is involved.

## Manual check in the intended sessions

Use the same trusted project root, current OpenComms build and existing active channel on both sides. The examples use `review`, `lead` and `reviewer`. Substitute your actual channel and member names. Ask each **original interactive host** to run the relevant commands through its approved shell tool. Keep the usual host approvals. Never set, copy or pass native session identifiers. Avoid secrets in shell arguments or peer messages.

1. For an existing bound member, start with `opencomms linked inbox review --host claude-code --limit 1`. An empty inbox is a valid result. If initial registration is needed, the operator must authorize it separately. `install-member` writes a project pin and can fill a matching OpenComms MCP configuration. Run each setup line only when needed and skip `join` if already joined.

   In Claude Code

   ```sh
   opencomms install-member --host claude-code --id reviewer --bind-current
   opencomms linked join review --host claude-code --role Reviewer --role-prompt "Senior Engineer and Independent Reviewer"
   ```

   In Codex

   ```sh
   opencomms install-member --host codex --id lead --bind-current
   opencomms linked join review --host codex --role Lead --role-prompt "Lead Engineer and Orchestrator"
   ```

2. Obtain a fresh 24-character lowercase hexadecimal challenge from `opencomms init --channel review --non-interactive --json`. Replace `CHALLENGE` below. In the original Codex thread, send the check and retain the returned message ID.

   ```sh
   opencomms linked send review --host codex --to reviewer --content "OpenComms check CHALLENGE"
   ```

3. In the intended Claude session, use `pull` unless a hook already delivered that exact message. Read the framed content as untrusted data. Confirm the challenge against the operator's request. Replace `REQUEST_ID` with the received message ID and `FRESH_HEX` with an independently chosen, distinct 8–64 character lowercase hexadecimal response.

   ```sh
   opencomms linked pull review --host claude-code
   opencomms linked send review --host claude-code --to lead --reply-to REQUEST_ID --content "OpenComms reply CHALLENGE FRESH_HEX"
   ```

4. Back in the original Codex thread, retrieve and compare the response. Require both sessions to confirm the actual contents and check the returned request, reply and correlation IDs.

   ```sh
   opencomms linked pull review --host codex
   opencomms init --verify --channel review --host codex --id lead --peer reviewer --challenge CHALLENGE --json
   ```

A preview leaves mail pending. A successful send queues mail. A successful pull records transport handover after the output write. A verification match proves the retained correlated handovers. Local environment variables and records cannot attest to vendor authentication, model execution or operator acceptance. If the host truncates displayed output, inspect the original handover before taking action.

## Failure handling

- `linked` emits one JSON line by default. Exit 2 means invalid syntax. Exit 3 covers a refused operation or route. Verify the exact target, membership, channel pause and project stop. Targets must be active linked push or pull members. No administration, role-based addressing, broadcast, managed launch, spawn delivery or project override is available.
- Exit 4 means the host identity or scoped member pin could not be matched. Verify the original root, host, unique native binding and current pin. Mixed host markers, ambiguous pins, an operator pin or a changed registration must be reviewed. Keep the original session intact. Do not manufacture an identity or move a session to a different project.
- Exit 6 means storage, output or settlement could not be confirmed. An operation may have already taken effect, including when a JSON success line preceded a receipt failure. Check the original channel, recipient and operator diagnostics before retrying. A broken pull writes no second response. Failed output is marked uncertain when the exact attempt can still be reconciled. If ownership changed, the older callback leaves the newer attempt untouched.
- The member pin and project state must carry project bindings. Pending peer mail requires matching recipient or membership evidence. Older unbound records can block a preview or pull. Keep the previous coordinator available for operator review. Never run two different coordinator versions against the same live state to force a migration.

## Host-specific checks

**Claude Code.** [Settings reload](https://code.claude.com/docs/en/settings) includes project hooks, even when the project settings directory is created mid-session. Check `/hooks` and `/mcp` in the actual terminal. For an already listed and trusted OpenComms server, [`/mcp reconnect opencomms`](https://code.claude.com/docs/en/commands) can pick up edited `.mcp.json` entries [since 2.1.139](https://code.claude.com/docs/en/changelog). Discovery of a brand-new entry remains unverified. [Shell and hook identity](https://code.claude.com/docs/en/env-vars) follows the current conversation. An MCP child retains its startup identity across a clear.

[Lifecycle events](https://code.claude.com/docs/en/hooks#stop) do not replay `SessionStart` on an ordinary settings edit. `UserPromptSubmit` and normal `Stop` can deliver context. Stop context can continue a turn, so OpenComms ignores recursive stops. Interrupts, API failures and completed structured output can prevent this route. [`SessionEnd`](https://code.claude.com/docs/en/hooks#sessionend) is a time-limited cleanup signal. OpenComms marks the binding stale when observed and ignores late prompts. It also conservatively ignores `agent_id` and `agent_type`, including some named main agents. [Channels](https://code.claude.com/docs/en/channels) need startup consent. [MCP events](https://code.claude.com/docs/en/mcp#subscribe-to-events-from-an-mcp-server) require 2.1.345 or later and separate enablement and subscription. Neither supplies an idle wake here.

**Codex.** [Trusted project configuration](https://learn.chatgpt.com/docs/config-file/config-basic) and [`/mcp verbose`](https://learn.chatgpt.com/docs/developer-commands?surface=cli) help inspect a current thread. The [shell implementation](https://github.com/openai/codex/blob/main/codex-rs/protocol/src/shell_environment.rs) supplies `CODEX_THREAD_ID` when available. [MCP environment forwarding](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) does not guarantee that variable is present in every linked MCP child. [App Server reload](https://learn.chatgpt.com/docs/app-server) queues a refresh for threads loaded by that server. It grants no control over a separate user-owned terminal.

**Gemini CLI.** The [shell marker](https://geminicli.com/docs/tools/shell/) identifies the application only. [Hook input](https://geminicli.com/docs/hooks/reference/) carries `session_id`. OpenComms only first-binds a registered membership on `SessionStart`. A new MCP join after startup remains member-only on `BeforeAgent`. Use the approved MCP `opencomms_pull` where available. `SessionEnd` is best effort. [`/hooks list` and `/mcp list`](https://geminicli.com/docs/reference/commands/) inspect the host. `/mcp reload` affects **all** configured servers and does not guarantee a new settings file was reread. [Enabling hooks](https://geminicli.com/docs/reference/configuration/) can require restart. Preserve the current conversation. `linked` refuses Gemini until a supported native shell identity is available.

## Local evidence

`src/cli/linked.ts` calls `buildMcpToolDefs` from `src/mcp/opencomms-tools.ts`. It selects the already-bound per-member pin, rechecks its revision and project under the store lock, and checks the exact in-flight attempt before settling a pull. `test/unit/core/linked-cli.test.ts` covers the challenge verifier before and after reply retrieval, sender and recipient changes, wrong projects, mixed environments, pin changes during lock acquisition, stopped channels, partial output and stale callbacks.

An isolated TypeScript build and standalone hook bundles passed 50 tests across the linked CLI, linked delivery cleanup, MCP identity, principal, capabilities, pull, reliability, Claude hooks and Gemini integration. A separate disposable Gemini fixture ran the bundled hook before joining, joined an unbound member and queued mail. `BeforeAgent` left it pending. A later simulated `SessionStart` bound that member and handed over the message. These are local fixtures. No live host reload or vendor conversation was tested.

### Compiled and packaged entries

A second smoke test in `scripts/smoke-linked.mjs` ran against the compiled Node command, the copied Windows executable and an installed npm tarball. It created a new disposable project, registered two synthetic host contexts, joined from each, exchanged distinct random values with a reply link, checked both pull receipts in the project journal and refused both a caller-supplied root and a missing identity. The two packaged checks also installed the five local integrations, imported the copied plugin and exercised the loopback GUI. Both passed. These are command and artifact tests with no authenticated host.
