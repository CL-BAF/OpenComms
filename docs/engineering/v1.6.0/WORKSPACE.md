# Workspace changes and managed Git checkouts

## Inspect the selected project

Run `opencomms workspace changes --project . --json` from the selected project with its authenticated local console running. The explicit project path lets the CLI check that the console is operating on the intended directory. In the TUI choose **Inspect workspace changes**. In the browser or desktop console open **Git & ownership** and choose **Inspect now** after editing files.

These surfaces use the operator's `workspace_changes` operation, exposed over HTTP as `GET /api/workspace/changes`. The operation takes no arguments. The backend chooses the active repository and obtains the existing project task records. Select the Git root or a registered linked checkout. A nested directory without its own Git metadata is refused. Selecting an independent nested repository scopes the report to that repository. The operation reports the canonical project root, current branch and HEAD. A detached checkout has a null branch. A repository without a first commit has a null HEAD.

Changes use [Git porcelain v2 status](https://git-scm.com/docs/git-status#_porcelain_format_version_2). The two positions describe the index and working tree. For example, `M.` means staged changes and `.M` means unstaged changes. `??` marks an untracked path. Renames can appear as an addition and a deletion. Private OpenComms state and selected credential-like names are omitted.

| Field                          | Interpretation                                                                                                                                                                                    |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `branch_state`                 | The project and each checkout report `named`, `detached` or `unknown`. Unknown covers missing and withheld branch names. Check Git locally if the branch is unknown.                              |
| `changed`                      | Project-relative paths with status, worktree, staged and unstaged line counts, active advisory owners, task IDs and conflict indicators. Binary counts are null.                                  |
| `claims_available`             | On each change and conflict, false means the task journal is unavailable or the literal path cannot be represented by a task claim. Empty owner lists then carry no ownership information.        |
| `worktrees`                    | The selected checkout (`.`) and verified managed checkouts under its own agents directory, keyed by relative path and agent ID. External checkouts are outside this query.                        |
| `conflicts`                    | `git_unmerged` identifies unresolved index entries. `ownership_overlap` identifies multiple active task claims. `worktree_overlap` identifies potentially overlapping changes.                    |
| `patches`                      | Staged or unstaged review summaries with SHA-256 of Git's exact zero-context patch bytes, ordered paths and old/new line ranges. A hunk's `file_index` is zero-based. Source lines are discarded. |
| `commits`                      | Exact referenced commits found in the inspected checkout histories, with associated task IDs and changed-file statistics.                                                                         |
| `unresolved_commit_references` | Count of distinct exact references within the lookup budget that could not be resolved into commit summaries.                                                                                     |
| `task_state_available`         | False when the coordinator cannot provide a usable task journal. In that case, ownership, evidence and task conflicts are unknown and their arrays are empty.                                     |
| `partial`                      | A known omission or uncertainty affected the result. Inspect locally before drawing conclusions.                                                                                                  |

File claims are advisory and project-wide. A worker can still edit a path outside its assignment. Unassigned plans and terminal tasks do not reserve files. During an interrupted assignment or handoff, the reservation remains visible in `task_ids` and `uncertain_task_ids` on change and conflict rows. OpenComms withholds the proposed owner and flags the report as partial. Check the task journal and resolve the handoff through the operator controls before treating it as assigned. A recorded owner alone provides no evidence of agent availability or message delivery.

The browser and terminal quote filenames with leading or trailing whitespace, literal backslashes or quotation marks. The API retains the exact visible Git filename. If the task path parser would change or reject that filename, the report marks its ownership unknown and the snapshot partial. For example, a leading space in `" shared.txt"` identifies a different file from `shared.txt`. Review those paths locally before assigning related work. A path shared by two committed branches can carry both worktree and multiple-claim warnings even when the working trees have no local edits.

OpenComms compares changed filenames across all inspected pairs, including two managed checkouts when the selected root is clean. For different HEADs, it includes paths changed on either side since the pair's [Git merge base](https://git-scm.com/docs/git-merge-base). Missing or multiple best common ancestors leave that comparison incomplete. These warnings identify files worth reviewing. Git may still merge changes to different lines cleanly, or encounter conflicts outside the reported set. The feature never executes a merge, updates branches, stages files, deletes a worktree or sends a patch to another agent.

## Review task evidence

Record a full 40- or 64-character Git object ID in a current task artifact or evidence reference. The prefixes `git:`, `commit:` and `git:commit:` are supported. The coordinator matches up to 128 distinct references against the latest 256 commits reachable from each distinct inspected HEAD. Only IDs observed in local Git history can enter a subsequent statistics query. A shared commit is listed once against the first matching checkout. This shows reachability and supplies traceability. Task completion still requires the existing evidence and operator review process. Consult the task's transition history for superseded evidence.

OpenComms keeps file contents, raw diff text, author details, commit messages and Git error output out of the response. Use a trusted local Git client to inspect the complete diff, confirm the current branch and HEAD, and reconcile any concurrent edits before authorising further work. The status, history and patch observations occur separately. Refresh after edits.

## Explicit isolation

A managed launch can request `isolated_worktree: true`. The coordinator creates a [detached worktree](https://git-scm.com/docs/git-worktree) at `.opencomms/agents/<agent-id>/worktree` using the selected project's current commit. Local uncommitted changes remain in the source tree. Existing destinations, linked directory parents and paths outside the reserved layout are refused. The coordinator verifies the reciprocal Git registration, detached state and HEAD. If verification fails, inspect any retained checkout before retrying. Existing interactive sessions remain in their original worktrees. Create a matching OpenComms channel for the new workspace before linking its managed member.

## Local safety and limits

- Use a current, trusted native Git executable on an absolute PATH outside the project. Git 2.36 or newer is required for [boolean filesystem monitor configuration](https://git-scm.com/docs/git-config#Documentation/git-config.txt-corefsmonitor).
- The backend uses fixed argument arrays and a limited environment. It suppresses system and global Git configuration, optional index writes, external filesystem monitors, checkout hooks, submodule recursion, lazy fetching, external diffs and text conversion. Local [content filters](https://git-scm.com/docs/gitattributes#_filter) are disabled during inspection and managed checkout. A large-file pointer may remain a pointer. Status and patch statistics can differ from a normally configured client.
- Inspect repositories with local configuration includes, redirected worktrees, partial-clone configuration, alternate object stores or unsupported filter names in a trusted local Git client. OpenComms declines these configurations. Keep local Git metadata and executable paths operator-controlled.
- [Submodule changes and gitlink pointers](https://git-scm.com/docs/git-diff) are excluded, including staged pointer changes. A visible `.gitmodules` manifest or nested repository directory reported by Git triggers `partial`. A missing manifest can make submodule changes invisible. Inspect those separately. A clear report applies only to the supported scope.
- Each observation has a 5-second command timeout and a shared 15-second inspection deadline. Git output is bounded at 2 MiB per command. The response covers up to eight managed checkouts, 512 change rows, 512 conflicts, 128 hunks per patch summary and eight associated commit summaries. Additional response byte limits protect desktop IPC. A large patch can fall back to file totals.
- OpenComms inspects at most two managed checkouts at once and reuses immutable commit comparisons within one observation. Each refresh reads Git again. A mismatch between status paths and patch statistics marks the report partial. Concurrent edits to the same path can still race the observation. Read-only metadata does not prove a patch is correct or that a merge will succeed.

## Verification

Run these tests from the source root. All Git mutations in the fixtures use disposable repositories.

```sh
npm run build:test
node --test --test-concurrency=1 dist-test/test/unit/core/workspace-changes.test.js dist-test/test/unit/core/managed-create-safety.test.js
```

The original eight workspace tests passed on `ac69d9a`. Seven additional tests reproduced missed sibling overlaps, incomplete reporting of nested repository scope, uncertain assignments presented as owners, inaccurate patch ranges, silent omission of a linked agent directory, ambiguous merge bases and undisclosed submodule exclusions. All 15 workspace and three managed-creation tests passed after the changes in an isolated TypeScript build. Tests also compared a non-UTF-8 patch checksum against a separate direct Git diff. These tests exercised the backend on Windows. Live provider sessions, Linux, macOS and the user interfaces were outside this run.

## Local inspection timings

Windows x64 build 26200, AMD Ryzen 9 9950X3D2, Node 22.14.0 and Git 2.56.1.windows.1. Two runs compared isolated builds of `ac69d9a` and the workspace changes in opposite orders. Each fixture had one tracked file, an unchanged project checkout, four detached managed worktrees and one unreachable commit reference. The second scenario added a distinct commit changing the same file in each managed checkout.

The timer measured `workspaceChanges` from call to resolution, including child Git processes. Each scenario used one warm-up per build and run, then three observations. The table gives medians and ranges from six observations in milliseconds, rounded to the nearest millisecond. Fixture setup and transport time are excluded.

| Scenario                    | Original median (range) | Revised median (range) | Overlaps reported per observation                            |
| --------------------------- | ----------------------: | ---------------------: | ------------------------------------------------------------ |
| All checkouts at one commit |           566 (550–600) |          324 (304–338) | Zero in both builds                                          |
| Four distinct commits       |           792 (735–852) |          711 (685–737) | Original zero, revised one shared path across four checkouts |

The machine was shared with development work. These small local samples describe this fixture only. Large repositories, longer histories and higher Git startup costs can produce different timings.

## Operator surface checks

`node scripts/test-browser-workspace.mjs` uses a disposable repository with staged and unstaged changes, untracked files, two managed worktrees, one reserved assignment and two task commit references. Chrome exercised both the authenticated loopback service and a simulated desktop invocation layer calling the real bridge. Both passed on Windows. The browser used the coordinator build with the same Git changes as the TUI.

- Checked file and worktree filters, numeric conflict counts, tentative ownership labels, staged and unstaged ranges, exact patch checksums and navigation from a linked commit to a task. The patch view contains no file bodies.
- Rechecked the compact layout at 382 pixels, the desktop layout at 1,250 pixels and keyboard focus, expanded patches and filters after an explicit rescan.
- A deliberately unreadable task journal left the original Git metadata available, reported unknown ownership and disabled commit evidence. The fixture checked the invalid journal was unchanged and restored it before cleanup.
- The related unit run passed 142/142 across ten suites. The broader browser workflow run passed 65 checks on each transport without uncaught page errors. This browser run does not certify the native installer or actual host sessions.

An independent follow-up on Windows reproduced five failing cases against `d81a15e` and passed the same five after correcting branch reporting, literal path claims and committed-only conflicts. The expanded targeted run passed 19 checks. Real disposable Git repositories covered a staged leading-space filename, an ordinary filename beside it, a withheld branch label and two diverging clean worktrees. In-memory UI checks covered trailing spaces and literal backslashes on Windows. The test suite also exercises those names as real files on POSIX, which was unavailable for this run.
