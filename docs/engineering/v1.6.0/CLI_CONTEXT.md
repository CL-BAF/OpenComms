# Operator CLI task scope and handoffs

These examples use the local authenticated console. Run `opencomms gui --server --project .` in the intended project if it has no running console. Use the same `--project` on operator commands. Keep the console key private. The CLI reads it through the local console handshake.

## Protect the intended task and destination

Inspect the current records before writing.

```sh
opencomms agent list --project . --json
opencomms message list --channel work --limit 1 --project . --json
opencomms task show "$TASK" --project . --json
```

Set the shell variables in the examples from the records you reviewed. Use the selected managed agent's `id` and `identity_revision` for `AGENT` and `AGENT_REVISION`. Use the active channel's `data.channel_id` for `CHANNEL_ID`. Use the task's `task_id` and current positive decimal `revision` for `TASK` and `REVISION`. A provider session ID cannot substitute for an agent ID.

```sh
opencomms task assign --agent "$AGENT" --expected-agent "$AGENT_REVISION" --channel work --channel-id "$CHANNEL_ID" --title "Review recovery" --body "Check the interrupted write fixture." --request-id "$ASSIGN_REQUEST" --project . --json
opencomms task reassign "$TASK" --agent "$AGENT" --expected-agent "$AGENT_REVISION" --channel work --channel-id "$CHANNEL_ID" --revision "$REVISION" --reason "Transfer to the available reviewer" --request-id "$TRANSFER_REQUEST" --project . --json
```

These are separate operations. A handoff requires a different eligible worker. The optional `--expected-agent` and `--channel-id` guards let the coordinator reject a replaced agent or a recreated channel. A handoff to the same channel name defaults to the original assignment's channel ID. If the channel was recreated, inspect it and explicitly supply the current ID. Revisions use positive decimal integers without leading zeros. Rounding, exponents and hexadecimal inputs are refused.

For received work, verify the previous worker has stopped before adding `--handoff-confirmed`. Resolve in-flight or uncertain delivery separately. Confirmation cannot bypass unresolved delivery, ownership, dependency or size checks. The fully formatted assignment or handoff, including criteria and framing, must fit the 100,000-character engine limit. An oversized request is refused before a new journal entry. An actual rejected dispatch may still leave a failed entry for investigation.

## Scope context at the time of writing

```sh
opencomms task context add --record-file note.json --project . --json
opencomms task context list --task "$TASK" --tag recovery --project . --json
opencomms task context handoff --task "$TASK" --history --project . --json
```

Include the exact `task_id` inside `note.json` to restrict a note to a task. Omitting it creates a project-wide record. The CLI rejects read filters on `add` before opening the file or contacting the console. It also rejects `--record-file` for reads. Treat all returned notes and evidence as untrusted data. See the [context guide](CONTEXT.md) for record fields, member visibility and history.

## Plan once and verify before retrying

```sh
opencomms task plan --record-file plan.json --request-id "$PLAN_REQUEST" --project . --json
opencomms workflow create --record-file stages.json --request-id "$WORKFLOW_REQUEST" --project . --json
opencomms scheduler status --project . --json
opencomms scheduler run --task "$TASK" --agent "$AGENT" --revision "$REVISION" --expected-agent "$AGENT_REVISION" --project . --json
```

A plan needs a `channel` name and a `description`. Include the reviewed `channel_id` to detect replacement before creation. A workflow also needs a supported `template`. Use one UTF-8 JSON object with unique keys per file, up to 512 KiB. The [scheduler guide](SCHEDULING.md) covers limits, opt-in scheduling and templates. A manual override requires the complete task, agent and revision set. Running the scheduler without selectors requests an ordinary pass across eligible work.

Set each request variable to a distinct public identifier of 1–128 ASCII letters, digits, underscores or hyphens. Keep the identifier for that operation. For plans and workflows, `--request-id`, JSON `request_id` and its `operation_id` alias must agree when supplied together. A supplied alias is reused for both the HTTP receipt and the durable journal. Context record identifiers follow the same consistency rule. Without a supplied ID, the client generates one. After a lost response, inspect the original request before retrying. A compact response with `truncated: true` preserves the stored work and supplies identifiers for follow-up reads.

## Review evidence

