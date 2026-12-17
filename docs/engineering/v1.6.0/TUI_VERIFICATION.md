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
