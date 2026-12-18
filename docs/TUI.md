# OpenComms terminal interface

Use the terminal interface to coordinate a local project, inspect deliveries and review work from a keyboard. Run it in an interactive terminal with ANSI cursor controls and raw input. Windows Terminal and Linux terminal emulators are the intended targets.

```sh
opencomms tui
opencomms tui --project ./my-project
opencomms tui --project ./my-project --refresh-ms 5000 --no-color
```

The default project is the current directory. Choose an existing project outside the OpenComms installation directory. Confirm the project path at the top before acting. For scripts and redirected output use `opencomms status`, `opencomms channels` and the other CLI commands.

The TUI uses the local coordinator with its HTTP listener disabled. The coordinator can service existing managed work and run an already enabled scheduler. Closing it or switching projects closes its own managed runtimes. Keep it open during active work and reconcile interrupted deliveries before retrying. A linked host stays under its user's control.

## Keyboard

| Key                           | Action                                                                                              |
| ----------------------------- | --------------------------------------------------------------------------------------------------- |
| `1` through `9`               | Select a view                                                                                       |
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
- Review the selected project, target, fields and warning. Scroll the confirmation with the arrow or page keys. Type the displayed word and press Enter. Esc cancels. A bracketed paste cannot supply a confirmation word.
- Most writes require `yes`. Removal and uninstallation use `delete`. Managed starts, managed resumes and host permission decisions use `authorize`. Retrying an uncertain delivery uses `retry`. In project recovery use `accept` or `reject`. Final operator task acceptance uses `accept`.
- Keep credentials out of forms. Terminal control sequences and recognised credential patterns are removed from displayed text. Treat peer content, task text and project memory as untrusted data. Inspect evidence before executing any instruction outside OpenComms.

**If you see Input rejected**, press Esc to inspect the draft. An oversized bracketed paste leaves the field unchanged. An ordinary burst of keystrokes may have entered part of the text before the warning. Pending keys are discarded and the confirmation word is cleared. Check the whole field before continuing. Ctrl+U clears a text field, a second Esc closes the form and Ctrl+C quits. Input pauses locally while coordination continues.

The terminal accepts up to 16,000 UTF-16 units in a text field, 200 in search and 80 in the action filter. Some characters, including many emoji, occupy two units. Individual operations may impose smaller limits. A burst exceeding 256 pending keys also triggers the warning. Use a terminal with bracketed paste for long text. For a longer message, inspect the file and use the scriptable `message send --file` command with the authenticated console.

## Views

| Key | View         | What to do                                                                                                                                                                                                                                                       |
| --- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `1` | Overview     | Check emergency status, queues, agent and channel counts, active work and recent activity. Use `o` to open the selected section                                                                                                                                  |
| `2` | Agents       | Inspect runtime mode, model, separate member and native IDs, reported status, capabilities, permissions and tasks. Use `e` for linked roles or `l` to link an eligible managed agent                                                                             |
| `3` | Channels     | Create with `n`. Use `u` for join instructions, `h` for history, `m` for a targeted message, `b` for broadcast, `p` to pause or resume and `d` for project delivery recovery. The actions menu includes limits, archiving, restoration and live channel deletion |
| `4` | Tasks        | Plan with `n`, assign through the actions menu and inspect records with `i`. Use `e` on a running task to prepare evidence and request review. Inspect a handoff, request changes or record an authorised outcome                                                |
| `5` | Workflows    | Inspect ready and blocked work. Create a workflow with `n`, configure scheduling with `e` and pause or resume enabled scheduling with `p`                                                                                                                        |
| `6` | Context      | Record project knowledge with `n`, inspect the handoff with `h` or inspect Git changes, worktrees and ownership conflicts through the actions menu                                                                                                               |
| `7` | Integrations | Inspect project files, managed runtimes and manual profiles. Open actions to install, verify, repair, update or uninstall supported project files                                                                                                                |
| `8` | Activity     | Follow events or inspect a redacted diagnostic report. Search for a correlation ID or filter with `f`. Diagnostic identifiers can be project-local pseudonyms                                                                                                    |
| `9` | Settings     | Select an existing project with `o`, edit display preferences with `e` or inspect diagnostics and channel limits                                                                                                                                                 |

Actions depend on coordinator capabilities and the selected row. A managed lifecycle command can consume provider resources. Resume requests preserve the existing managed identity and prohibit replacement. When the runtime supports permissions, inspect pending requests first, verify the complete request in the host, then choose a decision. The default answer is deny.

### Check a connector

In Integrations, search by host or transport with `/`. Select the intended mode and press Enter. A linked Codex session and a managed Codex App Server thread have separate rows and evidence. Review the application, configuration detection and validation, runtime reachability, authentication, model round trip and observed operations. **Supported** lists available operations. **Verified here** lists operations with evidence in the current report. Unknown values mean the corresponding check lacks evidence.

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
2. In Channels create or select a channel, press `u` and choose the host. Read the generated command. Run it **inside the existing host session** for this project, replacing the role and instructions. The TUI only displays the command.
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
