# Managed Codex App Server

## Scope and evidence

The optional `codex` runtime owns one local App Server process per managed agent. It creates a durable thread or resumes that agent's recorded thread on explicit operator request. It has no route to take over an existing Codex terminal, editor conversation, linked MCP member or someone else's thread. Keep using the linked Codex integration for a user-owned conversation.

The adapter follows the [Codex App Server protocol guide](https://developers.openai.com/codex/app-server/) and the [v2 generated contracts for Codex 0.178.0](https://github.com/openai/codex/tree/rust-v0.178.0/codex-rs/app-server-protocol/schema/typescript/v2). The development machine had npm package metadata for that version and a Windows executable. Only static inspection and deterministic protocol fixtures have been performed. Authenticated vendor behaviour, OS confinement, native executable compatibility and packaged builds remain unverified. A successful local fixture is evidence about the adapter alone.

## Operator setup

1. Install a trusted native Codex binary and configure authentication and project trust in Codex. Review the chosen Codex profile's hooks, MCP servers, plugins, execution policy and instructions. Use an isolated OS account or container where access to unrelated files would be unsafe.
2. In the environment that starts the OpenComms coordinator, set `OPENCOMMS_CODEX_APP_SERVER_BIN` to the absolute path of the actual binary. Example paths follow. Do not put credentials or executable arguments in this value.
3. Select a local managed agent with host `codex`, a name, role, role prompt and the intended project or OpenComms-managed worktree. An optional model pin must be a native Codex model ID. Confirm the host, project and potential provider charges before authorising creation. The model receives the role and framed input together on delivery.
4. Check runtime evidence for the **individual agent**. A new thread alone supplies no model-response evidence. Link its OpenComms member to the intended channel before dispatch. Use a harmless, uniquely identified test request on an authorised account and independently verify the expected response.
5. To reconnect after a coordinator shutdown, use the explicit managed restart action for that agent. Verify the recorded thread and unresolved deliveries first. A passive refresh, approval query, read, list or stop never starts a process.

PowerShell example

```powershell
$env:OPENCOMMS_CODEX_APP_SERVER_BIN = 'C:\Tools\Codex\codex.exe'
```

POSIX shell example

```sh
export OPENCOMMS_CODEX_APP_SERVER_BIN=/opt/codex/bin/codex
```

Detection checks an executable regular file and native header. The operator remains responsible for verifying the binary's provenance and permissions. Shell scripts, npm command wrappers, bare names and Windows network paths are refused. The adapter supplies fixed arguments `app-server --listen stdio://` with the shell disabled. It strips OpenComms environment variables, interactive Codex identity overrides and the OpenCode server password from the child. The process still runs as the operator and uses its Codex configuration and environment.

## What the status means

| Evidence                                            | Meaning                                                                                                                                    |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `configuration_detected`                            | An environment value is present.                                                                                                           |
| `configuration_validated` and detection `available` | The local executable passes static checks. Detection never starts a host.                                                                  |
| `runtime_reachable`                                 | An owned initialized process has a confirmed managed thread whose status is current. Aggregate health requires at least one such thread.   |
| `account_reported`                                  | `account/read` with token refresh disabled reported a recognised account type. Account details are discarded.                              |
| `model_communication_verified`                      | A matching managed turn completed successfully with a non-empty agent message.                                                             |
| `authentication_verified`                           | Both the account and successful model evidence were observed on this process. This is a point-in-time observation.                         |
| `usage`                                             | Values come from `thread/tokenUsage/updated` totals for the current managed thread. Missing counters and unavailable model names are null. |
| Operational evidence                                | Verify creation, resume, interruption and permissions independently. A completed turn does not accept a task or establish operator review. |

Connection-specific evidence resets when the process exits. Events contain a fixed summary, agent ID and where applicable the corresponding thread ID, turn ID or reported usage. The adapter discards raw stderr, prompts, response text, account data, history previews and provider error bodies from its event stream. Codex may store its own thread history under the selected profile.

An [account update](https://learn.chatgpt.com/docs/app-server) applies to the entire owned App Server connection. Logout or a change of account suspends dispatch, withdraws outstanding approvals and clears authentication and response evidence. Check the account in Codex and inspect any unfinished turn before explicitly restarting the managed agent. The exception is the server's [same-owner routing discovery notification](https://github.com/openai/codex/blob/rust-v0.178.0/codex-rs/app-server-protocol/schema/typescript/v2/AccountUpdatedNotification.ts) with an active authentication mode. A stale thread can still have a running child that the operator needs to stop. It contributes no current reachability or verification evidence.

A failed turn with the [explicit `unauthorized` error](https://github.com/openai/codex/blob/rust-v0.178.0/codex-rs/app-server-protocol/schema/typescript/v2/CodexErrorInfo.ts) also withdraws prior authentication and model evidence. The server may have acknowledged the submission before reporting the failure. Inspect the turn and resolve any partial work before sending another request.

## Identity and recovery

- Creation requires a coordinator reservation and a callback that journals the native thread ID. OpenComms agent ID, channel member ID, native thread ID, native session tree ID, turn ID and process PID have distinct uses.
- A private receipt under `codex-managed/` in the user's OpenComms configuration directory binds the project, local node, agent, worktree, role, model selection, member route, thread and session tree through hashes. The directory must be outside the project. Keep the profile operator-private. A live process claim contains a PID and random nonce. It is released on child close. A competing coordinator cannot take ownership while the claiming PID could be alive.
- A resume validates the project record and private receipt before launching. `thread/read` then checks the exact source, cwd, thread ID, session tree and availability before `thread/resume`. A changed role, missing receipt, identity collision or busy thread fails closed. Restore the original verified project and profile if they were moved or damaged. Never edit an ID into project state to adopt a conversation.
- Setup watches for conflicting events before the thread ID arrives and while the coordinator records it. A closure, conflicting turn or pending host request for the chosen thread prevents activation. The adapter tracks at most 16 distinct conflicting IDs before treating setup as ambiguous. When a newly created thread has already been recorded, inspect that ID before retrying.
- `listManagedThreads()` requests an exact ID, working directory and App Server source on each resident connection. `readManagedThread(agentId)` excludes turns. Both recheck ownership before exposing only a summary. Threads absent from the host's state database may be omitted from discovery.
- Only a confirmed pre-execution refusal is eligible for normal delivery retry. After a timeout, malformed reply, conflicting ID or disconnect during submission, treat acceptance as uncertain. Inspect the native thread, correlate the message and resolve the earlier delivery before sending it again. An acknowledged `turn/interrupt` still needs a matching interrupted completion event. A timeout alone never proves cancellation.
- An active-thread notification or a scoped approval request before the acknowledgement is evidence of possible work. A later overload or request refusal cannot safely trigger a retry in that case. A matching acknowledgement can still confirm the original submission.
- Replacement requires an explicit operator decision and a fresh member route. Keep the old receipts and unresolved work visible to the operator. A replacement invalidates the prior private thread binding for that agent. Re-link the new member before dispatch.

## Permissions and limits

OpenComms requests a read-only sandbox, network access disabled for tools and user-reviewed approvals. It checks the returned sandbox and reviewer before accepting work. Per-turn requests also specify restricted readable roots as described in the current guide. The [0.178.0 SandboxPolicy contract](https://github.com/openai/codex/blob/rust-v0.178.0/codex-rs/app-server-protocol/schema/typescript/v2/SandboxPolicy.ts) exposes only the network flag for read-only mode. File read confinement depends on the actual vendor build and platform. Model traffic and independently configured integrations have their own security boundaries.

An operator can accept or decline one eligible command or file request. Treat every displayed command and patch as untrusted. An approval may allow operations outside normal sandbox restrictions. Only approve a complete request you understand. The adapter rejects network requests, extra permissions, grant roots, ambiguous or unsafe previews and unrelated turns. It never returns a session grant or policy amendment. An unknown server request receives an unsupported-method response. Pending decisions use random local handles, expire after two minutes and are invalidated when the turn ends. A reply records a decision sent to the host. Verify the operation outcome separately.

The [file-change revision notification](https://github.com/openai/codex/blob/rust-v0.178.0/codex-rs/app-server-protocol/schema/typescript/v2/FileChangePatchUpdatedNotification.ts) identifies the thread, turn and item. A revision invalidates the prior approval handle even if the file paths are unchanged. Review the updated diff on a fresh host request. An unidentified revision on the current turn invalidates all its file previews. Command approvals remain separate.

The adapter declines outstanding requests on a local deadline or interruption and refuses further grants during cancellation. A timeout waiting for interrupted completion leaves the turn unresolved. A host `serverRequest/resolved` notification retires its handle without sending another response. These are local safeguards around the [App Server approval and interruption protocol](https://learn.chatgpt.com/docs/app-server).

The stdio transport caps a frame and queued writes at 1 MiB each, with at most 16 concurrent requests per process. A turn's encoded text is limited to 900,000 bytes. There are at most 16 pending approval handles per agent. Default request timeout is 15 seconds and the turn deadline is 15 minutes. Overdue or ambiguous work blocks further automatic dispatch. Shutdown closes stdin and escalates termination only on the owned child. Failure to confirm exit is reported.

## Local verification

From the source root, build the test tree and run the standalone protocol fixtures.

```sh
npm run build:test
node --test --test-concurrency=1 dist-test/test/unit/core/codex-runtime.test.js dist-test/test/unit/core/review-runtime-codex.test.js
```

The tests use an in-memory stdio peer and temporary project and configuration directories. They cover launch policy, message framing, evidence timing, project and role scope, receipt ownership, replacement, recovery, permission decisions, malformed and oversized frames, timeouts and cancellation confirmation. The independent review adds closure during journaling, account changes, reordered activity and overload, revised patches, stale health, and permission expiry during interruption. Neither suite launches a Codex executable.
