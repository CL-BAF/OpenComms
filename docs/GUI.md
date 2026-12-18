# Use the OpenComms console

The browser console and the native desktop share the same project views. This guide walks through a small documentation correction, from opening a workspace to verifying the result. It also covers coordinating existing sessions without launching a provider.

**Check the project path before every write.** Anyone holding an unlocked console can perform local operator actions, including changing project files, launching authorised managed agents and accepting tasks. Keep the window, launch link and access key private.

## Open a project

**Browser.** From the intended project directory, run

```sh
opencomms gui --project .
```

Keep that process running. The usual address is `127.0.0.1:4919`. The automatic launch uses a one-use ticket. To open the console yourself, use `opencomms gui --server --project .`, visit the address printed by that process and enter the key from the private file it identifies. Only enter it at the original local address. A new tab or restarted server can require a fresh unlock. Never put the key in a URL, message, issue or screenshot.

**Native desktop.** Launch OpenComms Desktop and check the workspace in the sidebar. The app uses a bundled console and a private coordinator process. There is no browser port or console key to copy. The webview can request named actions and a folder picker. It has no general command prompt, file browser or updater.

**Choose project.** Open the sidebar project control or **Settings → Choose project**. Enter an existing absolute directory, choose a recent project or use **Browse** where available. Confirm **Open project** and check the resulting path. A missing recent folder needs a valid replacement. Choose a coding project outside the OpenComms installation. A second Git worktree can have a different identity even when it contains the same files.

Before changing projects, copy any unsent drafts somewhere private and let pending operations finish. Stop managed ACP or Codex sessions owned by this coordinator if instructed. An attached managed OpenCode service can require closing this coordinator and reopening it on the new project. Verify the work has stopped first. Leave user-owned sessions in their own workspaces. If another tab changes the project, reload the workspace and review the new selection before submitting anything.

### Navigate and read status

Use **Go to** or **Ctrl+K** to find a view or command. Use the arrow keys and Enter to open it, Escape to dismiss it and Tab or Shift+Tab to move between controls. On a narrow screen open the navigation menu first. **Settings → General** provides higher contrast, a compact layout and a refresh interval. These preferences belong to this browser or desktop profile.

| View            | What to check                                                                                                                                                                                                                                   |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Overview        | Team presence, current work, pending approvals, recent messages, coordination health and reported usage. **Connected** refers to the console's connection to the coordinator. Unknown usage, presence or model identity requires more evidence. |
| Agents          | Linked or managed mode, roles, host sessions, membership, current work and available runtime actions.                                                                                                                                           |
| Channels        | Active and saved sessions, members, safeguards, conversation history and delivery outcomes. A session here is an OpenComms channel.                                                                                                             |
| Tasks           | List, Kanban lanes, dependencies, execution history, evidence, handoffs and review.                                                                                                                                                             |
| Workflows       | Plans, stage order, ready and blocked work, scheduling controls and dispatch.                                                                                                                                                                   |
| Project context | Decisions, questions, findings, revisions and handoff summaries.                                                                                                                                                                                |
| Git & ownership | Read-only branch and worktree information, changes, conflicts and ownership claims.                                                                                                                                                             |
| Integrations    | Installation, checks, trust requirements and limits for each connector mode.                                                                                                                                                                    |
| Activity        | Project events, diagnostics, errors, filters and owner audit.                                                                                                                                                                                   |
| Approvals       | Specific pending permission requests from supported managed hosts.                                                                                                                                                                              |
| Nodes           | Runtime information and owner-controlled trust records. Remote managed dispatch is unavailable.                                                                                                                                                 |
| Settings        | Project selection, display preferences, integration setup and local diagnostics.                                                                                                                                                                |

## Coordinate two existing sessions

1. Open **Channels → New channel**. Give the session a name such as `review`. Check **Workspace for this session**, member limit and **Advanced safeguards**. Choose **Create session**. The new channel is empty.
2. Open **Integrations → Project files** and select a host. Read its requirements, project path, trust instructions and next steps. Where offered, review **Install**, **Update** or **Repair** before confirming changes. Check the actual project files before enabling host access. **Uninstall** removes owned integration entries and keeps project history and member pins. **Manual profiles** require configuration in the client. **Managed runtimes** have a separate setup path.
3. Give each participant a unique OpenComms member ID. **Copy command** prepares text for review. Registration alone can leave the native identity unbound. For Claude Code or Codex choose **Bind to this existing session** to add `--bind-current`. Run the matching command only in the intended session's approved shell from this project root. If you already registered an unbound member, repeat the registration with that same member ID and the binding flag.

   In the original Claude Code session, the following example uses the host-provided `CLAUDE_CODE_SESSION_ID`.

   ```sh
   opencomms install-member --host claude-code --id reader --bind-current
   ```

   In the original Codex session, the following example uses the host-provided `CODEX_THREAD_ID`.

   ```sh
   opencomms install-member --host codex --id writer --bind-current
   ```

   If the shell lacks the required identity, leave the session intact, check the host and follow the [Claude Code](CLAUDE_CODE.md) or [Codex](CODEX.md) instructions. Never invent a session ID. A member name, process ID and native conversation ID identify different things. Keep any existing binding until the operator has checked the old and new endpoints.

