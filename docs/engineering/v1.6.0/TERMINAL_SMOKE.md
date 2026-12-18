# Windows pseudoterminal smoke test

The compiled OpenComms 1.6.0 CLI passed an interactive Windows pseudoterminal exercise on 17 December 2026. The final run used Windows 10.0.26200 and Node.js v22.14.0 at 80 columns by 24 rows. Both streams reported a TTY and input supported raw mode. The command ran in a new isolated terminal and used the single-pane layout.

## Reproduce

Build the working tree, then run the [interactive launcher](../../../scripts/test-terminal-smoke.mjs) from the repository root. It requires a terminal at least 36 columns by 10 rows and allows three minutes for the exercise.

```sh
npm run build
node scripts/test-terminal-smoke.mjs
```

1. Wait for Overview. Press `3`, then `n`. Type `abort`, press Ctrl+S and check the creation confirmation. Press Esc and wait for an empty channel list.
2. Press `n`, type `lab`, then press Ctrl+S. Check the selected project and channel. Type `yes` and press Enter. Verify one active channel and zero members.
3. Press `p`. Confirm the selected channel, type `yes` and press Enter. Verify the paused badge.
4. Open Activity with `8`. Verify two completed TUI operations. Press `p` twice to pause and resume the activity display. Press `q` to quit.

The launcher creates an ignored `test/output/terminal-smoke-*` directory with a project whose name contains spaces, isolated application settings, a temporary home, temporary storage and an empty directory for the child process search path. It starts the compiled CLI using the current Node executable and inherited terminal handles. The smoke exercise needs no provider, credentials, GUI listener or linked session.

## Observed results

The cancelled draft left the channel list empty. The final saved state contained only `lab`, active in lifecycle and paused for delivery, with no members or messages. Its worktree and the temporary app's last project both resolved to the selected fixture. The activity view switched from live to paused and back. Quitting restored the previous terminal screen. The CLI, launcher and enclosing PowerShell process each exited with status 0.

| Recorded file in the disposable directory | Evidence                                                                                                              |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `exit.json`                               | CLI status 0, no termination signal, 80 × 24 viewport, CLI and TUI digests                                            |
| `result.json`                             | PASS after reading the persisted channel and app settings and checking that the compiled artifacts remained unchanged |
| `launcher.json`                           | Launcher status 0                                                                                                     |

Two preliminary shell invocations reported status 1 after terminal restoration. Separate exit capture on the second showed CLI status 0 and passing state checks. Two subsequent dedicated PowerShell invocations explicitly forwarded the native status with `exit $LASTEXITCODE` and returned 0. The original shell discrepancy remains unexplained. One preliminary session also created and opened a local task, switched to its activity record using Tab and exited the reader with Esc. The stored task was ready and unassigned, with zero managed agents.

The final run recorded SHA-256 `00af9fc878170d314c672767489978f46f52b67aea1c1f6331d13c5874f4c795` for `dist/cli/main.js` and `e7837361d5193f4d7af60ad3d3a20106fefd1a5631cbe8bcb4812e997fb2343d` for the sorted compiled TUI modules using the launcher's digest procedure. These hashes identify the tested build only.

The PTY host offered a fixed viewport. The [terminal stream tests](TUI_VERIFICATION.md) independently covered resizing and narrow rendering. This run leaves physical Windows Terminal, Linux terminals, packaged executables and authenticated host interactions unverified.

## Linux and executable follow-up

The [Linux verification run](LINUX_VERIFICATION.md#command-line-and-terminal) exercised both the compiled command and the standalone Linux build under a real pseudoterminal. The earlier fixed-viewport restriction above applies to that Windows fixture. The Linux check resizes the terminal and verifies that both normal and interrupted exits restore the original attributes.
