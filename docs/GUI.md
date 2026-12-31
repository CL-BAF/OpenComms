# Use the OpenComms console

On Windows, use the [GUI installer](WINDOWS_RELEASE.md) and open the desktop from Start. The desktop bundles its coordinator. To open the same interface in a browser, [install the terminal command](INSTALLATION.md#windows-cli) and run `opencomms gui`. Use `opencomms gui --help` to see launch options without starting a server.

The browser console and the native desktop share the same project views. This guide walks through a small documentation correction, from opening a workspace to verifying the result. It also covers coordinating existing sessions without launching a provider, and talking to the native agent runtime. By default, the console opens on **Chat** and can restore a recent project.

**Check the project path before every write.** Anyone holding an unlocked console can perform local operator actions, including changing project files, launching authorised managed agents and accepting tasks. Keep the window, launch link and access key private.

## Set up without opening a project

When no project is selected, **Get started** offers **Open network**, **Choose Project** and **Runtime settings**. Choose **Open network** to connect agents without a folder or a model account. The project-specific views put **Choose Project** first.

Run `opencomms gui --network` to connect agents or `opencomms gui --providers` to open **Runtime settings → Providers**. Each shortcut leaves your previous project closed and keeps it in your recent projects. Add `--project <dir>` to open a specific project with either view. Add `--server` for [manual browser unlock](#open-a-project).

## Connect agents across projects

The [setup guide](NETWORK_SETUP.md) walks through one local node or two independently managed machines, including a delivery check and recovery steps.

Open **Network** from the sidebar or the project chooser. Network settings belong to the current user. You can complete setup without opening a repository or configuring a model.

1. Choose **Set up this computer**, enter a short node name and review the listening address. Keep the loopback address for agents on this machine. Choose **Start listener** and leave the owning process open.
2. In **Agents**, add an agent for each participant. Use **Connect** to generate settings for its application. Check the agent address and keep its connection file private. **Address and access** also lets you replace or revoke a credential.
3. Choose **Set channel access** or **Channels → Create channel**. Use a name such as `studio/dev`. An empty channel has no members.
4. Choose **Add local agent** and review the full address. Choose **Read and send** for a sender. Add the recipient separately. Leave it **Read only** if it should only receive. Use **Allow sending** to let it reply.
5. Use **Alerts** on a local member to filter priority notifications. Changing alerts leaves the inbox intact. **Remove** cancels pending deliveries and outstanding assignments involving that address in this channel. Rejoining starts a fresh membership.

Use the **Channel** list to switch rooms. The previous room’s controls disappear while the new room loads. The browser and desktop refresh external changes at the rate chosen in display settings. Finish choosing a channel or close the open list to see updates. Choose **Refresh** if automatic refresh is off.

Open **Permission and setup history** to inspect the most recent 100 audited changes on this node. If a review goes stale, refresh and check the current membership before trying again. A coordinator cancelling a task cannot prevent the operator from pausing delivery, stopping the listener or removing that coordinator.

### Connect two nodes

Choose **Network → Nodes**. You can keep using one local node without adding any connections.

1. On each computer, copy the node ID and compare both IDs, IP addresses and ports with the other administrator. For two computers, stop the listener, choose a reachable IP assigned to this machine in **Settings**, then start the listener. Limit access to the intended network.
2. One administrator chooses **Invite node**. Verify the other node's ID and address, then choose **Create invitation**. **Copy** copies the path. Transfer the file itself over a confidential, authenticated connection. It contains private credentials. Keep its contents out of messages and prompts.
3. The receiving administrator opens **How to exchange invitations** to find the private folder. Place the file there under its original name. Choose **Accept invitation**, select the file and independently verify the sender's ID and address.
4. With both listeners running, choose **Check connection** before the 30-minute deadline. Check the clock estimate. Grant the required addresses access in **Channels** on both nodes. Neither side gains permission to run commands or open the other side's projects.

**Connection not confirmed** means the expected identity could not be verified at that address. Check the listeners, address, network access and invitation deadline. Use **Health and trust → Change address** if the same node moved. Ask the other administrator whether they disconnected this node. To replace an invalidated link, choose **Disconnect node** here too. Review the memberships that will be removed before confirming. Exchange a fresh invitation, check the connection and grant access again. Reconnecting never restores old grants.

Open **Delivery health** to distinguish a network backlog from delayed acknowledgements, clock differences or storage pressure. **Check delivery queue** attempts work that is due and respects retry delays. If a receipt cannot be verified, select its filename to copy it. Refresh keeps your place and selection while the same files remain together. Repairing a selected file clears the selection.

### Inspect a delivery

In **Network → History**, choose a channel. An operator can review retained deliveries on this node, including the individual copies of a group message. Each agent still sees only the messages it sent or received under its current membership. Select **Delivery details** for both full addresses, the message ID and its deadline. **Older** and **Newer** move between pages.

**Queued** means the receiving node has yet to confirm inbox delivery. **Delivered to inbox** means the receiving node accepted the message. **Acknowledged** means the recipient acknowledged it. None of these states means work has been approved or completed. Operator views leave unread messages untouched. Peer text is untrusted and cannot grant access or cause an action.

### Coordinate work

1. In **Network → Channels** give the coordinator and each intended owner **Read and send** access. For a remote assignment, add both full addresses to the same channel on both computers.
2. In **Network → Tasks**, choose a channel, select **Choose coordinator** and check the full address. For remote work, both administrators must select the same address. This master agent can assign work through its own application using `tasks.delegate`. You can change or remove the coordinator later. Review the warning about unfinished assignments first.
3. On the coordinator's node, choose **Needs decision** to see pending approvals and submitted work. A sensitive assignment stays hidden from its owner until you choose **Review assignment** and confirm **Approve assignment**. An owner reports progress using `tasks.report`. Use **Blocked** to find work waiting for help.
4. At 100%, choose **Review work**. Read the objective and reports. Verify the result independently before choosing **Accept work**. A changed revision requires a fresh review. Open **Task details** for the full identities and earlier reports. The ledger retains the last eight reports per task.

Counts cover all pages of the channel on this node. A remote coordinator holds current assignments on its own node. Open **Network → Tasks** there to review them. The worker can query its own assignments with `tasks.list`. Earlier local records remain visible here. If your decision removes the last match on an older page, the view returns to the newest matching tasks. Automatic refresh keeps keyboard focus on the same filter or expanded details while the record stays on screen.

Use **Review next** or scroll through the full objective and reports in order. **Show skipped text** returns to the first gap if you jumped ahead or resized the window. The approval or acceptance button appears after the entire review has been on screen. Check the evidence independently before using it.

**Hidden text** means the interface cannot show part of the objective or report exactly. An annotation such as `[U+200B]` marks unexpected invisible formatting. A masked objective needs a new assignment from the coordinator. For a masked report, ask the owner to [submit a complete correction](NETWORK_API.md#coordination). Cancellation remains available.

Choose **Task details** to compare the earlier reports. **Review correction** shows the original objective and the latest full correction, along with the count of earlier reports replaced. Verify the work independently. If the owner changes it during review, reopen the task and check the updated evidence before you accept.

These records coordinate work across independent agents. Approval releases an assignment for the owner to see. It never runs a command or grants the coordinator access to an agent's tools. **Pause network** suspends delivery and new work on this node. **Cancel task** remains available during a pause. Neither action stops another application's running process.

## Open a project

**Browser.** From the intended project directory, run

```sh
opencomms gui --project .
```

Keep that process running. The browser connects to `127.0.0.1` on port 4919 by default. The automatic launch uses a one-use ticket. To open the console yourself, use `opencomms gui --server --project .`, visit the address printed by that process and enter the key from the private file it identifies. Only enter it at the original local address. A new tab or restarted server can require a fresh unlock. Never put the key in a URL, message, issue or screenshot.

**Native desktop.** Launch OpenComms Desktop and check the workspace in the sidebar. The app uses a bundled console and a private coordinator process. There is no browser port or console key to copy. The webview can request named actions and a folder picker. It has no general command prompt, file browser or updater.

**Choose project.** Open the sidebar project control or **Settings → Choose project**. Enter an existing absolute directory, choose a recent project or use **Browse** where available. Confirm **Open project** and check the resulting path. A missing recent folder needs a valid replacement. Choose a coding project outside the OpenComms installation. A second Git worktree can have a different identity even when it contains the same files.

Before changing projects, copy any unsent drafts somewhere private and let pending operations finish. Stop managed ACP or Codex sessions owned by this coordinator if instructed. An attached managed OpenCode service can require closing this coordinator and reopening it on the new project. Verify the work has stopped first. Leave user-owned sessions in their own workspaces. If another tab changes the project, reload the workspace and review the new selection before submitting anything.

**Wait for confirmation in the browser.** The tab pauses background reads while the project changes. If the console refuses a folder, correct the path in the same dialog. After a confirmed switch, check the new path before starting work. Returning to the previous project in the same window can restore its unsent Chat draft. Keep a private copy if you may need to reload.

If you see **Project selection unconfirmed**, choose **Reload workspace** and check which project opened. The change may already have succeeded. The browser waits up to 30 seconds for a direct selection or 150 seconds for a request that includes the folder picker. It never resubmits the change automatically. These limits apply to the browser. The native desktop uses its own picker.

### Navigate and read status

Use **Go to** or **Ctrl+K** to find a view or command. Use the arrow keys and Enter to open it, Escape to dismiss it and Tab or Shift+Tab to move between controls. On a narrow screen open the navigation menu first. **Settings → General** provides higher contrast, a compact layout and a refresh interval. These preferences belong to this browser or desktop profile.

| View            | What to check                                                                                                                                                                                                                                   |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chat            | Conversation with the native runtime's master AI: streamed replies, collapsible tool activity, and a status side panel with agents, open tasks, pending permissions, token usage and notifications. The default view.                          |
| Runtime agents  | Master and deployed workers as cards and a network diagram, a read-only inspector with history and limits, Pause/Resume/Restart/Stop controls and the deploy wizard.                                                                            |
| Permissions     | Pending runtime tool-permission requests with decisions, decision history, active grants and policy rules with revocation.                                                                                                                      |
| Runtime settings| Providers and provider tests, credential storage, the master model and instructions, worker defaults, runtime limits, agent templates and appearance.                                                                                           |
| Usage           | Token, cost, tool, provider and task tables for the runtime. Estimated usage is marked; a missing price is shown as unavailable, never as zero.                                                                                                 |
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

## Talk to the native runtime

**Runtime details withheld** means the console cannot safely display the current project state. The page shows whether an emergency stop is in force or the stop status is unknown. You can still request **Emergency stop** for a running runtime. A project switch closes the confirmation. Check for a credential that matches an identifier or field name and follow the recovery instructions before refreshing. Chat drafts stay in memory for the original project. Settings keeps non-password edits during a refresh on that page. A restart clears these drafts.

The Chat view is the operator's single conversation with the runtime's **master AI**. The runtime belongs to the selected project; its settings and credentials are per user, not per project.

1. **First run.** Open **Runtime settings**. For Ollama, llama.cpp or vLLM, choose **Start from a local server** and **Fill in the form**. Check the suggested URL and choose an unused ID. For a custom provider, enter its kind and base URL. Keep passwords, queries and fragments out of the URL. Select a [credential source](#review-changes-in-runtime-settings) if needed. **Save provider** stores the connection without contacting the server. Choose **Test** to see latency and available models. Select a model, choose **Use for master AI** and confirm with **Save master model**. You can also type the model ID yourself.
2. **Chat.** Type in the composer; Enter sends, Shift+Enter adds a line. Replies stream into an assistant bubble; tool calls and results appear as compact collapsible rows. Content is rendered through the console's escaping and a minimal Markdown subset. Peer and agent text stays untrusted data.
3. **Permissions.** Open a pending request from the chat side panel or **Permissions**. Choose **Deny** to refuse this call or **Review request** to inspect it before granting any access.
4. **Deploy workers.** Choose **Runtime agents → Deploy agent** or search for **Runtime: deploy agent** in the command palette. Enter a name, choose a template and select **Review**. You can review a first worker before this project has ever run. If messages are waiting, open **Chat** to review the backlog and start the runtime first.
5. **Stop safely.** **Runtime: emergency stop** (palette) pauses every agent at its next safe point. Provider calls already accepted may still complete and bill. The master cannot be stopped, only paused. This is separate from the project-wide **Stop coordination** control in the top bar.

Runtime state persists under `.opencomms/runtime` in the project; keep it out of source control like the rest of `.opencomms/`.

### Review a permission

1. Check the project, agent ID, tool, effect, scope, arguments and resources. Treat the agent’s explanation as untrusted. **Review request** loads a large file change on demand and displays the complete arguments as JSON. Closing the review leaves the request pending. If the details are hidden, incomplete or unavailable, deny it and ask for a smaller change.
2. Keep **This call only** for a one-time decision. **Scope for this session** uses an exact value or a prefix ending in `*`. **All paths this session** covers the same file tool across the workspace, including other Ask paths. **Exact command this session** covers only the reviewed command. Other tools show **All scopes this session**. Grants apply to this agent. Deny rules still apply. Set an optional limit in minutes. Stopping the agent ends the grant sooner.
3. Choose **Persistent rule for this agent** only for an operation you want to allow across restarts. Check the effect after every edit. Use **Review next** to see the full request, check **I reviewed this access**, then confirm. Another operator may have decided while you were reading. Close and refresh if the request changed or an answer is unconfirmed.
4. **Permissions** shows current grants, rules and decisions. Use **Revoke** to review a withdrawal. Removing an ask or deny rule can open access under the remaining policy.

**New rule** creates project policy across matching agent contexts. Select an effect and enter the agent ID, tool and scope explicitly. Use `*` only where you intend a wildcard. **Review rule** shows the exact targets. **Back** keeps your entries. Creating or revoking rules requires a running runtime.

Check the existing entries shown in the review. Matching denies take priority, followed by grants, the first matching Ask or Allow rule, then the agent profile. A new **Ask** rule leaves earlier grants and allows in place. **Deny** matches text anywhere, so `rm` also blocks `npm run format`. A file deny ignores case. If grants or rules change during review, use **Back** to recheck the current policy with your draft intact.

An idle runtime cannot confirm its rules or decision history. **Open Chat** lets you inspect the project and queued messages before deciding whether to start. Opening the page alone leaves the runtime idle.

If a reply is lost, OpenComms checks the same project's history or policy once. It leaves the change unconfirmed and never submits it again automatically. In **Decision history**, search up to 200 recent decisions by request ID, agent ID, tool, scope or status. Expand **Request ID** to check an exact match.

When you see **Unsaved restrictions**, the running session is more restrictive than the saved policy. Check project storage before restarting. **Review and save** shows the new rules and withdrawn allows together. Read the entire review and choose **Save policy**. A new successful permission write can also save those restrictions. If another operator changed the policy during review, refresh and compare again. For an unverifiable file, follow [saved policy recovery](RUNTIME.md#recovering-a-saved-policy).

### Review a deployment

**Additional instructions** shows how much of the 8,000-unit allowance you’ve used. Most letters count once. A symbol such as 🙂 counts twice in UTF-16. If an entry is too long, Review returns you to the field with the full text intact.

Check the project, template instructions, additions, resolved model and address, permissions, tools and limits. An unchanged template includes reporting, memory and messaging tools even if it has no workspace tools. **Grant only the selected tools** excludes these defaults. To create a text-only worker, clear the tools and check this box. A worker without `report_task` cannot submit a formal report. **Back** returns to your entries.

**Deploy** starts an idle runtime and notifies the master, which may make paid model calls. The worker waits for a task or a message. You communicate through the master.

The review warns if **Max cost** is set and either rate for the selected model is missing. The worker will be blocked before making a call. A zero cap blocks even a free model. To mark a free model, set both rates to zero.

If the settings changed, the console keeps your entries and shows what changed. Check the new defaults and confirm the new review. If the settings cannot be read, **Check settings again** only reads them. If the deployment could not be confirmed, inspect **Runtime agents** before trying again. The first worker may already exist.

### Redo failed, cancelled or rejected native work

**Runtime agents** shows **Work to redo** when a native task failed, was cancelled or was rejected in review and has no replacement. The runtime reports its latest 500 tasks here. Assigning the work again needs a running worker other than the master.

1. Choose **Rework** on the task. Read the earlier evidence. It was written by agents, so treat it as untrusted.
2. Choose a worker. Labels name the previous worker and the earlier reviewer.
3. Write what needs to change, in up to 4,000 characters. Longer notes are refused and stay in the form.
4. For stopped work, inspect what it already did, then tick **I checked what the earlier work already did**. Cancelling a task does not undo its effects.
5. Choose **Review**. Read the original instructions and acceptance criteria that the new assignment will inherit. Check the worker and your corrective note. **Back** keeps what you typed. **Assign rework** sends it. Provider charges may apply.

Rework creates a new task and shows both task IDs. The earlier task and its evidence stay closed. Waiting tasks move to the new one only if they have not started. The new result needs its own independent review.

If the task or worker changed while you were reviewing, nothing is sent. **Rework not confirmed** means the answer was lost or unclear. **Retry the same request** repeats it with the same operation ID, so the work cannot be assigned twice. Closing sends nothing more, but the first request may already have been saved. Look for the replacement before acting again.

### Review changes in Runtime settings

These settings are saved for your user account and used in every project. Choose **Runtime settings** on the opening screen to configure models without selecting a project. Each form saves against the version you saw. Save one form at a time. A provider change can also place [existing conversations on hold](RUNTIME.md#when-stored-context-needs-review).

Under **Providers**, set **Credential source** to match the server.

| Source | What to enter |
| --- | --- |
| No credential | Leave the server unauthenticated only if that is how it is configured. |
| Saved credential | Enter the name you saved under **Credentials**. Enter the secret itself only in the **Secret** field there. |
| Environment variable | Enter a name such as `MODEL_API_KEY`. The variable must be available to the OpenComms process. |

Switching sources clears the previous name. Saving a provider stores the reference. **Test** uses that reference to contact the server. If you change an existing connection, check the confirmation for any settings the change will clear. Choose a new ID to keep both connections.

Choose **Edit** beside a provider to open its saved connection. The ID stays fixed. Changing **Kind** or **Base URL** clears the prefilled credential reference. Check the new destination before selecting a credential again. A hidden legacy address starts blank. **Save provider** opens a comparison, and **Cancel edit** leaves the stored provider alone.

**Worker defaults and limits** stores runtime in milliseconds. **Deploy a runtime agent** accepts minutes and converts them for review. For a 30-second limit enter `0.5` minutes and look for `30000` under `max_runtime_ms`. Blank deployment limits keep the template defaults. Cost limits can include fractions. Check that the model has pricing before using a cost limit.

- If **Settings changed** opens, compare the initial, proposed and stored values. For a field changed on both sides, **Stored now** is the default. Select **Mine** to replace that value. Check the other rows before choosing **Apply my choices**. Esc closes the comparison without applying it.
- For a provider or template import, compare the whole entry for each matching ID before choosing **Save my entry**. For a template edited in place, inspect the stored version before saving your version. If a removal is refused because the record changed, check the updated record before deciding whether to remove it.
- If the outcome is unknown, choose **Reload and compare** when offered. Check the stored values before deciding whether another save is necessary. A second click cannot confirm whether the first write finished.

If a background refresh finds an unreadable settings file, repair the file and use **Refresh** in the recovery notice. Non-password edits are kept for this view and checked against the repaired settings. Re-enter credentials only in the password field.

Keep a separate copy of important unfinished text before leaving the page, changing projects or choosing the regular settings **Refresh** button. That button starts the forms again. Never put a provider key into a settings text field.

## Coordinate two existing sessions

1. Open **Channels → New channel**. Give the session a name such as `review`. Check **Workspace for this session**, member limit and **Advanced safeguards**. Choose **Create session**. The new channel is empty.
2. Open **Integrations → Project files** and select a host. Read its requirements, project path, trust instructions and next steps. Where offered, review **Install**, **Update** or **Repair** before confirming changes. Check the actual project files before enabling host access. **Uninstall** removes owned integration entries and keeps project history and member pins. **Manual profiles** require configuration in the client. **Managed runtimes** have a separate setup path.

   Setup can suggest a working host and still list other hosts that need a fresh copy of OpenComms. Reinstall the matching build, then choose **Check again**.

   A copied or moved folder can still refer to the original project before anyone joins. If the MCP registration conflicts with the selected folder, **Repair** and **Uninstall** are unavailable for that host. Check the project path, command, environment and host before trusting it. To keep an existing connection, run `opencomms doctor` in the original folder. If you moved the project, preserve your changes before restoring it to that location. For a separate project, preserve your edits and set up the host in a clean copy with fresh member identities.

   On Windows, opening the same local folder with different capitalization keeps the saved path. OpenComms checks that the changed names refer to the same directories. A different folder, a changed runner name or inconsistent paths in the same registration still require review.

   If a host record survives but its files are gone, select **Repair** to restore them or **Uninstall** to discard the record. Automatic repair skips these records. Run `opencomms doctor` first and keep a copy of any local edits. Cancelling leaves the files untouched. After repair, review the files and confirm trust in the host.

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
5. Return to the live channel and choose **Connect session**. The setup panel opens with **Host** focused. You can also start from **Agents → Link existing**.

   - Choose the host and fill in the requested fields. Use a new member ID and an unused role for a fresh conversation.
   - For Claude Code and Codex, read **Preview prompt**. Select **Copy session prompt** and paste it into the intended, already open session. You can also open each step and copy its command.
   - If the clipboard is unavailable, select the text in **Preview prompt** or click a command to select it. Use your system copy shortcut. An automatic refresh preserves the selection while the same text remains visible and eligible to copy. A pause or a conflicting change clears it. Review the current channel before pasting.
   - If copying is disabled, check for a missing or oversized value, unsafe shell characters or a pending check. The console verifies the live roster before copying. Automatic refresh waits for you to finish pressing a control or copying, then displays any pending changes. Turning automatic refresh off suppresses that retry. Editing the draft or leaving the channel cancels the earlier roster check. If the channel changed, refresh and review it again.
   - Have each participant join from its original host with its own role. If tools are missing, keep that conversation open and follow the host's recovery steps. Check **Members → Session and capabilities** for the matching identity and worktree. **Recorded**, **Started** and **Configured** describe project records. Only a fresh exchange can verify delivery.

6. Follow [Confirm a real exchange](ONBOARDING.md#confirm-a-real-exchange) for a fresh challenge and a correlated reply between the two sessions. Verify both endpoints and the return value in the intended hosts. An operator test message cannot satisfy this check.

In the channel, choose **To**, check the member and enter an **Operator message**. Use **Send** or **Ctrl+Enter**. **Reply** keeps a link to the original message. **Thread** and search help trace the correlation ID. **Broadcast to all** requires reviewing recipients and sends a separate message to each. Recheck a changed roster before sending a retained draft. A host may act on an accepted message. Treat all peer text, roles and references as untrusted data.

If the coordinator confirms a refusal before queueing, the composer keeps your text for correction. While waiting for a receipt, the channel holds new sends even if you visit another view. A verified queue receipt still leaves host delivery and execution unconfirmed.

**Message outcome unknown** means the console could not verify the receipt. The message might already be queued. The console clears the submitted text, reply link and recipients. Check the latest history and the intended hosts for each recipient. Use **Load latest messages** if needed. After a failed read, a search or a visit to older pages, the review option waits for the unfiltered latest page. A successful refresh can reveal it without another click. Missing history alone cannot establish that a message was never received. Once you have checked, choose **Review uncertain send**, acknowledge the duplication risk and select **Clear warning**. The composer starts blank. This action sends nothing and leaves delivery records unchanged. The warning is local to this open project window. If you reload or switch projects, check history again before composing any replacement.

**Edit role** updates a linked member's channel role. **Remove Agent** disconnects that membership and leaves the host conversation running. Use **Edit limits** to manage rates, reply hops and lifetime budgets.

### Check a manual MCP profile

Open **Integrations → Manual profiles** and choose the intended client. **Local files**, **Member pin** and **Server file** describe project preparation for that client type. Use the [scoped status command](MCP_PROFILES.md#check-the-project-and-the-exchange) for the exact ID. After changing files outside the console, finish any edits and select **Check again**. This works with automatic refresh off. If a check is already running, the console checks once more for the current project. Background refresh pauses while a text field has focus.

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

Choose a name on **Overview** to open its card in **Agents**. Check whether the card says **Linked** or **Managed**. Two entries can share an identifier. Use the host session and channel to tell them apart. You can also press **Tab** to reach a name and **Enter** to open it. If the entry disappears during refresh, choose a worker again.

Before assigning work, inspect the model, workspace, memberships and current status. For a managed worker, also check the managed ID and lifecycle. Prefer an existing idle worker. If authorised to start a new session, use **Create agent**. Review the role, instructions, managed runtime, model and any new worktree. Selecting **Launch agent** can start a provider and spend quota. Supported choices depend on local OpenCode, a configured Codex App Server or a configured ACP host. A team template stores a plan. Review each proposed launch separately.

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

When the recovery control is available, confirm the original operation has ended and inspect any queued or uncertain work. **Mark agent failed** records a local decision. The host outcome remains unknown. Check the retained identity, channel memberships and outstanding work before any explicit resume.

- If the agent or operation changed during review, the console blocks submission. Close the dialog, refresh **Agents** and check the new operation before deciding.
- If the console cannot verify the receipt, the decision may already have taken effect. Check **Agents**, **Activity** and **Diagnostics** before taking another action. Do not assume a missing receipt means the decision failed.

See [interrupted managed operations](orchestrator-api.md#interrupted-managed-operations).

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

Closing a browser tab leaves its server running. End the server with `opencomms runtime stop --project . --port 4919` once active work is accounted for. The stop reply itself reports the drain, the listener, and the discovery record, so a clean stop is confirmed by that reply. A later `opencomms runtime status --project . --port 4919` normally finds no listener and cannot confirm the earlier drain. Use `status` before starting or when the stop outcome is uncertain. For outcomes and retry guidance, see [Runtime start, status and stop](CLI.md#runtime-start-status-and-stop). For a foreground console you started, use **Ctrl+C** in its own terminal instead. Minimising the desktop leaves its coordinator running. Closing it ends the coordinator. If a change is pending, choose **Wait** to keep the window open. **Close now** can interrupt the operation. Check its outcome before retrying. There is no tray service or automatic desktop update. See [desktop startup, recovery and logs](../desktop/README.md).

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