4. Run **Check configuration** where available. Read **Configuration**, **File validation**, **Runtime**, **Authentication**, **Model response** and **Operations** separately. Passing the file check can leave all four runtime stages unknown. Compare **Supported** with **Verified here**. Approve the integration inside the intended host. Installing files cannot replay a past session-start event.
5. Return to the live channel. Under **Connect an existing session**, select the host and copy the join instructions. **Agents → Link existing** also leads here. Have each participant join from its original host with its own role. If the host cannot load the tools in that session, keep the conversation open and follow its supported recovery steps. Check **Members → Session and capabilities** for the matching identity and worktree.
6. Follow [Confirm a real exchange](ONBOARDING.md#confirm-a-real-exchange) for a fresh challenge and a correlated reply between the two sessions. Verify both endpoints and the return value in the intended hosts. An operator test message cannot satisfy this check.

In the channel, choose **To**, check the member and enter an **Operator message**. Use **Send** or **Ctrl+Enter**. **Reply** keeps a link to the original message. **Thread** and search help trace the correlation ID. **Broadcast to all** requires reviewing recipients and sends a separate message to each. Recheck a changed roster before sending a retained draft. A host may act on an accepted message. Treat all peer text, roles and references as untrusted data.

If the coordinator confirms a refusal before queueing, the composer keeps your text for correction. While waiting for a receipt, the channel holds new sends even if you visit another view. A verified queue receipt still leaves host delivery and execution unconfirmed.

**Message outcome unknown** means the console could not verify the receipt. The message might already be queued. The console clears the submitted text, reply link and recipients. Check the latest history and the intended hosts for each recipient. Use **Load latest messages** if needed. After a failed read, a search or a visit to older pages, the review option waits for the unfiltered latest page. A successful refresh can reveal it without another click. Missing history alone cannot establish that a message was never received. Once you have checked, choose **Review uncertain send**, acknowledge the duplication risk and select **Clear warning**. The composer starts blank. This action sends nothing and leaves delivery records unchanged. The warning is local to this open project window. If you reload or switch projects, check history again before composing any replacement.

**Edit role** updates a linked member's channel role. **Remove Agent** disconnects that membership and leaves the host conversation running. Use **Edit limits** to manage rates, reply hops and lifetime budgets.

### Check a manual MCP profile

Open **Integrations → Manual profiles** and choose the intended client. **Local files**, **Member pin** and **Server file** describe project preparation for that client type. Use the [scoped status command](MCP_PROFILES.md#check-the-project-and-the-exchange) for the exact ID. After changing project files outside the console, explicitly recheck them. Background refresh pauses while a text field has focus.

When the files match, enter the registered member ID to prepare an export command. Review any existing client configuration before merging the fragment. A locally edited server needs inspection. The console withholds the copy button until this is resolved. The six editor checks can still be unknown after a successful local check.

## Check unresolved deliveries

Choose **Channels → Unresolved**, the unresolved count on **Overview**, or **Ctrl+K → Unresolved deliveries**. This list covers the selected project, including deliveries whose original channels have disappeared. **Delivery details** shows identifiers, timing and the original channel's status. Message text, host errors and member names stay hidden. Use **Older** and **Newer** for pages of up to 25. If another process settles a delivery while you read, **Retry read** loads the latest page.

1. Match the message and correlation IDs, attempt and time to the original receiving host. A new channel with the same name has a different identity.
2. If an owner may still be delivering the message, wait and refresh. Leave unverifiable outcomes on hold. A withheld identifier requires inspection of the original project journal.
3. Choose **Review** when available. **Host confirmed receipt** records verified transport acceptance. **Reject and stop delivery** ends future attempts. Neither decision sends the message, approves a task or undoes work already performed.
4. Verify the original outcome, tick the confirmation and choose **Record decision**. If the review changes or the receipt is uncertain, close the dialog, inspect **Settings → Diagnostics** and refresh before acting again.

Only a live channel's **Resolve delivery** can offer a retry. Rule out prior receipt and check the exact endpoint and coordination state first. For other interfaces see the [terminal guide](TUI.md) and [project recovery procedure](engineering/v1.6.0/ORPHAN_RECOVERY.md).

## Assign and verify a local task

The following path needs a managed worker. A team of linked sessions can communicate, record context and inspect plans without creating one. **Assign Task** stays disabled if no eligible managed endpoint exists. Do not launch a provider just to complete this walkthrough.

### 1. Select an authorised worker

Open **Agents**. Inspect the worker's managed ID, host session, model, workspace, lifecycle and memberships. Prefer an existing idle worker. If authorised to start a new session, use **Create agent**. Review the role, instructions, managed runtime, model and any new worktree. Selecting **Launch agent** can start a provider and spend quota. Supported choices depend on local OpenCode, a configured Codex App Server or a configured ACP host. A team template stores a plan. Review each proposed launch separately.

Use **Link channel** to attach the exact managed session to `review` in its own worktree. A worker needs a current managed identity, an idle or running state, no pending lifecycle change and a fresh, matching managed pull endpoint in an active, unpaused channel. The scheduler can impose additional availability checks. When an agent is unavailable, inspect its originating coordinator before attempting **Resume session**. Confirm the same identity returns.

### 2. Describe a verifiable change

For an immediate assignment open **Tasks → Assign Task**. Select the worker and channel, then enter a bounded task. For example, in a disposable documentation project with a real `README.md`, use the following fields.

| Field                             | Example                                                                                             |
| --------------------------------- | --------------------------------------------------------------------------------------------------- |
| Title                             | Correct the quick-start command                                                                     |
| Task body                         | Change the outdated command to the verified invocation and leave the remaining instructions intact. |
| Scope                             | Only the quick-start section of README.md                                                           |
| Acceptance criteria, one per line | The documented command succeeds in the disposable project.<br>Only the quick-start section changed. |
| Advisory file ownership           | README.md                                                                                           |

Review any dependencies, ownership conflicts and review limit. Leave an overlap unresolved until the people editing the same paths agree on ownership. Submit once. This action creates and dispatches a new task. To queue work for later use [Workflows](#plan-a-sequence-of-tasks) instead.

Open the task and compare **Message delivery** with **Execution history**. A queued assignment still needs delivery. An acknowledged handover establishes receipt only. In **Update task**, record **Start or resume work** when the worker has actually begun. Use **Mark blocked** or **Record failure** with the reason and recovery steps when progress stops.

### 3. Decide any host permissions

If a managed host requests access, open **Approvals → Review requests** or **Agents → Permissions**. Check the managed agent, request ID, original host, requested action, files and scope. **Previous** and **Next** select individual requests.

- **Deny** answers the selected request immediately.
- For a complete, recognised request within the approved scope, choose **Allow once…** and **Confirm allow once**. The host decides whether to proceed.
- If the preview is incomplete or redacted, an identifier is ambiguous, or a request changed, inspect the original host. Refresh the list before another decision. Linked sessions use their own host permission controls.

A host permission covers the requested operation. Task acceptance needs evidence and independent review. Machine trust has a separate owner confirmation in **Nodes**.

### 4. Review the result

1. Inspect the real diff, run the documented command in the approved fixture and retain the output privately. Use **Git & ownership** to find changed files, worktrees, overlaps and conflicts. Ownership is advisory. No merge or discard occurs in this view.
2. In **Update task**, fill in the evidence for each criterion. Select the evidence type and supply a reference. Record what the evidence demonstrates and mark **This check passed** only for an actual pass. For the example, cite the saved command output for the first criterion and the checked diff for the second. A file or artifact reference by itself cannot establish a pass. To include another check, select the criterion and use **Add evidence**.
3. Choose **Request review** when the work is ready. Have someone independent of all contributors inspect the actual work and evidence. Record the real **Reviewer** and **Feedback**. When a check fails or scope is wrong, use **Request changes**, correct the issue and submit fresh evidence for another review. Earlier findings remain in the task history.
4. Only the local operator may choose **Accept verified completion** after independent review, confirm acceptance and **Record outcome**. Check that **Verified** appears on the board. A failed, blocked, cancelled or merely reviewed prerequisite keeps downstream work gated.

Use **List** to filter by execution group or agent, **Kanban** to scan progress and **Dependencies** to follow prerequisites or downstream tasks. A review, permission decision or message receipt cannot replace the other checks.

In **Execution history**, use **Older transitions** and **Newest transitions** to inspect large restored proof sets. Read the retained range and the separate count of pruned entries. Task actions still apply to the current revision. A stale or incomplete read removes the actions until **Load newest transitions** succeeds. Inspect the [backup policy](MIGRATION.md#oversized-task-histories) before editing a restored journal.

A new or edited criterion appears in **Add evidence** immediately. Existing evidence remains attached to the original text. If you remove that criterion, restore it or clear the affected proof before saving. Review all evidence, including earlier failed checks. Adding a pass leaves a failure in place.

On the last round, requesting changes requires an explicit acknowledgement. The task can return to work but can no longer enter review or reach verified completion. If the review failed, record the reviewer, feedback and blocker together when marking it failed. Resolve uncertain delivery first. A failed task leaves dependents blocked.

The editor keeps multiline references intact when you change a neighbouring record. A masked preview, including literal `[REDACTED]`, is read-only. Inspect the original separately before accepting evidence. Keep protected entries in place. If a competing edit changes the task revision, reopen the task and compare the saved history before submitting another change.

When you have unsaved edits, Esc, the close button and a click outside the dialog open **Discard edits?**. The default keeps the form available, including feedback on rejected changes. After an uncertain write, check the saved record before trying again. Edits exist only in this window and can be lost if you close or reload the application.

## Recover an interrupted managed operation

On **Agents**, expand a managed worker marked **Operation pending** or **Review required**. Check the project, session ID, operation ID and start time against the original coordinator and host. An old heartbeat cannot establish that a process exited. If either process is live or its ownership cannot be checked, keep the operation on hold.

When the recovery control is available, confirm the original operation has ended and inspect any queued or uncertain work. **Mark agent failed** records a local decision. The host outcome remains unknown. Check the retained identity, channel memberships and outstanding work before any explicit resume. A missing receipt requires a fresh read of Agents and Activity. See [interrupted managed operations](orchestrator-api.md#interrupted-managed-operations).

## Plan a sequence of tasks

1. Open **Workflows → Policy**. A new project starts with scheduling disabled. To inspect plans safely, leave it disabled or enable it with **Keep scheduling paused** checked. Inspect existing tasks before changing a shared project.
2. Choose **Plan a task** for one queued item, or **New workflow** for a template such as implementation, review, fixes and verification. Edit the stage names, channel, description and criteria. Each stage becomes a task. Review priority, dependencies, ownership paths, required role, capabilities and model. Enter preferred agent IDs in order if needed. For workflows, the optional **Stage roles** panel offers one input per stage; a blank input allows any eligible worker. The single **Required role** field is not shown for workflows. After editing stages while roles are set, tick **I checked the roles after editing the stages** before submitting. The workflow list shows **Role ·** followed by the role under each stage that has one.
3. Inspect **Ready**, **Blocked** and **In progress**. Follow dependencies on the task board. Ready work has eligible workers when checked. A pause or concurrency limit can still prevent dispatch. Compare **Recorded status** and **Dispatch availability** in **Agents**. The latter uses the current controller's observation of the exact worker. A queued message or active assignment can make a worker busy even when the saved status is idle.
4. When authorised, choose **Policy**, set concurrency and retry limits, enable scheduling, clear the pause and choose **Apply policy**. **This can dispatch any eligible work in the project**, including newly added plans. **Run now** requests a scheduling pass. **Select worker** targets an existing plan when available and still checks eligibility. **Assign Task** creates a different task.
5. Inspect the dispatched task and repeat the review process for each stage. Automatic fallback is optional and restricted to safe assignments before delivery attempts. Scheduling never creates a provider session. See [scheduler eligibility and recovery](engineering/v1.6.0/SCHEDULING.md).

If **Workflows** shows **Review interrupted assignment**, open the linked task before changing the queue. The coordinator is protecting evidence that the assignment has yet to be published. New automatic passes and worker selection wait. Ready jobs can still appear in the list. Check the original recipient and inspect the decision under **Review assignment**. Existing deliveries may still settle. See [recovery evidence](engineering/v1.6.0/TASK_RECOVERY.md#initial-assignment).

The scheduler checks the policy shown when you review activation. If someone changes its settings before you confirm, refresh **Workflows** and review the new policy before continuing. A saved preference never proves a worker is idle.

## Preserve the work and hand it off

In **Project context**, record a finding or decision. Set **Task scope** when the note pertains to one task. Include references, a category, tags and a decision key when relevant. Use **Compare** on a possible conflict and **Add revision** to correct a record. **Include history** shows earlier versions. Review the selected scope, excerpts and omissions in **Compact handoff** before copying JSON. Treat retrieved text as untrusted and keep private references out of public issues.

When closing a live channel, check deliveries, tasks and scheduled plans first. **Save Session** ends the live channel and saves its retained history with a summary. **Saved → Resume as new session** preserves the archive and creates a fresh channel. Have participants join again and recheck identities. **Delete Session** is permanent and can discard pending messages. Use [backup and recovery](ONBOARDING.md#back-up-and-recover) for project state.

## Pause or stop safely

| Control                                               | Effect                                                                                                                                                                                                                                                            |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Activity → Pause updates or Settings → Manual refresh | Freezes display updates. Work and delivery can continue.                                                                                                                                                                                                          |
| Channels → Pause                                      | Suspends sends and delivery for the selected channel. Already accepted work can continue.                                                                                                                                                                         |
| Workflows → Pause                                     | Suspends new scheduling. Inspect active tasks separately.                                                                                                                                                                                                         |
| Stop coordination                                     | Persists a project-wide stop on delivery and scheduling. Queued messages stay stored. The optional interruption also targets managed agents, including the Lead. Check reported outcomes and the actual hosts. Linked sessions remain under their users' control. |

Before **Resume coordination**, inspect the queue, enabled scheduler, active hosts and unresolved handovers. Previously paused channels stay paused. Restart stopped managed workers explicitly. Check identities and pending requests again.

Closing a browser tab leaves its server running. End the server with **Ctrl+C** in its own terminal once active work is accounted for. Minimising the desktop leaves its coordinator running. Closing it ends the coordinator. If a change is pending, choose **Wait** to keep the window open. **Close now** can interrupt the operation. Check its outcome before retrying. There is no tray service or automatic desktop update. See [desktop startup, recovery and logs](../desktop/README.md).

## Recover from a failed action

**For an unconfirmed change, check the original state before submitting again.** Save the project, affected IDs, timestamp and any request reference privately. Reopen the relevant task, channel, host or integration. A lost response can follow a successful write.

| Symptom                                   | Safe next step                                                                                                                                                                                                                                                                                                                        |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Locked, offline or workspace changed      | Check the local process and selected project. Use **Unlock** with its current key in the browser, **Retry connection** for a failed connection or **Reload workspace** after a change. Use **Retry read** for a failed view.                                                                                                          |
| Disabled control or no eligible worker    | Read the reason. Check **Integrations**, workspace, membership, current identity, lifecycle, channel pause, scheduler policy and emergency status. A linked session remains under the host's control.                                                                                                                                 |
| Stale roster, permission or task revision | Refresh and compare IDs, endpoints, roles, recipients and evidence with the original selection. Reopen the current record. Discard any action whose intended target changed.                                                                                                                                                          |
| Delivery uncertain                        | Check [unresolved deliveries](#check-unresolved-deliveries) and verify the original host outcome. An authenticated browser server also supports `opencomms message unresolved --project . --json`.                                                                                                                                    |
| Task owner disconnected                   | Check both the task and the previous host. Use **Reassign** only after confirming earlier work has stopped and resolving uncertain delivery. Review the new workspace, agent, channel and reason. Prior evidence remains available.                                                                                                   |
| Initial assignment interrupted            | Use **Review assignment** after checking the original host and matching the dispatch ID, revision and recipient. Only the proven [assignment decision](engineering/v1.6.0/TASK_RECOVERY.md#initial-assignment) is offered.                                                                                                            |
| Interrupted handoff                       | Expand **Owners and delivery IDs** and inspect both endpoints. Choose **Review recovery**. Only use the offered **Restore previous owner** or **Confirm queued replacement** after verifying the original and proposed deliveries. If neither is safe, leave it on hold. See [handoff recovery](engineering/v1.6.0/TASK_RECOVERY.md). |
| State or coordinator error                | Open **Settings → Diagnostics** and **Activity**. Check queue counts, journal health and errors. Run `opencomms doctor --project . --json` locally. Preserve files and settle open handovers before any repair or restore.                                                                                                            |

Filter **Activity** by severity, component, agent or reference. **Export** and **Export report** produce a diagnostic report with limited fields and project-local references. Review it before sharing. Raw project events, messages, file paths, host IDs and owner credentials can be sensitive. **Owner audit**, node approval and revocation require separate owner confirmation. Revoking node trust cannot interrupt a remote process.

For related commands and test coverage, see the [CLI reference](CLI.md), [terminal guide](TUI.md), [interface comparison](gui-cli-parity.md), [GUI action audit](GUI_ACTION_AUDIT.md) and [connector verification matrix](engineering/v1.6.0/CONNECTOR_VERIFICATION.md).
