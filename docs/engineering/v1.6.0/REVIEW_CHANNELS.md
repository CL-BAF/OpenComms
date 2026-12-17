# Operator channel review

An independent Codex reviewer checked the code leading to `384cdee` and the follow-up roster and response-size fixes. The implementation owner made the production changes. This review covers local coordination behavior and grants no operator approval.

## Findings and verification

| ID    | Priority | Finding                                                                                                                                            | Verified result                                                                                                                                                                                                                                                                                    |
| ----- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CH-R1 | P1       | The same member ID can represent a replacement native session. A historical reply or a stale recipient selection could reach a different endpoint. | The reviewed roster binds endpoint, role, role instructions, transport and availability. Replacing a native session or changing a role blocks stale sends, broadcasts, member edits, removal, save and delete. An old reply also fails after refreshing the roster.                                |
| CH-R2 | P1       | A second uncertain attempt retains the same message ID. An old retry decision could authorize another handover.                                    | A stale attempt count failed, the later delivery stayed uncertain and the current decision succeeded. Save and delete failed while the outcome was unknown.                                                                                                                                        |
| CH-R3 | P2       | Name reuse could select an older archive despite a different live channel ID.                                                                      | Resume checked the selected archive ID, created a new channel with empty membership and preserved the active channel. Dialog payloads and the route resolver retained the reviewed identity and lifecycle.                                                                                         |
| CH-R4 | P2       | Navigating away before a send completed could leave sent text in the draft cache. Changing recipients could keep a prior reply attached.           | A successful delayed response cleared only its original draft. Failed sends, replacement drafts and a new project's draft survived. Retargeting removed the reply. A roster change cleared recipient and reply while retaining the draft text.                                                     |
| CH-R5 | P2       | Two concurrent edits of the role instructions with the same roster revision both succeeded when the role label stayed unchanged.                   | The original fixture observed two successes. Including the instructions in the roster revision yielded one successful write and one refusal.                                                                                                                                                       |
| CH-R6 | P2       | Full member records appeared twice in scoped detail responses. A 32-member multilingual roster exceeded the native 4,000,000-byte line limit.      | The original live and saved fixtures measured 6,169,916 and 6,169,216 bytes respectively. Scoped responses now contain a bounded preview and an explicit truncation flag. The repeat run with an emoji across the preview boundary measured 408,539 and 408,101 bytes, with no unpaired surrogate. |

The tests also verified same-timestamp broadcast pagination, byte limits, cursor refusal, correlation lookup, project switching through a retained bridge reference and an untrusted peer named Operator. The latter remained visibly untrusted, and its markup rendered as escaped text. The engine refused a peer-supplied system message.

## Evidence and scope

The Windows run used Node.js v22.14.0. The isolated compile passed. All 15 new cases in [review-channels.test.ts](../../../test/unit/core/review-channels.test.ts) passed. The combined run passed 38 tests with zero failures or skips.

```sh
node node_modules/typescript/bin/tsc -p tsconfig.test.json --outDir test/output/review-channels
node --test test/output/review-channels/test/unit/core/review-channels.test.js test/output/review-channels/test/unit/core/tui-actions.test.js test/output/review-channels/test/unit/core/peer-review-core.test.js
```

The fixtures use disposable project directories, an isolated console profile and in-process named operations with the HTTP listener disabled. The client tests execute the shipped request, channel, timeline and dialog code with synthetic controls and delayed transport results. Browser layout, native IPC, vendor delivery and operator acceptance require separate evidence. Byte counts measure serialized dispatcher replies with a short request ID and newline. They vary with project paths and frame content.

Reviewers can trace the guards in [channels.ts](../../../src/orchestrator/channels.ts), [engine.ts](../../../src/core/engine.ts), [bridge.ts](../../../src/orchestrator/bridge.ts), [server.ts](../../../src/gui/server.ts) and [timeline.ts](../../../src/gui/client/timeline.ts). Existing direct callers can omit optimistic guards. Callers should carry the selected workspace epoch, channel ID, lifecycle, roster revision and applicable attempt count from inspection to mutation. Use an ID-scoped roster and paged history on the native bridge. Full legacy detail reads may exceed the frame budget on large channels. A queue acknowledgement gives no evidence that a recipient acted.

## Retired handover and follow-up checks

The operator history returns `reply_member_id` only for the exact original join within the hop limit. A local operator follows up with the original recipient. A peer message targets the original sender. System notices, archives and retired routes lack a reply target. Uncertain messages have a `retry_blocker` containing a reason or null. The console and terminal offer retry only when this field is explicitly null. These values describe a single read and are excluded from the persisted envelopes. The coordinator repeats the checks under the project write lock.

Windows verification used the following sequence.