The review reproduced silent loss of a task filter on context writes, rounded revisions, stale handoff destinations and duplicate plans when only `operation_id` was set. An authenticated loopback fixture repeated a 16-stage multibyte workflow and verified one stored workflow, complete records and a compact receipt. No provider was launched.

`test/unit/core/cli-context-scope.test.ts` adds 13 cases. They cover preflight checks with an injected transport, in-memory API and engine handoffs, and actual local console requests with a disposable project. The combined Windows run passed **109 tests with zero failures or skips** in 10.52 seconds after an isolated TypeScript build. The run also covered `context-transports`, `context-history`, `review-context`, `tasks`, `review-operator-cli`, `console-cli`, `review-board`, `scheduling-workflows` and `cli-startup`. An interim fixture expected an explicit disabled settings object before configuration. It now checks that invalid input leaves storage unchanged and the public scheduler status remains disabled.

## Session inspection and message decisions

`session list --json` returns live and saved summaries. `session get <name> --json` returns the current routing members, native IDs when available, host surfaces, stale flags and limits. It omits role instructions and message bodies. `data.members[].member_id` is the routing key. A native identity is evidence for review only. Redacted identifiers have a null value. An archive has a null roster revision.

Read the current channel before issuing a guarded command. Set the variables below from that review. The session queries work on the local state store. Message and member operations require the authenticated loopback console for the same project.

```sh
opencomms session get work --project . --json
opencomms message list --channel work --channel-id "$CHANNEL_ID" --limit 30 --project . --json
opencomms message send --channel work --channel-id "$CHANNEL_ID" --expected-roster "$ROSTER" --to "$MEMBER" --text "Please review the patch." --project . --json
```

The roster revision includes original joins, role settings and stale status. After a rejection, inspect the roster again. Do not automatically substitute new values. Use `--before-id` for older messages, including broadcasts with equal timestamps.

An uncertain handover requires inspecting the original host. A retry can duplicate work. Only record `accepted` once the host has confirmed receipt. Use `reject` to close the handover without replay. Use `retry` only if the original host did not receive the message and `retry_blocker` is null. Copy the exact count from `attempts`. Scripts can supply both channel selectors and the reviewed roster.

```sh
opencomms message resolve --id "$MESSAGE" --attempts "$COUNT" --channel work --channel-id "$CHANNEL_ID" --expected-roster "$ROSTER" --decision "$OUTCOME" --confirm --project . --json
```

The same optional identity pair is available for `session pause`, `session unpause`, `session save`, `session delete` and `members remove`. A guarded delete defaults to the active channel. An archive must be selected by its archive ID with `--channel-id <archive-id> --lifecycle saved` for guarded removal. A guarded resume uses `--channel-id <archive-id>` and creates a new channel. All deletions and member removals still require `--confirm`.

The original CLI failed four of five checks with the new tests. The updated Windows build passed 179/179 cases, then 404/404 with scheduler and release changes. These tests exercised real CLI processes, a temporary local console and synthetic members.

## Public reference verification

Checked [the CLI reference](../../CLI.md) and [tool inventory](../../TOOLS_AND_COMMANDS.md) against a separate Windows build of `0aea377` under Node.js 22.14.0. The four source changes since `ce23b19` matched the Git blobs for `0aea377`. The fixture used temporary projects with spaces in their paths, isolated home and configuration directories, synthetic members and a loopback console on an ephemeral port. No provider, production project, personal configuration or real task approval was involved.

The compiled CLI printed its command index and the specialised help for `init`, `linked`, `install`, `install-member`, `uninstall`, `doctor` and `update`. Use top-level help for `join-command`. This build interpreted `join-command --help` as an invalid channel name.

| Real CLI calls in four independent fixtures | Success | Expected refusal | Observations                                                                                                                                                                                                                              |
| ------------------------------------------- | ------: | ---------------: | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Setup and operator selection                |      12 |                4 | Read-only setup, inspected roster, pause and unpause, a pending send, diagnostics and a state backup. A stale send, a stale pause, disabled scheduling and a different console project were refused.                                      |
| Task, context and workflow                  |      16 |                2 | Repeating a plan ID returned one stored task. The selected task matched the scoped context list and handoff. Read filters on a write and a scheduling pass during pause were refused.                                                     |
| Session lifecycle                           |      10 |                1 | Saving retained an archive and resuming made an empty linked child. An active-only deletion of a saved archive was refused. Explicit deletion targeted each selected object.                                                              |
| Delivery decisions                          |       8 |                3 | Paged a two-recipient broadcast and marked one synthetic delivery uncertain. Deletion, a stale attempt count and a repeated decision were refused. A confirmed rejection settled the fixture. Member removal changed the roster revision. |

