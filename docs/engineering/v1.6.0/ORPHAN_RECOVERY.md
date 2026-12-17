# Recover a handover after its channel disappeared

A previous last-member disconnect could leave a message in `in_flight` or `uncertain` state after removing the live channel. The diagnostic count included the message, but there was no channel timeline from which to select it. Recreating the same channel name makes a different channel with a different ID. It cannot recover the original recipient.

The current engine retains the empty timeline until outstanding handovers settle. The project-wide operator view also covers older saved project state where that safeguard was absent. It never reconstructs a missing member, creates a session, acknowledges a message or starts delivery.

## Operator procedure

1. Check the intended project with the existing local operator console. If one is needed, start `opencomms gui --server --project .` at the project root. Keep its access key private. Use the same port in `OPENCOMMS_ORCH_API_PORT` if you changed the default.
2. Inspect the unresolved handovers in a separate shell.

   ```sh
   opencomms message unresolved --project . --limit 100 --json
   ```

3. Check `data.messages` for the exact message, original channel ID, correlation ID, time and attempt count. Compare these with the original receiving host's records. A missing channel, disconnected member, dead process or absent reply cannot establish whether delivery occurred. **Leave the decision pending if the outcome is unknown.**
4. Only after checking the receiving host, use a decision from that row's `allowed_decisions`. Choose `accepted` to record confirmed handover. Choose `reject` to end delivery without sending again. Use the current ID and exact attempt count in place of the placeholders.

   ```text
   opencomms message resolve --project . --id <message_id> --attempts <attempts> --decision <accepted|reject> --confirm --json
   ```

5. Read the list again. A settled record leaves the list. If confirmation was lost, inspect the original host and project history before doing anything else. A decision describes handover only. It cannot prove task execution, restore the channel or grant review approval.

Both commands verify the selected console project against `--project` or, by default, the caller's working directory. An orphan has no live channel selector. Omit `--channel`, `--channel-id` and `--expected-roster` when recording its outcome. If the actual channel still exists, inspect its [ordinary timeline](../../CLI.md#messages-and-member-removal) before considering a retry. The recovery listing offers no redelivery action.

## Interpret the result

`data.total` counts all retained in-flight and uncertain envelopes in the operator's current project. Pending mail, terminal records and saved archive snapshots are outside this view. A read makes no changes to the deliveries.

| Field                                        | Meaning                                                                                                                                                                                  |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `message_id`, `channel_id`, `correlation_id` | Original engine identifiers. A nonstandard ID is withheld as `null`. A withheld message ID leaves no decision available here.                                                            |
| `timestamp`, `delivery_started_at`           | Recorded message and handover start times in milliseconds since the Unix epoch. A missing start time is `null`.                                                                          |
| `delivery_status`, `attempts`                | Stored state and attempt count. A retry would change the count. Refresh after any conflict.                                                                                              |
| `channel_lifecycle`                          | `active`, `saved` or `deleted` for the exact retained channel ID. `missing` when that channel no longer exists.                                                                          |
| `provenance`                                 | `operator` only for an operator-origin envelope, `notice` for a system message, otherwise `untrusted_peer`.                                                                              |
| `owner_lost`                                 | For in-flight messages, `true` means the lease is absent or its recorded process was confirmed gone. `false` includes inconclusive checks. For an uncertain message the field is `null`. |
| `reason`, `retry_blocker`                    | Fixed explanations of the hold and any known retry restriction. A null blocker gives no permission to retry.                                                                             |
| `allowed_decisions`                          | Empty while an owner may still be delivering. Otherwise `accepted` and `reject` are available for an identifiable message after host verification.                                       |

The newest messages appear first. The default page size is 100, with a maximum of 500 rows and a 750,000-byte limit on the encoded row array. To fetch older rows, supply `--before-id` with the exact `data.next_before_id`. Stop at `null`. The cursor may be an opaque project-specific reference. It grants no decision authority. If the cursor disappears as deliveries settle, start again at the first page.

## Implementation and verification

`src/cli/operations.ts` addresses the reserved `@unresolved` collection through the existing authenticated `messages_list` action. The selector cannot be a live channel name. `src/orchestrator/channels.ts` checks the read arguments and projects a fixed metadata list from the retained envelope index. It omits message bodies, names, roles, member and native session IDs, process IDs, host errors and credential fields. No new MCP, plugin, remote node or native bridge operation was added.

The existing project lock protects settlement. A lost-owner observation is advisory. The backend checks the current owner again, recovers abandoned leases as uncertain and requires the exact attempt count and explicit confirmation before recording a decision. A busy or inconclusive owner blocks settlement. A missing or retired endpoint cannot receive a retry.

Against `9490691` a disposable project reproduced one uncertain delivery in diagnostics, no channel in the live list and a failed timeline query. The original four regression cases failed against that build. After the change, six focused tests passed in [orphan-recovery.test.ts](../../../test/unit/core/orphan-recovery.test.ts). They cover a reused channel name, active and missing leases, ownership changes before settlement, 502 equal-time records over two pages, withheld identifiers and authenticated CLI requests. A request without console credentials was refused, as were a project mismatch, stale attempts and retry to a missing recipient.

The isolated Windows build under Node.js 22.14.0 passed 62 tests with no failures or skips in 9.44 seconds, including `console-cli`, `review-channels`, `review-operator-cli` and `cli-context-scope`. The loopback tests used only synthetic messages and disposable project stores. They cannot determine the outcome of an actual provider handover.

## Terminal and browser recovery

The TUI and both console transports can inspect holds even when no original channel exists. In the terminal press **3**, then **D**. Search the current page with **/**, navigate with **[** or **]** and use **R** for a manual refresh. In the browser or desktop choose **Channels → Unresolved**. The count covers the project. Only the original live channel can offer a retry, which rechecks both coordination records, the channel pause, route and budget under the project lock. Recording a verified acceptance or rejection emits no message.

The terminal checks metadata, cursor consistency, current operator capability and the original attempt before a write. A different receipt ID or status is reported as unconfirmed. The browser locks the decision while checking it, retains focus through slow or stale page reads and keeps Close available after an uncertain response. Inspect the project before any further action. See the [terminal guide](../../TUI.md) and [console guide](../../GUI.md#check-unresolved-deliveries).

The independent CLI and Chrome review used disposable data. A real local Node process exited without writing the journal. The terminal detected the expired lease both on demand and on its five-second visible-page recheck. Two negative tests first reproduced false empty lists and unrelated successful receipts. The updated focused tests passed 15/15, with 67/67 in the wider terminal run including five independent probes. Eleven Chrome probes covered paging, route changes, a stopped retry, stale and lost responses and unrelated project selection. These results concern coordinator behaviour only.
