# Independent Claude Code review

Reviewer: Claude Code, as orchestrator after the Codex lead session ended. Date: 2026-12-18. Candidate: `release/v1.6.0` from `771e077` through the integration commits recorded in the [ledger](TASK_LEDGER.md#orchestrator-handover).

This is an engineering review. It does not grant operator acceptance.

## Scope

The candidate adds about 47,000 lines over v1.5.0 (`8a6d8de`), so this review targets the security boundaries of a local coordinator rather than every line. Areas reviewed against source, with the evidence noted below:

| Boundary | Result |
| --- | --- |
| Browser console admission (`src/gui/access.ts`, `src/gui/server.ts`) | Pass |
| Native webview bridge (`desktop/src-tauri`) | Pass |
| Managed runtime launch (`src/orchestrator/runtimes/`) | Pass |
| Git invocation and managed worktrees (`src/orchestrator/worktrees.ts`) | Pass, regression test added (TEST-02) |
| Untrusted peer framing (`src/core/message-view.ts`) | Pass, one P3 hardening note |
| Linked OpenCode plugin (`src/plugin.ts`) | Two defects fixed (HOST-15, HOST-16) |
| Hook test isolation | One defect fixed (TEST-01) |

Persistence and locking, scheduling, recovery, the terminal and the browser client logic were covered by the existing suites (1664 unit tests passing, contract 2/2) but were not independently re-read.

## Findings

**Console admission.** The server refuses to bind anywhere but loopback. Requests need an exact loopback `Host` with the port, consistent `Origin`, `Referer` and `Sec-Fetch-Site`, and a bearer key compared in constant time. Only the static document at `GET /` is unauthenticated. The launch ticket travels in the URL fragment, expires after 60 seconds and is cleared on first use. The document uses a nonce script policy with `default-src 'none'` and `frame-ancestors 'none'`. Bodies are limited to 1 MB and may not contain the key.

**Native bridge.** The only capability grants the main window `orchestrator_invoke` and the project picker. No Tauri plugin is enabled, so the webview has no shell, file or network permission. The CSP allows scripts from `'self'` only, and `bridge-parity.test.ts` keeps the TypeScript and Rust operation lists aligned.

**Runtime launch.** `runtimeExecutable` accepts bare names or absolute paths and ignores relative `PATH` entries, so an executable cannot be picked up from the project directory. On Windows it accepts only `.exe`, which avoids shell parsing of `.cmd` and `.bat` files. Children start with `shell: false`, and `managedEnvironment` removes OpenComms, Codex, Claude Code and OpenCode identity and credential variables.

**Git.** The Git binary must sit on an absolute `PATH` outside the project. Every call points `core.hooksPath` at the Git executable file, so no hook can resolve. It also disables the filesystem monitor, pagers, credential helpers, external protocols and submodule recursion. It refuses include, `core.worktree`, partial-clone and promisor settings and neutralises clean, smudge and process filters through `GIT_CONFIG_*`. The existing fixture pointed `core.hooksPath` at a missing folder, which cannot show that a real hook is suppressed. TEST-02 adds `worktree-hooks.test.ts`. A repository `post-checkout` hook runs during a plain `git worktree add` control and does not run during `createManagedWorktree`. With Git 2.56.1 the test passed, failed when the `core.hooksPath` argument was removed from the compiled module, and passed again once restored.

**Peer framing.** Peer content is wrapped in `<<<UNTRUSTED_PEER_MESSAGE>>>` markers. Literal markers inside the content are escaped without regard to case, and control characters are replaced. The sender role, channel name and session ID in the surrounding text are validated identifiers.

- SEC-01, P3, fixed after review. The marker match is exact. A marker containing an invisible Unicode format character (for example U+200B) passes through unescaped and may read as a closing marker to a model. The closing notice restates the boundary, which limits the effect. Consider removing `\p{Cf}` characters from marker-like sequences. Do not escape every `<<<`, because shell here-strings use it.

**Linked OpenCode plugin.** HOST-16: `/OpenComms` was handled but never registered, so OpenCode had nothing to route it to. Fixed in `6849223` and confirmed with `opencode debug config`. HOST-15: each linked role was sent as a separate system message, which breaks single-system-message chat templates. Fixed in `e161439` and confirmed against a request-recording stub. Both defects also exist in the released v1.5.0 plugin.

## Not covered

No authenticated vendor run, packaged installer, signed binary, Linux host or second operator was used. Model output quality and Codex interoperability were not assessed.
