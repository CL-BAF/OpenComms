# Host handover receipts

MCP pull, the Claude Code and Gemini CLI hook writer, and `opencomms linked pull` now use the same attempt checks in `src/core/delivery-lease.ts`. The MCP pull and hook output shapes are unchanged. These checks record whether a local output write completed. They cannot establish that a model read it or performed any work.

## Recorded behavior

| State when the write finishes                                                                                            | Result                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| Same in-flight message, channel, recipient, process, attempt number, start time, endpoint digest, transport and worktree | Successful write records pull handover. Failed or partial output becomes uncertain.                                                |
| Newer attempt, incompatible digest on the envelope, different owner, missing message or terminal outcome                 | Ignore that entry. Settle any other original entries in the batch. A wholly obsolete callback cannot recreate a missing document.  |
| Still-owned attempt whose original membership, transport or worktree was retired                                         | Mark uncertain and set `delivery_retired`. Do not credit a replacement. Keep any existing digest so task delivery remains visible. |
| Channel paused after the write started                                                                                   | Record the exact attempt. Leave the pause and coordination stop intact.                                                            |
| Unconfirmed state write                                                                                                  | Surface the failure. Do not send another response or run the action again.                                                         |

The hook writer consumes the private receipt before awaiting the stream. Two callers cannot write the same staged hook output twice, even if the first one failed. MCP consumes each completion callback once. Linked commands additionally revalidate the project and exact pin under the same lock. They exit 6 on partial or stale settlement, including after a JSON response has already been printed.

## Recovery

For ordinary uncertain delivery, check the receiving host before the operator records acceptance, rejection or a supported retry. A retired route only allows explicit acceptance or rejection. It cannot receive retries or be used as a reply target. Verify the current recipient before starting a fresh exchange. The existing member removal rule may already have removed the old retry digest. A later join cannot reclaim it.

The optional `delivery_retired: true` marker can never coexist with queued or in-flight work. It survives an operator decision and a verified backup. When restoring an older backup, a valid current document in the same project can retain a retirement veto for the same original message. Restore does not copy a later acceptance, attempt count, owner, message text, operator authority or task state. If the current document is unavailable, unreadable or unrelated, there is no evidence from it to carry across. Restored unresolved work remains uncertain and the project remains stopped.

## Verification

The initial 21 cases in `test/unit/core/host-delivery-receipts.test.ts` reproduced 17 failures before the changes. The fixture holds a local output callback open while a later attempt starts in the same process. Other cases vary one lease field at a time and keep an unchanged sibling in the batch. The expanded 51 cases include callback overlap, membership removal and replacement, a pin changing during output, invalid documents and restore from before, during and after a handover. The task case verifies that the original assignment digest and its uncertain delivery remain visible.

The final isolated TypeScript build and 25 selected test files passed **277 tests with no skips**. This includes the new cases plus migration, onboarding, recovery, managed and OpenCode owner delivery, MCP stdio and both standalone OpenComms hook bundles. An earlier run of the recovery checks had one failure because the isolated package lacked the OpenCode bundle and Claude Desktop manifest. Restoring those build artifacts fixed the diagnostic, and the unchanged test passed.

No vendor program, user conversation or live project coordinator participated. Production interoperability still requires the [existing-session verification procedure](LINKED_HOST_REVIEW.md).
