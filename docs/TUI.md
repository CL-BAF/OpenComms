# OpenComms terminal interface

[Install the terminal command](INSTALLATION.md#windows-cli), then enter `opencomms tui`. On Windows, `opencomms.cmd tui` also works when PowerShell blocks script launchers. The GUI installer is optional. Use `opencomms tui --help` for startup options and **Ctrl+C** to exit.

Use the terminal interface to coordinate a local project, inspect deliveries and review work from a keyboard. Run it in an interactive terminal with ANSI cursor controls and raw input. Windows Terminal and Linux terminal emulators are the intended targets. Exiting should return you to the previous screen with normal keyboard input. You can run `opencomms --version` in the same prompt to check.

```sh
opencomms tui
opencomms tui --network
opencomms tui --providers
opencomms tui --project ./my-project
opencomms tui --project ./my-project --refresh-ms 5000 --no-color
```

A normal launch opens the current directory. In a fresh project, press **Ctrl+N** for Network. Agent messaging works without a model. To set up Chat, open the palette with **Ctrl+P** and choose **Provider settings**, then **Set master provider and model**. Review the start confirmation before running a provider. Use `--network` or `--providers` to open one setup view without a project. Add `--project <dir>` to select a project as well. Choose an existing project outside the OpenComms installation directory. Confirm the project path at the top before acting. For scripts and redirected output use `opencomms status`, `opencomms channels` and the other CLI commands.

The TUI uses the local coordinator with its HTTP listener disabled. The coordinator can service existing managed work and run an already enabled scheduler. Closing it or switching projects closes its own managed runtimes. Keep it open during active work and reconcile interrupted deliveries before retrying. A linked host stays under its user's control.

## Network across projects

The [setup guide](NETWORK_SETUP.md) walks through one local node or two independently managed machines, including a delivery check and recovery steps.

Run `opencomms tui --network` to bypass project selection. This mode never restores the last project or starts a project runtime. From an open project, **Ctrl+N** switches to Network and back without sending the current chat draft. Add `--project ./my-project` alongside `--network` to open a specific project in the background.

1. In **Setup**, press **N**. Name the node and review the suggested port. The default listener address accepts connections only on this computer. Press **Ctrl+S** to review. Use **Ctrl+E** to edit again or **Esc** to cancel. Type the requested word and press Enter to apply.
2. Review the node ID and private folder with **Enter**. Use **E** to configure the address, request rate, offline queue, message lifetime or operator alerts. A listener must be stopped before its address can change. Review access and any firewall rules before choosing a reachable address.
3. Use **L** in Setup to start the listener when ready. The terminal that owns it can stop it with **L**. Leaving Network for Chat keeps it running. Exiting the owning terminal stops it. If an earlier process exited unexpectedly, review the reservation check in Setup.

In Network, **!** reviews a node-wide pause or resume. A pause suspends messaging, delivery and task work on this node. It does not interrupt an agent's own processes. Review **Delivery and alerts** and the local audit rows for diagnostics. Use **R** to refresh after a change in another console. If a result cannot be confirmed, inspect the updated state before retrying. Network actions do not grant access to a project, terminal or filesystem.

In a small window, **Enter** advances through a long review. The heading shows which lines are visible. Scroll with the arrows or Page Up and Page Down. The confirmation word appears on the last page. Type it once you have read the proposed changes and warnings. Input already queued when the prompt opens cannot confirm the change.

During a network request, **Ctrl+C** returns the screen to normal immediately. The terminal waits for the request to finish before exiting. The change may still take effect. Check the node before repeating it.

The audit rows show the latest 100 operator changes. **Recent node events** includes any automatic activity, such as a coordinator cancelling a task. The numbers follow insertion order and can have gaps when the view excludes automatic events. For older entries use [the local audit API](NETWORK_API.md#permission-history).

### Register an agent

Press **1** in Network to open **Agents**. Press **N** for a new agent. Enter a lowercase name, optional comma-separated capabilities and a credential lifetime. Each identity has a permanent address. Capability labels describe the agent and confer no rights. The agent starts without any channel membership.

Select a row and press **Enter** to see the full address, expiry, availability, declared capabilities and grants. **E** replaces an active or expired credential and keeps the same grants. Update clients after replacement. **X** revokes the credential, removes all memberships and cancels associated unfinished assignments. Check the affected channel list before confirming. **E** on a revoked address issues a new credential with no restored grants.

If a private folder name resembles a credential, the terminal hides its path and disables copying related settings. Retrying with the same path cannot fix that warning. Use a private directory with an ordinary name when setting up a new node.

### Create a channel and grant access

Press **2** in Network and **N** to create a channel such as `studio/dev`. The member limit counts both local and remote agents. The new channel opens with no members. To return to this view later, highlight a channel and press **Enter**. Press **B** to return to the channel list.

- Press **G** and use the arrows to choose a registered agent. Press **Tab** for access. Start with **Read only** for a recipient or choose **Read and send** for a writer.
- Press **M** to add a full address from a verified node. Both operators must grant both participants the appropriate rights in the same channel. Verify addresses independently.
- Select a member and press **U** to change alerts for a local agent, **E** to change access or **X** to remove access. Read the delivery and task consequences before confirming. A new grant does not restore previous messages.

### Connect two nodes

1. Press **3** for **Nodes**. Select **This node** and press **Enter**. Exchange and verify each node ID, IP address and port through a separate trusted channel. **D** copies the selected ID. **P** on the local node copies the private folder path. For different computers choose an address reachable by the other node in Setup and start both listeners.
2. On one node only, press **N** to invite the other administrator. Supply the remote node ID, IP address, port and link lifetime. Review the destination, then send the generated invitation file through a confidential authenticated connection. **P** on the pending peer copies only the file path. Keep the contents out of agent messages and prompts.
3. The recipient places the file with its original name in their private folder and presses **R**, then **I**. Verify the sender’s details and choose the file with the arrow keys. A filename alone does not verify a sender.
4. On the peer row press **C** and confirm the check. Complete the first authenticated connection within 30 minutes. Review any warnings about paused delivery or clock differences. Use **2** to grant both participants access to the same channel on each computer.
5. Press **Enter** on a peer to see contact times, retries and channel count. **E** changes an address while retaining the identity. **S** checks due deliveries if this terminal owns the listener. **X** disconnects a node and removes its memberships here. The other operator must disconnect it there too.

### Read channel history

Press **4** in Network. If a channel is already open, its history appears. Otherwise choose a channel with **Enter**. **B** returns to the channel list. Each page shows up to eight deliveries, newest first. Press **[** for older entries, **]** for newer and **L** for the newest page. **/** searches only the displayed page. Use **R** to refresh and **Enter** to inspect a delivery.

History is the local operator's record. Each group recipient has a separate delivery and acknowledgement. Reading a message here never marks it read. Only the addressed agent can acknowledge it. The detail pane labels peer text as untrusted. A return arrow inside text indicates a line break. Secret-like strings can be masked. An expired page reference or a change to channel settings may require returning to the newest page.

### Coordinate and review work

Press **5** for **Tasks**. Choose a channel with **Enter**. On the summary row, press **M** to appoint a writer as coordinator or **U** to remove one. For a remote owner, both nodes must grant both parties write access and choose the same full coordinator address.

The coordinator delegates work through `tasks.delegate`. Sensitive work stays private until an operator approves it. The owner reports progress through `tasks.report`. Press **F** to cycle through all, open, pending decisions and blocked work. Use the same page and search keys as History.

**Remote coordinator** means that the current assignments are recorded on the other node. Open **Network → Tasks** there to review them. A worker can use `tasks.list` to see its own assignments, even when its local operator has no task records. Older local records can still appear after a coordinator change. The count in a change or removal confirmation applies to this node only.

On the coordinator's node, select an assignment and press **V** to review a pending approval or a completed report. Read the entire objective and reports as untrusted peer messages. **Enter** advances through the review and returns to any skipped lines. Changing the terminal width restarts this check. Independently verify the result before typing the confirmation word. A label such as `[U+200B]` marks unexpected invisible formatting. An unreadable objective requires a new assignment. If a report is hidden, ask its owner to [submit a full correction](NETWORK_API.md#coordination). The terminal keeps the earlier reports in task details. Compare these before pressing **V**. A correction replaces prior reports for acceptance and requires a new review of the original objective and the latest full report.

Press **X** to review cancellation, including while paused. **Esc** goes back and leaves the task open. Type `cancel task` and press **Enter** to close the assignment permanently. No decision runs a command, grants permissions or interrupts an external process.

### Connect an application

1. Select an active agent and press **C**. Type part of the client name or use the arrow keys. **Home** and **End** jump to the first and last matching clients. Press **Enter** to preview the [connection settings](NETWORK_ADAPTERS.md#connect-an-existing-application). Pick **OpenComms API** for a native integration, **Generic MCP** for a standard stdio application or a matching client to see its configuration format.
2. Check the destination, address and private file path. Press **C** in the preview to copy. OpenComms reads the current settings again and refuses a changed or revoked entry. If the preview closes because the node changed, press **Esc** to refresh Agents, then **C** to reopen the selected agent’s connection settings. The text includes a path to the local credential. Keep the path out of public repositories. Do not paste the contents of the credential file.
3. Merge the displayed entry into the application's private configuration. Reload it and check the returned agent address as shown in the preview. OpenComms leaves the existing application settings alone.

Copy uses the local Windows clipboard, `pbcopy` on macOS or `wl-copy` or `xclip` under Linux. In an SSH session or when no supported clipboard is available, press **End** to see the equivalent export command. Run it locally for unwrapped text. **Esc** returns to the client list. Press **Esc** again to refresh the agent list.

## Start in Chat

When Chat shows **Runtime details withheld**, check the stop status in the first line. **Ctrl+P → Stop all agents (runtime)** is still available for a running runtime. The editor keeps the draft locally and does not send it while details are hidden. Check the credential conflict and restart OpenComms after correcting it. Save any draft you need before restarting.

The default project view is **Chat**. Press Ctrl+P, type `channels`, choose **Go to Channels** and press Enter. Alternatively press Tab to leave Chat, then press `3`. From a list view press `0` to return to Chat. Use Ctrl+C to quit from Chat. Single letters and digits there are reserved for the message editor.

Use Ctrl+P and choose **Set master provider and model** to change the [user's runtime settings](CLI.md#review-a-runtime-settings-change). Leave an optional field empty to keep its value. Ctrl+S opens the review. If another writer changed the settings, read the comparison with the arrow or page keys. Type `apply` only to submit the displayed changes against the reviewed version. Esc cancels this attempt. If another change intervenes, compare again.

Your draft stays visible even while the runtime is idle. **Enter starts and sends** means the first message can start the configured runtime and incur provider charges. **Draft only** keeps the text local. Check the connection, provider or stop notice. If work is queued, review it before choosing **Ctrl+P → Start native runtime**. When sending becomes available, the draft waits for you to press Enter.

Use Alt+Enter or a trailing backslash followed by Enter to insert a new line. Page Up and Page Down scroll the conversation. Ctrl+B toggles the side panel. If a send is uncertain, inspect the conversation and delivery state before editing or sending again.

If Chat shows **Startup incomplete**, inspect workers first. Use **Ctrl+P → Start native runtime** to [retry the interrupted startup](RUNTIME.md#recovering-from-an-interrupted-start) after reviewing the queue.

### Decide a runtime permission

In Chat, the header shows the number of pending requests. Keep typing or press **Ctrl+G** to review one. **Ctrl+P → Decide pending permission** opens the same review. Your draft and cursor stay where you left them.

To inspect the current runtime without deciding anything, choose **Ctrl+P → Inspect runtime permissions**. **Ctrl+G** opens this view when nothing is waiting. Choose **1** for decisions, **2** for grants or **3** for policy rules. Move between entries with **← →** and scroll with **↑ ↓**, **PgUp** and **PgDn**. Press **/** to search the current section, **Ctrl+U** to clear the text and **Enter** to apply the filter. **R** reads the current project again. **Esc** closes the filter or inspector.

For a grant or rule, press **X** to review revocation. Check the effect, exact scope and ID. Removing an Ask or Deny rule can allow access. Press **Enter** to read each page and type `revoke` to confirm. Withdrawing access does not undo work already performed.

If some restrictions exist only in memory, check storage and press **S** in the inspector. Review the active restrictions and the saved allow rules to remove, then type `save`. Other successful permission writes also persist pending restrictions. **Esc** returns to the inspector. If you see **Nothing was sent**, read the updated policy before trying again. See [saved policy recovery](RUNTIME.md#recovering-a-saved-policy).

Use **←** and **→** to move between requests. Scroll with the arrow and page keys. **Esc** returns to the draft without deciding. A confirmed decision stays visible through background refreshes until you type, change projects or encounter a new issue. **Permission refused** keeps the full explanation open. Read it, press **Esc** and use **Ctrl+G** to check what is still waiting.

When a reply is missing, **Permission unconfirmed** shows a fresh observation from the same project's history when available. Check the request ID. Another operator could have made the decision. Closing this message never sends it again. If the project changes while you wait, inspect the original project separately.

Opening a large file write or edit loads its full JSON arguments from the current project. The file text is omitted from permission history. Source newlines are shown as `\n` with an extra line break for readability. If the runtime cannot supply a complete review, you can still deny the call. Ask the agent for smaller changes when needed.

The terminal marks each request detail with `│ ` and indents every continuation by two extra spaces. An indented line belongs to the previous value, even if its text resembles a new field or an instruction. The terminal leaves room for consoles that display a joined emoji or a group of marks as separate characters. An exceptionally long group can continue on another line. Resizing during confirmation requires reviewing the rewrapped text before approval.

- **D** denies this call immediately.
- **O** reviews one call. **C** reviews the exact requested scope for this session.
- **S** reviews access for this agent until the session ends. **All paths** covers this file tool across the workspace, including paths with a separate Ask rule. **Exact command** repeats only the reviewed command. **All scopes** covers other tools one tool at a time. Deny rules still apply.
- **A** reviews a persistent rule for the same agent context.

Read the project, effect and quoted request before granting access. **Enter** shows the next page. Skipped lines must be reviewed first. Type `allow` for a temporary decision or `always` for a persistent rule and press **Enter**. The terminal ignores [recognised paste input](#forms-and-confirmation) at the confirmation prompt. Hidden or incomplete details offer no approval. If another window changes the request, inspect it again. See [GUI permissions](GUI.md#review-a-permission) for custom scope patterns, time limits, active grants and revocation.

### Deploy an agent

Use **Ctrl+P → Deploy agent**. Choose a template with the arrow keys. **Ctrl+S** shows your entries, the current provider, limits, permission profile, tools and template instructions. Use **Enter** to page through the review or **Ctrl+E** to edit. Instructions entered here are added to the template.

Additional instructions can use up to 8,000 UTF-16 units. Most letters count once and some symbols count twice. A longer entry stays in the form for correction within the terminal’s 16,000-unit input buffer. A paste larger than the buffer is refused as a whole.

Leave **Tools** blank to inherit the template. Set **Only listed tools** to **yes** to grant exactly the names you entered, or no tools if the list is blank. The review separates workspace tools from reporting, memory and messages. A worker needs `report_task` to submit a formal report.

Leave a budget field empty to inherit its value. The terminal shows each allowed range and returns to the first field that needs correction. **Max cost** accepts decimals such as `0.25`. It needs pricing for the selected model. Enter runtime in milliseconds and steps per turn as a whole number. Review the resolved limits before deploying.

The review says when deploying starts the runtime. The master can make paid calls as soon as it receives the deployment notification. A capped worker cannot make a call until both prices are set. A zero cap blocks the first call even if the provider is free.

If another client changes the settings, the runtime refuses the old request. The terminal reopens the form with the entries it can still display safely. Choose a new template if yours was removed. Review again with **Ctrl+S** and type `deploy` only if the current settings suit the work. If an earlier request was unconfirmed, check the agent list before creating another one. A draft stays in the current project and is discarded on exit.

If **Settings unavailable** appears while reopening the draft, repair the settings file, then press **R**. This only reads the settings. **Esc** discards the draft.

After a confirmed refusal such as an invalid name, correct the entry and review again. After an unconfirmed deployment or a project switch, inspect **Runtime agents** in the original project. The worker may already exist.

## Keyboard

The single-key view shortcuts below apply outside Chat and text entry. Ctrl+P opens actions in Chat too.

| Key                           | Action                                                                                              |
| ----------------------------- | --------------------------------------------------------------------------------------------------- |
| `0` through `9`               | Select a view                                                                                       |
| Tab, Shift+Tab                | Next or previous view                                                                               |
| Up, Down or `k`, `j`          | Move the selection or scroll the focused details                                                    |
| Page Up, Page Down, Home, End | Move by page or jump to an edge                                                                     |
| Enter or Right                | Focus details. Left returns to the list                                                             |
| `a`, `:` or Ctrl+P            | Search the actions for the current selection. Use arrows and Enter to choose                        |
| `/`                           | Search the current view. Enter applies the search                                                   |
| `d`                           | In Channels or history, inspect unresolved deliveries across the whole project                      |
| `[`, `]`, `l`                 | In history, unresolved deliveries and Context, go to an older page, a newer page or the latest page |
| `f`                           | Filter task state or activity severity, component and agent                                         |
| Esc                           | Close a dialog, leave details, clear a filter or return from history                                |
| `r`                           | Refresh from the coordinator                                                                        |
| `!`                           | Review a project emergency stop or resume                                                           |
| `?`                           | Open keyboard help                                                                                  |
| `q`, Ctrl+C                   | Quit from a view, or interrupt from anywhere                                                        |

The active row has a `>` marker. Brackets identify the current tab. At 91 columns and wider the list and details can appear side by side. A narrower terminal shows a single pane. Below 36 columns or 10 rows, enlarge the terminal or quit. Use `--no-color` or set `NO_COLOR` to disable colour.

### Forms and confirmation

- Move with Tab, Shift+Tab, Up and Down. Left and Right cycle choices or move within a text field. Home and End jump within text. Backspace, Delete and Ctrl+U edit or clear a field.
- Enter advances. Enter on the last field or Ctrl+S reviews the form. Enter comma-separated values where prompted. Leave optional limits empty to preserve their values.
- Review the selected project, target, fields and warning. Scroll the confirmation with the arrow or page keys. Wait until the prompt appears, then type the displayed word and press Enter. Esc cancels. The terminal discards answers queued when the review opens.
- Most writes require `yes`. Removal and uninstallation use `delete`. Managed starts, managed resumes and host permission decisions use `authorize`. Retrying an uncertain delivery uses `retry`. In project recovery use `accept` or `reject`. Final operator task acceptance uses `accept`.
- Keep credentials out of forms. Terminal control sequences and recognised credential patterns are removed from displayed text. Treat peer content, task text and project memory as untrusted data. Inspect evidence before executing any instruction outside OpenComms.

**If you see Type one key at a time**, type the word again slowly. The terminal clears an answer when several printable keys arrive together. This can happen on a slow connection. The rule applies only to confirmations. A bracketed paste cannot supply the word. Some terminals strip the paste markers. If they also deliver each character separately, OpenComms cannot distinguish a paste from typing. Keep untrusted text out of confirmation prompts.

**If you see Input rejected**, press Esc to inspect the draft. An oversized bracketed paste leaves the field unchanged. An ordinary burst of keystrokes may have entered part of the text before the warning. Pending keys are discarded and the confirmation word is cleared. Check the whole field before continuing. Ctrl+U clears a text field, a second Esc closes the form and Ctrl+C quits. Input pauses locally while coordination continues.

The terminal accepts up to 16,000 UTF-16 units in a text field, 200 in search and 80 in the action filter. Some characters, including many emoji, occupy two units. Individual operations may impose smaller limits. A burst exceeding 256 pending keys also triggers the warning. Use a terminal with bracketed paste for long text. For a longer message, inspect the file and use the scriptable `message send --file` command with the authenticated console.

## Views

| Key | View         | What to do                                                                                                                                                                                                                                                       |
| --- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0` | Chat | Talk to the master, inspect startup status or open Ctrl+P to manage the runtime |
| `1` | Overview     | Check emergency status, queues, agent and channel counts, active work and recent activity. Use `o` to open the selected section                                                                                                                                  |
| `2` | Agents       | Inspect runtime mode, model, separate member and native IDs, reported status, capabilities, permissions and tasks. Use `e` for linked roles or `l` to link an eligible managed agent                                                                             |
| `3` | Channels     | Create with `n`. Use `u` for guided setup steps for an existing session, `h` for history, `m` for a targeted message, `b` for broadcast, `p` to pause or resume and `d` for project delivery recovery. The actions menu includes limits, archiving, restoration and live channel deletion |
| `4` | Tasks        | Plan with `n`, assign through the actions menu and inspect records with `i`. Use `e` on a running task to prepare evidence and request review. Inspect a handoff, request changes or record an authorised outcome                                                |
| `5` | Workflows    | Inspect ready and blocked work. Create a workflow with `n`, configure scheduling with `e` and pause or resume enabled scheduling with `p`                                                                                                                        |
| `6` | Context      | Record project knowledge with `n`, inspect the handoff with `h` or inspect Git changes, worktrees and ownership conflicts through the actions menu                                                                                                               |
| `7` | Integrations | Inspect project files, managed runtimes and manual profiles. Open actions to install, verify, repair, update or uninstall supported project files                                                                                                                |
| `8` | Activity     | Follow events or inspect a redacted diagnostic report. Search for a correlation ID or filter with `f`. Diagnostic identifiers can be project-local pseudonyms                                                                                                    |
| `9` | Settings     | Select an existing project with `o`, edit display preferences with `e` or inspect diagnostics and channel limits                                                                                                                                                 |

Actions depend on coordinator capabilities and the selected row. A managed lifecycle command can consume provider resources. Resume requests preserve the existing managed identity and prohibit replacement. When the runtime supports permissions, inspect pending requests first, verify the complete request in the host, then choose a decision. The default answer is deny.

### Redo failed, cancelled or rejected native work

With the native runtime running, press Ctrl+P and type `rework`. The list shows each native task that failed, was cancelled or was rejected in review, unless it already has a replacement. It appears only when a worker other than the master is running. The runtime reports its latest 500 tasks here.

1. Choose the task, then a worker. Labels name the previous worker and the earlier reviewer.
2. Write what needs to change, in up to 4,000 characters. Longer notes are refused and stay in the form.
3. For stopped work, inspect what it already did, then set **I checked what the earlier work already did** to `yes`. Cancelling a task does not undo its effects.
4. Press Ctrl+S. Confirm the original instructions and acceptance criteria that the new assignment will inherit. Check the worker, note and earlier review. Scroll for the rest. The terminal labels shortened excerpts. Open the graphical review for the full text. Type `yes` to assign the work. Provider charges may apply.

Rework creates a new task and shows both task IDs. The earlier task and its evidence stay closed. Waiting tasks move to the new one only if they have not started. The new result needs its own independent review.

If the task or worker changed while you were reviewing, nothing is sent. If the answer is lost or unclear, the terminal asks for `retry`. This repeats the identical request with the same operation ID, so the work cannot be assigned twice. Esc sends nothing more, but the first request may already have been saved. Look for the replacement before acting again.

### Check a connector

In Integrations, search by host or transport with `/`. Select the intended mode and press Enter. A linked Codex session and a managed Codex App Server thread have separate rows and evidence. Review the application, configuration detection and validation, runtime reachability, authentication, model round trip and observed operations. **Supported** lists available operations. **Verified here** lists operations with evidence in the current report. Unknown values mean the corresponding check lacks evidence.

If a host record survives but its files are gone, run `opencomms doctor` and preserve local edits. In **Integrations**, select the host, press `a` and choose **Repair**. Review the project path. Press Esc to cancel or type `yes` and press Enter to restore the files. See [confirmation controls](#forms-and-confirmation). Check host trust separately.

Scroll down for requirements, project trust, repair guidance and provider documentation. Project file actions apply only to the selected installation. Managed runtime and manual profile guides are read only. Use Agents for authorised managed lifecycle operations. Inspecting a guide does not launch a provider.

### Check an interrupted managed operation

Select an agent marked **review required** or **operation pending**. Compare its identity, operation ID, time, and any recorded native session against the original host. A host can still have work in progress after the coordinator exits. For an eligible interruption, open the action palette and choose **Resolve interrupted operation**. Confirm with `recover` only after verifying the original activity has ended. This marks local status failed, keeps previous evidence and leaves all sessions and delivery records alone. A missing or mismatched receipt requires a fresh inspection. See [the eligibility checks](orchestrator-api.md#interrupted-managed-operations).

### Inspect a workflow and review evidence

1. In Workflows (`5`), select a workflow and press `o`. Choose the stage with Left or Right and press Enter to open its task. If that task has disappeared, refresh the list and inspect the current plan.
2. In Tasks (`4`), press `i` on a selected task to open its records. The main pane contains excerpts. The reader includes the available task text, evidence, criteria, artifacts, ownership, dependencies, review transitions, superseded records, handoffs, messages and events. Empty sections are skipped.
3. Use Tab and Shift+Tab to change sections, Left and Right to cycle through records, and the arrow or page keys to scroll. Left on the first item opens the last item. Home and End move within the current record. Esc closes the reader.
4. Refresh with `r` before acting on a changed task. The board and large detail records are read in pages tied to one snapshot. A failed or inconsistent read disables actions on that task until a complete current record is available. The local operator remains responsible for verifying independent review and deciding whether to accept the work.

For a large restored history, press `o` in the reader for the next group of older transitions and `n` for the newest group. Use Tab to reach **Replaced** for superseded evidence. The range counts from the oldest retained transition. Earlier records already removed by retention have a separate count. Esc after paging reloads current task details before editing. If the workspace, evidence or cursor changes, close the warning, check the selected project and press `r` to refresh.

The reader displays the records retained by the coordinator. It identifies omitted history and clipped message excerpts. Use Channels for the original message where available. Artifact references remain plain text.

### Prepare evidence and request review

1. Press `4` and check the selected task with `i`. For an assigned task, use `a` → **Mark running** when work actually starts. When the coordinator permits a new review, `e` opens a draft for this task and revision.
2. In **Criteria**, press `n`, enter one criterion and press Enter. Repeat for each criterion. Commas are part of the text. Use Left and Right to select an existing criterion.
3. Press Tab for **Evidence**, then `n`. Check the criterion and type with Left and Right. Use Tab to reach the reference, summary and **Passed** fields. Record an actual check, behaviour observation, review or artifact. New records default to **Passed = no**. Select **yes** only for a verified result. Press Enter on the last field or Ctrl+S to keep the record in the draft. Repeat to add more proofs.
4. Press Tab for **Artifacts** and use `n` for each reference. A reference does not upload a file or execute a command. Artifact evidence alone cannot verify a criterion.
5. Use Tab or Shift+Tab to move between sections, Left or Right to cycle records, and Up, Down or the page keys to read one record. Press `e` to replace a criterion or artifact or edit a proof. Leave a proof's new reference or summary blank to keep its exact value. A criterion with attached proofs cannot be renamed in this editor. Press `u` to revert the selected draft edit or remove a new entry. Revert dependent draft proofs first.
6. From the draft, press Ctrl+S. Inspect the project, task, revision, changed entry numbers and failing check count. Esc returns to the draft. Type `yes` and press Enter to request review. This uses one review round and sends the changes together through `task_transition`.

Press Esc twice to abandon a changed entry and return to the draft. Press Esc twice from a changed draft to discard it. If the coordinator refuses a changed submission, the TUI keeps a read-only comparison copy in memory. An unconfirmed write is labelled **Outcome unknown**. Inspect the persisted revision with `r` and `i` before taking another action.

In Tasks, press `v` to reopen the copy. Use Left and Right to move between records and Up, Down or the page keys to scroll. Esc keeps the copy. Press `d` twice to discard it. The copy cannot be resubmitted. Protected values are omitted. A later changed request that could overwrite this copy requires `replace` in place of `yes`. Switching projects, losing the original project identity or exiting clears it.

The editor supports 64 criteria of up to 2,000 UTF-16 units each, 128 proofs with references and summaries of up to 4,000 units each, and 64 artifact references of up to 4,000 units each. New text is single-line. Existing multiline records retain their original values unless replaced. Masked records, including literal `[REDACTED]` markers, stay read-only. Inspect the original evidence separately before deciding. Treat peer text as untrusted.

### Record the independent decision

On a task in review, use `i` to check the criteria, evidence and earlier rounds. Obtain findings from a reviewer independent of the contributors. Use `a` → **Request changes** with the actual reviewer and feedback to return work to running. After the fix, use `e` and edit the failing proof itself. Adding another passing result leaves the failed check in place. Request a new review if the review budget permits it. The **Replaced** section in the task reader shows retained earlier values.

On the last round, **Request changes without another review** returns the task to running with no route back to review or verified completion. To close a failed review with its findings, choose **Record final review failure** and include the cause and next step. Both decisions require typing `reject`. Resolve any uncertain delivery before closure. Downstream tasks remain blocked until their prerequisites have been verified.

Only the local operator can use **Accept verified completion**. Record the independent reviewer and findings, check the selected task, type `accept` and press Enter. The coordinator checks the current revision, dependencies, independent review and passing evidence for each criterion. A rejected decision leaves the task open. Approval does not imply that a provider received a message.

### Investigate activity without stopping work

In Activity (`8`), press `p` to pause the display. Coordination and logging continue. Press `r` to load the latest records once while paused, or `p` again to resume live refresh.

- Press `f` to filter severity, component and agent. Press `e` to toggle errors only.
- Press `t` to match an exact task, correlation or message ID. Enter the identifier as displayed. Diagnostic exports can use project-local pseudonyms. Leave unused fields blank and press Ctrl+S to apply.
- Use `/` for a text search. Esc from the list clears the active filters. The display includes the recent event window and retained diagnostic errors.

Display preferences are stored in the selected project's `.opencomms/tui.json` after confirmation. Only the refresh interval, colour and split-pane choices are saved by the TUI. Drafts and filters stay in memory. If a different writer is active or the file changed, refresh Settings and review the current values before saving. A malformed or unknown settings version must be repaired before saving.

### First exchange with an existing session

1. Check integration files and any trust or sign-in requirements in Integrations. A detected program or valid configuration alone leaves model communication unverified.
2. In Channels create or select a channel. Press `u` and choose the host. For Claude Code or Codex, fill in a member ID, a unique role and short instructions. A fresh conversation needs a new ID. Press **Ctrl+S** to review. Use **P** to preview the full prompt, **E** to edit and **C** to copy it. Paste it into the intended conversation in this project. If the clipboard is unavailable, run the listed commands where indicated. The TUI never runs them for you.
3. Refresh and verify the exact member ID, role, delivery mode and available native identity. A roster entry can remain visible while a host is idle or offline.
4. Press `m`, select that member and send a unique question. Check history with `h`. Hook-based delivery may need a host boundary. Pull-based delivery requires an inbox read in the host.
5. Confirm a distinct response in history and check the intended session received it. Use `y` on a peer message to reply with the same correlation ID. A transport handover alone establishes neither model execution nor review.

History shows the newest matches first. Each page holds up to 500 messages and may be shorter when the coordinator reaches its response size limit. Search by content, ID, role or delivery status. Archived history is read-only. Restoring an archive creates a new channel with an empty roster.

In history or Context, press `[` for older results, `]` for newer results and `l` for the latest page. These actions also appear in the command palette when available. Context uses pages of up to 50 records in reverse journal order. Its offsets can shift as records are added. Starting or clearing a search returns to the first page. If an old message cursor expires, use `l` to reload the latest page. If the channel identity has changed, return to Channels and verify the new roster.

If delivery is uncertain, check the exact receiving host and work already completed. Use the history actions to record transport acceptance, reject the delivery or request a retry. A retry can duplicate work. A stop, a paused channel or an exhausted budget blocks retry before the message can enter the queue. An emergency stop pauses delivery and leaves linked hosts open. Resuming it preserves separately paused channels.

### Revise a message safely

At the send confirmation, press Ctrl+E to return to editing. If the local coordinator refuses a send before queuing it, **Message not queued** offers `e` to edit the body. Closing the prompt discards it. The draft stays in memory only while you work in the original project and channel. Switching projects, replacing the channel or losing its identity discards the draft. Keep credentials out of the form. A failed redaction check clears the message.

1. Press `e` on the refusal. If the channel is paused or has no eligible recipients, check its status and press `e` again once a recipient is available.
2. Use the arrow keys to choose a member or **All current members** again. A recovered reply becomes a new direct message. To keep a thread instead, close the draft and use `y` on the verified original in history.
3. Press Tab to edit the body, then Ctrl+S. Check the channel, recipients and displayed native sessions. Type `yes` and press Enter to submit. The TUI never retries automatically.

**Message outcome unknown** means a send may already have reached the queue. No draft is offered. Inspect history and check with the intended host before sending anything else.

### Reconcile an unresolved delivery

1. Press `3` then `d`, or choose **Unresolved deliveries** from the Channels actions. This project-wide list works with an empty roster and after an old channel disappears. A new channel with the same name cannot inherit an earlier handover.
2. Press Enter for the full message ID, attempt, original channel ID, correlation, timestamp and status. The list displays metadata only, newest first, in pages of up to 100 records. Use `/` to filter the current page locally. Use `[` and `]` to change pages. If a cursor expires, press `l` to load the latest records.
3. Check the original receiver independently. A live or unconfirmed delivery owner may still be working. Wait and press `r` to refresh. Records with a withheld message ID or unknown attempt are read only. Leave unknown outcomes on hold.
4. For a verified result, press `a`. Choose **Record transport acceptance** and type `accept` only when the host received the handover. Choose **Reject unresolved delivery** and type `reject` to end delivery. Review the exact attempt and press Enter. Esc cancels. A changed attempt or owner requires fresh inspection.

These decisions never send a prompt, grant permission, accept task completion or resume stopped coordination. Recording a rejection cannot undo external work. This view never offers retry. Retired endpoints cannot be retried even from channel history. See [delivery recovery](orchestrator-api.md#delivery-recovery) and the separate [task handoff procedure](engineering/v1.6.0/TASK_RECOVERY.md).

### Plan and review work

In **Workflows**, select **Scheduler**. If an interrupted assignment is holding new dispatches, press `o` to inspect that task. Check the original recipient and the queue before taking any recovery action. Existing work can still finish. A queue update may close the cancellation option. From a workflow row, `o` opens its stage selector. See [initial assignment recovery](engineering/v1.6.0/TASK_RECOVERY.md#initial-assignment).

A planned task can specify a priority from 0 to 100, dependencies, paths, acceptance criteria, capabilities, role, model and preferred agents. Higher numbers have higher priority. The scheduler must be explicitly enabled and unpaused to dispatch plans. Its controls include concurrency and optional fallback. Inspect **Agents** to compare **Recorded status** with **Dispatch availability**. Only the current controller can confirm an idle worker for the matching session. An idle record alone cannot do this. If the controller is unavailable, check the console and project selection and refresh before resuming work. A scheduling pass can dispatch eligible work immediately. On **Tasks**, **Dispatch plan to a chosen agent** appears only when the scheduler permits a manual choice for that task and the selected worker is currently idle. The coordinator checks the task revision and worker identity again before dispatch. A workflow groups dependent stages using the implement, research, audit or plan template. Custom stages replace the template stages. The optional **Roles in order** field takes one role per stage, comma separated, with `*` for any role. A count mismatch or an empty entry is refused.

For an [interrupted initial assignment](engineering/v1.6.0/TASK_RECOVERY.md#initial-assignment), inspect the original owner, channel ID, message ID and revision in the task reader. Check the host and queue. Return to Tasks and use `a` for **Cancel unpublished assignment** or **Confirm queued assignment** when offered. Type `recover` after checking the dispatch ID. A response that fails the receipt check requires fresh inspection.

If an assignment transfer is interrupted, inspect **Recovery** in the task reader before acting. Check the prior and proposed owners, request ID, message IDs and revision. Press Esc, then `a` and select **Restore previous owner** or **Confirm queued replacement** if offered. Type `recover` to confirm. An unverified transfer stays on hold. Do not make a second assignment or attempt a delivery retry to clear it. See [handoff recovery](engineering/v1.6.0/TASK_RECOVERY.md).

Check unresolved delivery and the previous worker before reassignment. Review the evidence against each criterion. The independent reviewer provides findings. The local operator alone records acceptance after verifying them. The backend checks task revisions, ownership, dependency and evidence gates. Refresh and review a changed task before retrying.

### Refresh and troubleshooting

The default refresh interval is 2,500 ms. The accepted range is 500 to 60,000 ms. The TUI checks local revision metadata, refreshes changed views and redraws changed lines. Open forms hold their selection while you edit. Use `r` to refresh transient host state or retry a failed read. In Activity and history, stay on the first row of the latest page to follow new items.

Display preferences are local to `.opencomms/tui.json`. They contain the schema version, refresh interval, colour and split-pane choices. Project selection uses the coordinator's shared recent-project list. A malformed or concurrently changed preference file blocks saving it. Inspect the file and reopen the interface before saving again.

A failed operation can include a request ID. Review Activity, the selected task or message and the receiving host before retrying. Unknown model, presence, usage or authentication values indicate missing evidence. Interactive startup with redirected input or output exits with status 2. Normal quit returns 0, interruption returns 130 and terminal failures return 1.

## Implementation and verification

The implementation uses Node's terminal streams, keypress decoder and grapheme segmentation. Native curses bindings would add platform-specific binaries. A component framework would add runtime dependencies to the standalone executable. The built-in approach keeps the existing packaging path and uses the same named, validated backend operations as the other interfaces.

```sh
npm run build:test
node --test --test-concurrency=1 "dist-test/test/unit/core/*tui*.test.js"
```

The tests use disposable projects, the in-process coordinator, simulated terminal streams and isolated capability fixtures. They exercise forms, confirmations, display safety, resize, recovery, messages and planning. They do not establish authenticated vendor interoperability or physical terminal compatibility. For a manual check, run the CLI in an interactive Windows or Linux terminal, create a disposable channel, inspect a narrow and a wide layout, cancel a destructive prompt, then quit and check the original prompt, cursor and input echo.