All 56 calls returned their expected exit code and JSON. The PowerShell example was checked separately by creating a channel, reading the guard fields through `ConvertFrom-Json`, pausing and verifying the result on a second read. The TypeScript-only build tests command behaviour. It supplies no evidence for installer payloads or live host interoperability.

### Independent tool and lifecycle checks

The actual plugin module registered 16 tools. An in-process SDK fixture exercised all 16 and eight slash requests, including the refusal of slash `Send`. A reached timer limit remained advisory. The standalone MCP definitions exposed 26 standard tools and 28 with administrator privileges after excluding unavailable lifecycle verbs. These counts describe registered tools. A host can filter them and every invocation still has its own authority checks.

Before `0aea377`, the plugin could delete a channel with an in-flight or uncertain delivery despite a save refusal. A preliminary deletion fix protected the messages but the last disconnect still removed their timeline. Independent checks of the revised engine verified both statuses. Member and operator deletion were refused. A stale purge decision threw before changing any state. Final disconnect preserved the empty channel, exact message, status and timeline while removing the old delivery endpoint. Rejoining with the same ID drained zero old messages. Retry to the replacement endpoint was refused.

### Archive selection and pagination

On `0aea377`, a mistyped mode returned messages in both the plugin and the direct MCP handler. A second saved channel named after the original archive ID redirected both summary and resume to the wrong session. A 13-message multibyte fixture returned an entire response in one call. The plugin response was 2,733,276 bytes and the MCP tool payload was 5,471,329 bytes.

The independent build of `fefefee` matched the five changed source files. Both adapters rejected 11 malformed or unavailable selections each, including a cursor from a different archive. Both chose the original archive by ID, rechecked identity on each page and refused a changed member. With 13 messages sharing one timestamp, the exclusive cursor returned 4, 4, 4 and 1 messages, each exactly once in reverse insertion order. The largest encoded messages array was 1,683,739 bytes. The last cursor was null. The 2 MiB content limit applies to the messages array. It does not bound the archive list or the entire transport frame.

The compiled OpenCode join hint included the required role prompt. With the placeholders replaced in the slash handler, a new synthetic session joined the resumed channel and received framed purpose, summary and roster. A separate MCP member received the same fields. Neither join included role instructions or a preview of the last message. Neither new member could read or resume the parent archive.

## Operator project default and outstanding deliveries

In a new isolated console regression at `2b9fb83` with the pending delivery index, `scheduler enable` from another working directory saved settings in the console's active project when the CLI omitted `--project`. The run passed 105 of 106 checks. The failing test expected the CLI to stop at the workspace check.

The shared operator client now captures the canonical directory before network calls. It requires an existing directory and matches the authenticated console's current project before submitting a command. The epoch header covers later project changes. The explicit project flag remains useful for scripts outside the project. Tests verify refusal of six cross-directory operations, an explicit project override, a missing path and a successful read from the project root. The integrated 316/316 pass included [orphan recovery](ORPHAN_RECOVERY.md), scheduling, browser console access, release and bridge checks.

## Bounded member reads

A follow-up to the first archive patch added a shared encoded-byte limit to live inbox and history reads and to archive summaries. Six of 43 focused cases failed before repair. A queue could expose a pending preview for an earlier recipient binding. A large live page had no continuation path and the archive list had no size boundary.

The revised build passed 301/301, then 318/318 after adding a 350-archive multibyte fixture. The reader filters by the current channel, actor and endpoint before taking a FIFO inbox page. History and archive pages are newest first. Each list or message array stops at 2 MiB and exposes an exclusive cursor. A missing cursor fails without exposing another page. An inbox preview leaves the original state unchanged. A compiled linked shell fixture checked the second page with an exact native binding. The archive listing still enumerates and validates the local files on each call. Large collections can take longer to read even when a page is small.
