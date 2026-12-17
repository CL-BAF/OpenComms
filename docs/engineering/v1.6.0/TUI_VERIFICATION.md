# Interactive terminal verification

The Windows run on Node.js v22.14.0 passed **27 of 27 local tests**, with zero failures, cancellations or skips. The original 23 cases passed before the changes. The final isolated TypeScript build and the expanded suite passed together.

## Findings and verification

| Area | Change and evidence |
| --- | --- |
| Keyboard | Node's key decoder marked a standalone Escape as Meta. The previous handler discarded it. Raw input reproduced a reader that would not close. The handler now accepts a standalone Escape while excluding Alt chords. The passing run closed the reader, quit, restored raw mode and left the alternate screen. |
| Workflow and detail | The terminal used the local coordinator with its HTTP listener disabled. A disposable channel and two-stage workflow were created through named operations. Synthetic journal data supplied 128 evidence items, 64 artifact references and 64 criteria. The detail payload exceeded 4,000,000 bytes. Raw terminal input opened a workflow stage, selected evidence item 128, resized to 44 columns by 12 rows and reached the final marker. The task remained ready and all records were retained. |
| Snapshot integrity | A changed board discarded its partial result and restarted at the first page. Inconsistent offsets, invalid fragments, mismatched digests, excessive totals and changed task revisions or delivery states failed closed. Task transitions and handoff availability come from the inspected detail. |
| Activity | A frozen activity display ignored an automatic refresh after a new local diagnostic arrived. Explicit refresh showed the error, an exact correlation filter isolated the earlier event, and resuming the display left coordination running. |
| Preferences | A competing project lease prevented a save and preserved the file. The next save changed only the requested display setting, preserved an unrelated existing key and ignored extra input fields. |
| Existing behavior | The original keyboard, channel, managed-action, permission, scheduling, workspace, redaction, Unicode, resize and shutdown tests stayed green. The action assertions now include the reviewed channel ID on handoff, planning and workflow creation. |

## Reproduction

Run from the repository root after installing the locked development dependencies.

```sh
node node_modules/typescript/bin/tsc -p tsconfig.test.json --pretty false --outDir test/output/tui-verification
node --test --test-reporter=tap test/output/tui-verification/test/unit/core/tui.test.js test/output/tui-verification/test/unit/core/tui-actions.test.js test/output/tui-verification/test/unit/core/tui-operation.test.js
```

The [operational fixture](../../../test/unit/core/tui-operation.test.ts) supplies terminal-compatible streams to [runTui](../../../src/tui/index.ts). Input passes through Node's key decoder, the controller, the shared bridge and local state stores. The fixture captures actual terminal redraws and checks their width. The [existing driver suite](../../../test/unit/core/tui.test.ts) and [action contracts](../../../test/unit/core/tui-actions.test.ts) cover the surrounding behaviors.

This is deterministic local evidence. Physical Windows Terminal and Linux terminal sessions, authenticated provider operation and operator acceptance require separate verification. The first interrupted Escape reproduction left a disposable temporary directory whose cleanup could not be confirmed. Subsequent runs used bounded shutdown and separate temporary projects.

## Keyboard input, browsing and connector follow-up

An isolated Windows build at `c8c36d4` passed the 36 existing tests across the original three files and the independent operator TUI suite. An additional acceptance pass found three gaps. All ten new regression cases failed against that build. An isolated TypeScript build with the repairs passed **46 of 46 tests** on Node 22.14.0, with no skips, failures or cancellations.

| Priority | Reproduction | Result after repair |
| --- | --- | --- |
| P1 | A bracketed paste of 16,004 characters could queue the first 16,000 without warning. A 304-character unbracketed burst could queue only 257. A longer suffix could disappear entirely from an existing draft. | Input overflow pauses editing and clears pending keys and confirmation text. Esc returns to the draft for inspection. The raw-stream checks verify a corrected message, the exact limit ending in an emoji, a warning at 36 × 10 and terminal restoration. |
| P2 | A history with 510 messages displayed 500/500 and offered no way to reach the oldest ten without a search. Context showed just one page in reverse order within that page. | Cursor navigation covered all 510 distinct IDs in both live and archived history. A byte-limited page lost its cursor during a simulated prune. The TUI cleared the stale records, disabled sending and recovered with the latest-page action. The same navigation reached the oldest of 77 context records using offsets. |
| P2 | Integrations showed six project rows while the coordinator reported 16 connector guides. Managed observations and manual profile instructions were missing. | The TUI displays the coordinator's returned set. Configuration detection, validation, reachability, authentication, model response and operation checks retain distinct outcomes. A synthetic observation showed reachable, failed authentication and unknown model response together. Only project file rows offered installation actions. |

The [input cases](../../../test/unit/core/tui-input.test.ts) use terminal-compatible streams and inspect the persisted queue. The [browsing cases](../../../test/unit/core/tui-inspection.test.ts) use the in-process bridge, generated projects and one synthetic connector observation. The [terminal guide](../../TUI.md) lists the complete six-file test command.

An additional Windows pseudoterminal exercise used the isolated compiled CLI with colour disabled, an empty executable search path and a generated project containing two synthetic members. At 80 × 24, `3`, `h`, `[` opened the older page, and `]` returned to page one. Searching from page two found the newest match. The ACP guide showed an unknown runtime and no verified operations. A large input burst and a search exceeding 200 units both produced visible warnings. Esc recovered the form, and quitting returned 0. Reopening the store found exactly the original 510 queued messages with unchanged content. The large paste reached this pseudoterminal as a burst of keys. Bracketed-paste boundaries were checked separately in the raw-stream cases.

These checks used disposable local state and no provider processes, credentials or model calls. They leave physical terminal behavior, Linux input handling, packaged runtime assets and actual provider interaction to separate verification.
