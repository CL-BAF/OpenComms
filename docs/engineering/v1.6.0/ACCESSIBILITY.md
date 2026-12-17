# Keyboard navigation and refresh

## Reproduced behavior

With a task title focused, the default desktop refresh replaced the list after 2.5 seconds. Focus fell to the page body and Tab returned to Assign Task. Changing an execution filter did the same immediately. Tabbing from a draft query to Search allowed the next refresh to clear the text. The command palette changed its visual selection without exposing the active command to assistive technology.

These cases were reproduced in headless Chrome using a disposable project, both through the authenticated browser console and through the native JavaScript contract. In the latter case a Playwright adapter forwarded each named request to the actual project bridge. The adapter does not run Tauri or the packaged WebView.

## Changes

- [Shell](../../../src/gui/client/shell.ts) restores keyboard focus to a unique control in the same project and view. A repeated task or channel control must still refer to the original identity. Users can keep navigating while updates are in flight. A change of focus, project, task or view cancels the pending restoration. Controls with no stable identity defer background refresh while they hold visible keyboard focus.
- If the selected item disappears, becomes ambiguous or no longer represents the same action, focus returns to the view and a polite status message explains the change. A replacement channel cannot inherit focus through its display name.
- [Task board](../../../src/gui/client/board.ts) preserves typed filter text and text selection through refresh. Background reads keep using the last applied query. A project change or filter reset clears the draft. Selecting a status or sort order keeps focus on the control after the results update.
- [Channel history](../../../src/gui/client/timeline.ts) keeps pending search text separate from the active search. Refresh can update the history without submitting that text. A channel switch, roster revision, archive state change or project change discards the pending search. Draft text stays in memory.
- Ctrl+K or Command+K opens a combobox with an associated list of options. Arrow keys update the selected option and active descendant. Typing filters the choices. With no matches, a status message appears and Open is disabled. Tab skips the individual options. Enter runs the selected command and Escape dismisses the dialog.

## Verification

The [focused browser checks](../../../scripts/test-browser-focus.mjs) require installed Playwright and Chrome. The optional positional argument selects a compiled dist tree. The default is the checkout's dist. The script also accepts the same browser channel and Playwright module overrides as the main browser workflow.

```sh
node node_modules/typescript/bin/tsc -p tsconfig.build.json --outDir test/output/focus-build/dist
node scripts/test-browser-focus.mjs test/output/focus-build/dist
```

Checks passed on the isolated `0119b2f` sources plus the three client changes, using Windows x64, Node 22.14.0, Playwright 1.66.0 and headless Chrome 158.0.8127.37. The initial test selected all option controls, including the underlying board filters. Scoping the assertion to the Commands listbox fixed that test error. The final run passed on both transports after formatting and recompilation.

| Exercise                                                                                                | Browser | Native JS contract |
| ------------------------------------------------------------------------------------------------------- | ------- | ------------------ |
| Insert a task during keyboard navigation and wait for actual event refresh or desktop polling           | Passed  | Passed             |
| Tab, Shift+Tab and Enter on task rows, search controls and status filters                               | Passed  | Passed             |
| Preserve draft text and selection range, apply a filter and retain the selected status control          | Passed  | Passed             |
| Refresh an unsent history search, change the roster and replace a channel with another of the same name | Passed  | Passed             |
| Verify palette selection, filtering, no matches, tab order and activation at 360 × 740                  | Passed  | Passed             |
| Dismiss and reopen narrow navigation, switch projects and check that the previous draft is absent       | Passed  | Passed             |

The harness uses a new browser profile and temporary coordinator settings, closes the page and server after each transport, and removes its test projects. It creates no provider processes. Assertions cover browser focus, rendered controls, accessible roles and selection attributes. Screen-reader speech, OS high-contrast themes, macOS keyboard behavior and physical keyboard navigation in an installed native app remain unverified.