1. Twelve of 41 cases failed on the previous implementation, including a rejoined member, missing receipt, changed role, unbound inbox, lost host and capped handover.
2. The first integration run passed 194 of 195. The new keyboard test stopped before the confirmation word. The test now proves that no message was sent before confirmation and checks the exact channel and original recipient after confirmation. A broader run passed 251/251, including packaged bridge parity.
3. Chrome passed 66 checks each over authenticated HTTP and the simulated native invocation channel. The disposable fixture retired an uncertain route with a retry preview already open. The backend refused replay, the refreshed form retained the text and cleared the target, and the operator could reject the handover only after confirming the original outcome. No host acted on the fixture.

## Lifecycle and CLI argument checks

A retained record can be marked saved or deleted in state. It is distinct from a saved archive file. An internal review reproduced stale live edits on such records despite a matching channel ID and roster. The engine and operator dispatcher now refuse live changes, retries and replies. The retained record remains inspectable in the local CLI under `inactive`. An operator can still acknowledge or reject an uncertain message by exact ID and attempt count after inspecting the original host. Unknown explicit lifecycle values require recovery. A missing field in an older valid record keeps the previous migration behavior.

CLI inspection and mutation now share channel normalization. Selecting a name with surrounding spaces resolves to the same current channel on both paths. Archive IDs disambiguate reused names. The argument parser no longer moves `--project` out of a missing value position and thereby interprets a different positional argument as the intended value.

Seven new lifecycle and parser cases failed in a 36-case control run. The corrected build passed 631/631 including a name-reuse test, migrations, delivery and membership lifecycles, protected CLI writes, terminal views and native bridge parity.

## Emergency pause and retained status follow-up

Two P2 inconsistencies remained after `da417b5`. Emergency stop recorded saved and deleted channels in its pause ledgers even when the engine declined to pause them. The older `status`, `channels` and `members` commands also displayed retained rosters just like live ones. A member lookup failed on surrounding whitespace despite a successful session inspection.

The controller now limits emergency pause and resume to active channels. It records confirmed automatic pauses and drops obsolete retained IDs when a stop is repeated. Manual pauses survive resume. Each visible channel in core status includes its lifecycle. The CLI labels retained rosters `[saved, read only]` or `[deleted, read only]` and normalizes names the same way as the engine. Aggregate status counts still include visible retained records. For separate live, inactive and archive lists use `opencomms session list --json`. The persistence format is unchanged.

Independent Windows checks used Node 22.14.0, isolated project directories, synthetic identities and in-process command functions. No host interaction, installer or graphical console was involved in this pass.

- On a frozen `da417b5` build, 12 separate operations succeeded against active channels. Each refused both retained lifecycles in the same 36-case matrix. The operations covered role and limit changes, removal, pause and unpause, send, guarded retry, legacy retry, guarded rejection and acceptance, save and delete.
- A second uncertain attempt rejected each decision made against the original attempt count. The engine preserved the envelope and queue. Decisions against the current count succeeded. Replacing a native binding or a join identity prevented replies and retries even after refreshing the roster.
- Six valid project flag placements, seven malformed selectors and same-name archive selection checks passed. A stale deletion failed, and explicit saved-ID deletion preserved the live channel.
- Each of the four new tests in `test/unit/core/review-channel-status.test.ts` failed on `da417b5` and passed with the status and emergency changes. The combined isolated runs with `engine.test.ts`, `cross-host.test.ts` and `session-lifecycle.test.ts` passed all 78 tests. The isolated TypeScript build, strict no-emit check and scoped formatting check passed.

## Deletion and the last member

A CLI documentation check against the real OpenCode plugin and a synthetic SDK exposed a P1 data loss case. Saving a channel during an outstanding handover failed correctly. A member could still confirm deletion and lose the message, receipt and channel. The operator handler had a local guard that the plugin and MCP did not share.

The engine now checks membership or operator authority and strict confirmation before checking the selected channel's delivery state. A purge rechecks every affected envelope before changing any index. An in-flight attempt or uncertain receipt blocks deletion. The last member may still disconnect. The empty channel remains in the operator timeline during reconciliation, without an active recipient. A new join cannot inherit the retired recipient's retry. After reviewing actual host state, the operator can accept or reject the exact receipt before saving or deleting the channel. Already orphaned envelopes from older builds require separate inspection.

Ten new deletion cases failed on `ce23b19`, including a pending and a broken stdio response, member and operator decisions, plugin calls and stale purge attempts. A first repair passed 240 checks. The independent reviewer then reproduced two orphaned-timeline cases on last disconnect. Both failed the focused suite while a settled control passed. The expanded run passed 243/243, including refused retry, operator reconciliation, channel deletion and unrelated-channel isolation. No actual host was launched.
