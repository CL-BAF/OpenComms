# Upgrade and recover an OpenComms project

This guide covers existing 2.0 development workspaces, the public v1.5.0 build (`8a6d8de`) to v2.1.0, older single-host projects and a controlled return to an earlier installation. **Keep the original project directory, previous software and a complete private copy of the project state.** Upgrading a package and recovering a project are separate operations.

## Windows desktop and terminal

Version 2.1.0 separates the Windows desktop installer from the terminal command. Check [the downloads and their checksums](WINDOWS_RELEASE.md) first.

1. Close the old coordinator after accounting for pending work. Preserve the original installer, registration files and private project data.
2. For the desktop, run `OpenComms-GUI-Setup-2.1.0.exe`. For terminal access, follow [Windows CLI setup](INSTALLATION.md#windows-cli) with `opencomms-2.1.0.tgz`. You can use either interface independently.
3. In PowerShell, check the npm launcher directly before changing PATH or removing an older copy.

```powershell
$command = Join-Path (npm.cmd prefix --global) 'opencomms.cmd'
& $command version
& $command tui --help
Get-Command opencomms -All
```

Inspect saved MCP configurations, hooks, service commands and shortcuts that use absolute paths to an older CLI. Update only entries you own. Keep any previous installation until you confirm the new path and a test delivery. Leave the desktop coordinator in its installation folder. To roll back, keep a separate copy of any new state and use the [recovery procedure](#return-to-an-earlier-build).

## Upgrade an existing 2.0 development workspace

1. Record the running build, absolute profile path, selected projects, active agents and pending work. Stop new dispatch. Resolve uncertain sends and tool actions with their owners. Stop foreground listeners and runtimes through their owning applications. Exit old consoles before opening the same stores with another build.
2. Make private, consistent backups of each project’s `.opencomms` directory, any retained `.opencode-comms` migration directory and the operator profile. Include runtime settings, journals and credential references. Keys in an operating-system vault can remain tied to that account or machine. Keep backups outside repositories and separate from the active profile.
3. Verify the installation with `opencomms version`. Use `opencomms init --status --project "/path/to/project" --json` to inspect the original project and `opencomms network status --json` under the intended operator account. These are different checks. Leave push receivers bound to their original host identities. Start or pair a receiver in the correct session if required.
4. Review the [native runtime](RUNTIME.md) before startup. Recheck saved model destinations, provider keys, permission rules, tasks awaiting review and any held context. A fresh observation is safer than retrying an unconfirmed write. Use the current settings revision for a conditional edit. [Service registry](CLI.md#review-and-recover-the-workspace-registry) recovery remains a separate, explicit operation.
5. Decide whether you want cross-project communication. The original project store remains usable on its own. No network node, peer trust or subscription is inferred from a project, service grant, model key, session pin, channel name or directory. There is no bulk conversion of project history into network messages.
6. For a new node follow [Network setup](NETWORK_SETUP.md). If status shows a node, verify its ID before starting it. Register an identity for each intended participant, create each `domain/room` channel and review membership explicitly. Reconnect clients with their own credential paths. Verify both a permitted delivery and denial for an unrelated identity before expanding access.

Existing native conversation files need no conversion. Earlier turns without evidence of the original request retain their visible answers and tool calls. The Anthropic adapter omits unverified native blocks. A master’s deployment notes are carried as data. Check the [runtime history rules](RUNTIME.md#runtime-status-and-conversation-history) before resuming a worker whose template has changed.

### Check native runtime state before downgrading

The native task file `.opencomms/runtime/state.json` has its own schema. Check it separately from `.opencomms/state.json` and `.opencomms/orchestrator.json`. New writes can advance the runtime format directly to the version they need. A later edit or cleanup does not lower it.

| Native schema | What can advance the file to this version |
| --- | --- |
| 1 | Original native agent, message and task records |
| 2 | A provider attempt reserves usage in the ledger |
| 3 | An assignment, dispatch or assignment receipt is saved |
| 4 | A task operation, note or instruction revision is recorded |
| 5 | An operator or master cancels or fails a task |
| 6 | A worker claims a dispatch |

Review any held context and the actual provider destination before resuming. A saved assignment or cancellation may protect against repeating real work. Never change a schema number by hand, remove receipts or delete a `requires` entry. If an older build refuses the file, stop and follow [the rollback procedure](#return-to-an-earlier-build). The [upgrade rehearsal](DEVELOPMENT.md#rehearse-a-native-runtime-upgrade) uses only disposable projects.

### Restore or roll back a network profile

A profile is the identity of one node. Do not operate two copies of it or merge its files with a new node. Before recovery, isolate the old listener, preserve evidence and confirm any in-flight deliveries with the other administrator. For an interrupted initialization or stale listener use the [built-in recovery review](NETWORK_SETUP.md#troubleshooting-and-recovery) first.

Use a consistent private backup only after reviewing its age, ownership and security implications. A restore can revive revoked permissions or omit delivery receipts. Keep the listener stopped while comparing grants and audit history. Retire exposed links on both nodes, rotate affected credentials and reconcile pending work with the receiving party before resuming. If the original node or its records cannot be trusted, use a fresh profile and identity, enroll again and review new grants. Earlier builds without API v1 should leave this profile offline. The project rollback steps below do not migrate network state.

## What changes on disk

If you used the v1.6.0 candidate, v2.1.0 keeps both journal schema numbers and existing membership modes. A member that opts into [linked push](LINKED_PUSH.md) can store a pending pairing, the selected foreground receiver and a notification reference on queued mail. Finish or inspect outstanding handovers before changing builds. Use `linked unwatch` in the original session to disable push before returning to a build that only understands pull.

| Record                                    | v1.5.0                                                 | v2.1.0                                                                                                                                                                                                                 |
| ----------------------------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.opencomms/state.json`                   | Channel schema 2                                       | Still 2. Adds a project binding, membership and delivery identity, emergency stop tracking and the `uncertain` delivery state.                                                                                         |
| `.opencomms/orchestrator.json`            | Orchestrator schema 1, task and team template schema 1 | Same version numbers. Adds project binding, optional scheduling, workflow stages, evidence history, assignment and transfer checkpoints and recovery records. Missing scheduling settings grant no automatic dispatch. |
| `.opencomms/archives/`                    | Schema 1, one file per saved channel ID                | Schema 1 with project checks. Legacy archives can lack a binding. A saved archive is separate from the live state backup.                                                                                              |
| `.opencomms/pins/` and host configuration | Member registration, sometimes only a name and host    | Per-member project and optional native-session binding. An existing member name alone cannot identify the active host conversation.                                                                                    |
| Project writes                            | Some orchestration writers used their own lock         | Both stores use the same project lock. Each document is replaced individually. There is no transaction spanning every file.                                                                                            |

Schema numbers describe a document format. They do **not** guarantee older readers understand later fields, stop conditions, task journals or recovery holds. Never run different versions against the same active workspace.

## Before changing versions

1. Identify the exact project root, Git worktree, package or standalone version, coordinator and copies of OpenComms loaded in each host. Record current channel IDs, task owners, paused channels, unresolved handovers and the original host sessions privately. Keep credentials, owner tokens and private session IDs out of Git.
2. Stop accepting new work. Have the participants finish or explicitly account for existing tasks. Check outstanding messages at the original receivers. If a handover might have reached a host, do not resend it. Leave the work on hold until the outcome can be established.
3. Stop the project's old writers. Include the browser server, native coordinator, background integrations, plugin and hook activity. Keep the user-owned conversations intact. If a running host cannot safely unload or pause an older writer, defer the cutover. Preserve a working path back to that coordinator while testing the candidate on a disposable project.
4. Use a trusted local backup method to save the project, uncommitted work and worktrees, all of `.opencomms/`, any `.opencode-comms/`, host configuration and the prior matching integration files. Include archives and pins. Keep this copy outside the live tree in private storage. Verify that it can be read and compare file sizes and hashes before proceeding.
5. Preserve the previous software and its matching installation instructions. Use a disposable project to rehearse the upgrade. Do not operate on a copied live state tree at a different path or redirect a live host into the rehearsal.

**The original v1.5.0 CLI has no `backup` command.** Make the independent copy first. A Git checkout cannot recover ignored state, consumer-side actions or unsaved work.

## Move a v1.5.0 project to v2.1.0

1. Use the reviewed v2.1.0 build for your installation method. Verify `opencomms version` and which executable the shell resolves. The npm build requires Node.js 22.14.0 or newer. Host-side Node scripts can still need Node when the coordinator is standalone. The public OpenCode plugin targets V1, `>=1.18.0 <2`. Keep a desktop shell and coordinator from the same build.
2. From the original project root, run the candidate's read-only checks before normal operation.

   ```sh
   opencomms doctor --project . --json
   opencomms diagnostics --project . --json
   opencomms init --status --project . --json
   ```

   Inspect both document statuses, detected integration versions, pending, in-flight and uncertain counts, identity conflicts and any existing stop. Keep the reports private. `doctor --fix` changes supported installations. Review its scope separately.

3. If the project has valid current-format documents, make additional verified snapshots with `opencomms backup --project . --json`. Retain its output with the independent copy. A project with only the old `.opencode-comms/` directory follows the [legacy path](#import-a-legacy-schema-1-channel-file).
4. Review the original root and worktree before allowing a write. A successful save can record a binding derived from the canonical absolute path. Existing bound records from another location are refused. Do not strip a binding, edit a native ID, rename backups or move state between worktrees to remove a refusal.
5. Review **Integrations** or [project setup](ONBOARDING.md) for each host. Update the project files using the selected build. Keep custom settings and inspect file changes before granting trust. Reload only through supported host controls. A running MCP server or loaded plugin can still use its previous code. An installed hook cannot retroactively replay a session-start event.
6. Compare each OpenComms member to its original host and channel. For an existing Claude Code or Codex member that needs native binding, use the same member name and the [existing-session instructions](GUI.md#coordinate-two-existing-sessions). An additional member can need its own host configuration. An existing different binding requires separate, explicit review of the prior session and outstanding deliveries. Never use a guessed ID.
7. Inspect the channel timeline and task journal. Review [interrupted dispatch and handoffs](engineering/v1.6.0/TASK_RECOVERY.md) and resolve uncertain deliveries before releasing new work. Confirm two-way communication with a [fresh challenge and reply](ONBOARDING.md#confirm-a-real-exchange). Recheck managed session ownership and current availability, then review policy before intentionally enabling scheduling. Enabling it can dispatch existing plans and consume provider quota.

### Legacy state without a project binding

Some v1.5.0 files are structurally valid but contain no `project_binding`. Older orchestrator documents also have to match the local node derived from their original worktree. Unbound legacy state provides less evidence of origin than a bound file. Check its provenance separately.

The `linked` command checks the native session, its member pin **and** the project document. Ordinary channel updates and member registration preserve the unbound state of an older document. A newly created v2.1.0 document receives its binding on first save. If `doctor` or `init --status` reports that the project needs review, the local operator can bind it without joining, pausing or recreating a channel.

1. Confirm that this is the original checkout. Use the exact original path spelling, including capitalization on Windows, because older local node records can depend on it. Preserve the old files and keep linked conversations open. Stop competing writers. Check the original receiving hosts for outstanding deliveries.
2. From the original root, run the read-only preview.

   ```sh
   opencomms init --bind-project --project . --json
   ```

3. Check the reported directory and channel count against the project you reviewed. A `bound` result needs no change. For `review_required`, use the returned `revision` from this exact checkout in place of `REVIEWED_REVISION`.

   ```sh
   opencomms init --bind-project --project . --revision REVIEWED_REVISION --confirm --json
   opencomms doctor --project . --json
   ```

4. Keep the reported private backup. A changed project or document needs a fresh review. The operation checks the absolute worktree of every channel, refuses in-flight delivery or a possible schema 1 import over empty channels and adds only the root binding. Existing schema 2 activity takes precedence over an old schema 1 directory. Keep both directories intact. It leaves the orchestration journal, emergency stop, memberships, pins and retained envelopes unchanged. The revision identifies a reviewed file. It cannot establish who originally wrote that file.
5. Recheck the current host pin. Join only from the original host if the member is absent. Older pending messages may lack the recipient evidence needed for a linked preview or pull. Check the original recipient and preserve unresolved entries for review.

If the project was moved, the worktree is missing or a different root is recorded, keep both copies and return to the original directory. Do not edit JSON, switch conversations or force a fresh channel to get past a binding refusal.

## Import a legacy schema 1 channel file

The old layout is `.opencode-comms/state.json`. **Schema 1 in that directory is different from the current orchestrator's schema 1.** Check and copy the original file before the first normal channel-store load. Read-only diagnostic inspection alone does not perform the import.

[StateStore](../src/core/store.ts) checks for a legacy file when `.opencomms/MIGRATED_FROM_V1` is absent. The marker records the decision for this project. Keep it with the state directory during backup and recovery.

- An existing active schema 2 conversation takes precedence. If a legacy file is present, the first normal channel-store load records `skipped_at` and `reason` set to `existing-v2` under the project lock. The legacy file stays untouched and no legacy members or mail enter the project. The same rule applies before and after the operator binds the project. Archiving the last live channel later cannot reactivate that old queue. A binding preview or diagnostic check leaves the decision pending.
- If recording that decision fails, the load stops before returning the state for changes. Preserve both directories, check file access and storage, then retry from the same checkout. Never create, replace or remove the marker manually.
- An automatic merge is possible only for an inert current document with no membership, messages, nonempty queues, delivery receipts or emergency coordination state, and only active, unpaused placeholders. Valid legacy channels replace same-name placeholders. Unrelated empty placeholders are retained.
- The importer preserves the original legacy bytes as `.opencomms/state.v1.bak.json` and, for the placeholder case, the former current file as `state.v2.empty.bak.json`. A pre-existing backup with different bytes blocks migration. The original legacy file remains in place.
- The imported members use the legacy host label, CLI surface, push delivery, original session identity and a five-minute age window. The importer carries over channels, retained messages, queues and timer data. It fills missing defaults and converts older role-keyed timer data where possible. It records a migration notice.
- The importer writes schema 2 with `migrated_from_v1` before creating the marker. If that final marker write is interrupted, a later load can recreate it from the imported document without importing the old channels again. Never delete the marker to force another import.
- Invalid legacy input is left alone. With no current document a load can return an empty in-memory state and an error notice. **Stop if expected channels are missing.** Preserve both directories and resolve the source problem before creating new work. A malformed current document instead requires recovery.

The migration copies are separate from the scoped recovery snapshots below. The CLI will refuse a legacy backup name as a `restore` source.

## Pending managed operations

New creation and lifecycle records retain a temporary coordinator process ID to support [manual recovery](orchestrator-api.md#interrupted-managed-operations). A process ID is neither a provider identity nor proof that a session ended. New clients keep legacy operations with no owner evidence on hold. Keep the old coordinator, private runtime receipts and project backups available during an upgrade. A previous release may be unable to interpret these decisions. Never run it as a concurrent writer.

## Extend project history

A standard project retains 2,000 tasks and 500 context records. Completed tasks, cancellations and superseded context keep their history. Backups and channel archives do not release journal slots. Check capacity before a large workflow.

```sh
opencomms capacity --project . --json
```

`capacity` reports persisted task, context and encoded journal usage. `available_task_slots` includes the effect of eligible legacy assignments waiting in the channel store. It returns null if the required project documents cannot be verified. Counts describe a snapshot. Other writers, the 256 MiB document ceiling or available disk space can still prevent a write. Keep large proofs in private project files and store references.

The operator can opt into **4,000 retained tasks and 1,000 context records** on an existing journal. There are still at most **2,000 open work slots**, separate from dispatch concurrency. A workflow needs one slot per stage. Final cancellation, failure and verified completion release a work slot if no assignment or handoff is left unresolved. A failure never satisfies a dependency.

1. Stop older writers, including old coordinator copies and host integrations that can access the same project. Keep a complete copy as described above. Use matching builds for all later reads and writes.
2. Check `can_extend` and review the selected directory. Resolve any binding, recovery or permission issue first.
3. To accept the change, run `opencomms capacity --project . --extend --confirm --json`. The command rechecks the project under its lease, creates and verifies content-addressed snapshots of the journal and the channel store if present, then saves `journal_capacity: "extended_v1"` in the journal. It does not start scheduling or process waiting messages.
4. Keep the returned private backup names and digests together. Recheck with `opencomms capacity` and `opencomms doctor`. Repeating the change after it succeeded leaves the files untouched.

If the result is uncertain, inspect the current limits before taking action. There is no automatic shrink or deletion. To reverse the change, first preserve newer work. Use the matching build and the [recovery procedure](#backups-and-recovery) with a verified snapshot from before extension. For a version downgrade, follow [returning to an earlier build](#return-to-an-earlier-build). An old build can reject or misinterpret an extended journal.

## Backups and recovery

### Know what was captured

`opencomms backup --project . --json` checks both present documents under one project lock. Use `--store state` or `--store orchestrator` for one. The result lists `backups` with `store`, `file`, `sha256` and `size_bytes`, plus `absent`. A selected damaged or foreign document, unsafe file or no documents to copy can cause refusal. Check every result. Two files are written individually, so an interrupted run can leave only one copy.

The backup contains the exact validated bytes from disk. Identical snapshots can share a file. Current names have the form `state.backup.<project-scope>.<sha256>.json` or `orchestrator.backup.<project-scope>.<sha256>.json` inside `.opencomms/`. The scope is tied to the project path. A digest detects changes to the bytes. Protect the source and retained digest independently. These local copies contain private project data and may include owner credentials. They exclude archives, logs, pins, host settings and working files.

If the application rejects a current document, a normal load can retain its bytes in a content-addressed `unreadable` or `rejected` file and return a stopped recovery view. Read-only diagnostics do not create those copies. A path, permission or size failure may prevent any recovery copy. The 256 MiB per-document ceiling is independent of the record counts. Never treat a recovery view as an empty project, delete the lock to force access or start editing saved JSON.

### Oversized task histories

The normal task journal keeps the newest 64 transitions subject to a 12,000,000-byte budget for their encoded entries. Ordinary eviction increases `history_omitted`. Keep essential artifacts privately outside that rolling history. Increasing project capacity does not change the per-task budget.

An older or restored record may have more retained proof bytes. Before editing, use `opencomms task show <task-id> --detail --history --json` and follow the [history cursor](CLI.md#assignment-progress-and-review). Use **Older transitions** in the GUI or `i` and `o` in the TUI. If one individual transition is too large to page, make a private orchestrator backup for offline review.

When a valid execution transition first reduces an already oversized history, the coordinator verifies a content-addressed backup of the exact orchestration document under the project lock. A `task_history_preserved` event identifies it. If the backup cannot be verified, the transition stops before cancelling queued mail or saving the new task. This safeguard does not create a separate backup for each ordinary retention cut or back up the channel store.

### Restore only after reconciling work

1. Stop coordinators, service activity and managed runtimes safely. Preserve an independent copy of the current files, even damaged ones. Check both stores and the original hosts. The guard refuses visible in-flight or uncertain deliveries and unfinished dispatches or transfers. Restoring the journal also requires no running tasks, pending managed lifecycle operations or active managed agents. Damaged or missing bytes can hide activity from these checks.
2. Identify which **one** document needs recovery. Match the original project, store, exact filename and trusted digest. Use the [restore syntax](ONBOARDING.md#back-up-and-recover). Pass the basename inside `.opencomms/`, never an absolute path. The CLI accepts scoped `backup` and `pre-restore` files for that store and requires `--confirm`. An invalid retained copy may be useful for diagnosis without being eligible for restoration.
3. Restore preserves the previous bytes when present and stops coordination in the replaced document. It leaves the other file and real host processes unchanged. Inspect both documents again. Replacing both files is **not** an atomic rollback. Restoring queued state can introduce holds that prevent a second restore. Never acknowledge or reject an unknown delivery merely to clear this guard.
4. Check the effects for the selected store.

   | Restored document     | Required checks before authorising a resume                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
   | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | Channel state         | Pending and in-flight envelopes become `uncertain`. Existing uncertain outcomes stay unresolved. The queue is cleared. Check the original receivers and attempts. A retired or unproven route cannot be retried. Use [orphan recovery](engineering/v1.6.0/ORPHAN_RECOVERY.md) for a missing channel.                                                                                                                                                                                                                                                                   |
   | Orchestration journal | Managed records are marked stopped. Previous remote approvals and grants are cleared, pairing requests and codes are reset and the owner token rotates. Scheduling and fallback are off. Ordinary restored plans require confirmation. Interrupted assignments and handoffs retain their exact checkpoint under the operator hold. Review [pending decisions](engineering/v1.6.0/TASK_RECOVERY.md) before resuming. Resumption changes the channel file and can invalidate proof of non-publication. Check whether any work already ran, including after the snapshot. |

5. Check host identity, current channel IDs, independent review records, dependencies and ownership against the actual work. Reapprove trust only when justified. Resume coordination deliberately with an operator console. Recheck individual channel pauses. During a stop, a verified acceptance or rejection can still be recorded against healthy channel state. Review any permitted retry separately after resuming coordination and checking the remaining budget. Managed relaunch and automatic scheduling need their own decisions.

If a restore reports that the write happened but the stop could not be confirmed, keep writers stopped. Inspect the files and reread the current state before any further change.

### A project lock that never clears

After a crash, commands that write the project can keep failing with `OpenComms timed out waiting for .state.lock. Check the active owner and retry.` after waiting five seconds. Some synchronous CLI saves instead report `OpenComms project is busy. Retry after the active writer finishes.` If the recorded process is actually gone, a new writer recovers the lock automatically. This section applies when the lock survives because its process ID now belongs to an unrelated process.

OpenComms will not remove such a lock automatically. Age alone cannot prove that the owner is gone, and a reused process ID looks alive. Automatic removal could evict a live writer and lose state.

1. Stop every OpenComms process and linked host session for this project, including the browser server, native coordinator, background integrations, plugin, hook and MCP activity. Wait until all of them have exited.
2. Read the token inside `.opencomms/.state.lock`. It has the form `pid@time@nonce`. The first number is the process ID that took the lock. Confirm that this process is not a running OpenComms coordinator, plugin host or CLI for this project before going further.
3. Remove only `.opencomms/.state.lock`. Do not remove or edit any other file under `.opencomms/` as part of this step.
4. Run `opencomms doctor --project . --json`. Check the reported uncertain handovers at the original receiving hosts before resuming work.

The only other leftovers that are safe to remove are `.oc.*.tmp` staging files and `.state.lock.reap-*` folders from a hard crash, and only once no OpenComms process is running.

## Return to an earlier build

There is no automatic backwards converter. The previous reader may ignore a delivery hold or emergency gate, requeue a handover or write state without a new identity field. Even successful parsing cannot prove a safe downgrade.

- **Before any candidate writes**, verify the state and configuration hashes still match the pre-upgrade copy. Restore the earlier application together with its matching plugin, MCP, hook and desktop components. Resume only after checking the original channel, session and project.
- **After any candidate writes**, first stop activity, preserve the complete current tree separately and reconcile work performed since the earlier backup. Provider actions and edits survive a state rollback. Prefer repairing the current version. If the operator chooses to revert, recover the complete matching pre-upgrade snapshot to the original location while all writers are stopped. Preserve later edits, evidence and messages separately. Never give an older build the newer live stores or merge the two JSON histories. If no coherent prior snapshot exists, keep the new state and seek project-specific recovery.
- **For a schema 1 return**, preserve the complete schema 2 tree and the legacy directory. Check the untouched original against the saved pre-import copy before using the original software. Activity after import exists only in the newer history. Do not overwrite an independently changed legacy file.

## Verification scope

An isolated fixture generated by the public `8a6d8de` engine and stores was opened by `f424968`. Both pre-write snapshots matched the original bytes. The new build preserved the owner credential on load, disabled automatic scheduling by default and held a legacy in-flight message without replay. Outstanding delivery blocked both restores. After an explicit fixture resolution, journal restoration rotated the owner credential and channel restoration put both old pending and in-flight records on hold with an empty queue. This exercise used synthetic local records and no provider accounts.

A second fixture used the original v1.5.0 store and member registration, then the new CLI. It reproduced the join refusal with a scoped pin and unbound state. After the read-only review and explicit confirmation, the original backup bytes, pins and orchestration journal matched, and the synthetic member joined exactly once. The [binding regression suite](../test/unit/core/project-binding.test.ts) covers stale approvals, conflicting backups and outstanding handovers.

Regression sources include [legacy cutover](../test/unit/core/migration.test.ts), [verified backups and recovery](../test/unit/core/onboarding-recovery.test.ts), [emergency coordination](../test/unit/core/coordination-state.test.ts) and [scheduler lifecycle](../test/unit/core/scheduler-lifecycle.test.ts). See the [architecture](ARCHITECTURE.md) and [delivery protocol](PROTOCOL.md) for the underlying checks.
