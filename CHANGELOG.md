# Changelog

## v2.1.0-beta.1 · 2026-12-31

[Source beta](docs/releases/v2.1.0-beta.1.md) for testing. Stable packages and the Windows GUI installer are pending.

- Keep status and provider setup available on Linux without `secret-tool`. Report unconfirmed credential deletions and preserve the cached value until deletion succeeds.
- Withhold the project path when stored runtime state cannot be read safely.
- Connect agents from the first GUI screen or press **Ctrl+N** in Chat. Network setup works without a provider. Concurrent permission reviews now explain when another console resolved the request first.
- Keep project setup checks fast when no host files exist. `opencomms doctor` verifies packaged adapter checksums even in a new project. Setup, removal and Claude Desktop packaging identify damaged installation files. Setup withholds Repair until the package is usable. Setup names affected hosts even when another integration still works. Copied member records and conflicting MCP settings now prompt a check of the project path, even before a new member joins. Setup leaves conflicting registrations untouched. For an intact record with missing project files, choose **Repair** to restore the files or **Uninstall** to remove the record. Automatic fixes leave that choice to the operator.
- On Windows, Codex, Claude Code and Gemini CLI recognize the same project opened with different capitalization. Adding a member preserves the saved path. Setup still refuses an altered runner or a different project.
- Preserve the Windows PowerShell failure status when an approved command returns early. Use the default single-threaded apartment for Windows UI and COM programs. Pause now explains that an existing command may continue.
- Reduce the cost of validating retained task claims. Windows checks the runtime directory before every protected write using a faster directory lookup.
- Check chat size, invisible text and unsupported options before taking the project lock. Apply the visibility check to direct runtime messages and broadcasts. Preserve size errors, joiners, selectors and indentation.
- Keep keyboard focus, scrolling and a valid manual text selection through GUI refreshes. Show a channel change after a pending copy or a held mouse button or key is released.
- Restore permission decisions in projects with joined emoji. Project names, saved rules and receipts distinguish hidden characters and decomposed spellings from literal brackets. The CLI identifies the project before approval. When a path contains hidden formatting, operators can deny requests and use an exact escaped path to revoke grants, remove Allow rules or save restrictions.
- Keep **Check again** working during a pending integration check, even with automatic refresh off. Preserve a new edit and discard pending checks on project changes.
- Discard input queued before a terminal confirmation appears. Clear the answer and ask for individual keys when a console delivers several printable characters together. Text fields still accept pasted drafts.
- Restore the main screen before leaving raw input mode so the next command can start in the same Windows terminal.
- Show the private Windows connection file location in the GUI, TUI and client errors. Keep setup instructions out of copied configuration.
- Pin the standalone release builds to [Node 22.24.0](https://nodejs.org/en/blog/release/v22.24.0). The minimum compatible npm runtime remains 22.14.0.
- Open **Connect session** below the toolbar so the host, **Copy session prompt** and its instructions fit together on a small screen.
- Include offline setup, integration, GUI, TUI and recovery guides in the terminal package. Check the installed guides with and without the optional provider SDK.
- Separate the Windows GUI installer from the terminal package. Start the TUI with `opencomms tui`. Check launch options with `opencomms tui --help` or `opencomms gui --help`. Verify installed launchers, release labels and checksums.
- Keep complete permission evidence visible across terminal widths. Preserve decision notices, explain refusals, show invisible characters including emoji selectors and joiners in exact values and support additional private source reviews.

### Cross-project communication

- Added a [versioned API](docs/NETWORK_API.md) with persistent agent addresses, channel grants, directory-independent messaging, subscriptions, priority alerts, presence, discovery, history, acknowledgements and an audit log.
- A running `opencomms network watch` or SDK watch now remembers which messages it displayed when a channel is muted and unmuted. The optional `messages.inbox` ID list lets a long-running watch check for unread messages without retrieving muted bodies.
- Added optional [direct federation](docs/engineering/v2.1.0/NETWORK_DECISION.md). Two operators can enroll peers, verify trust, route messages over authenticated TLS, set limits, queue offline deliveries, inspect retries and disconnect a peer.
- Added channel coordinators, delegation, task revisions, reports and human decisions. Sensitive work requires a decision. Network pause and cancellation preserve independent host permissions.
- Added the agent-only MCP bridge, [application profiles and model adapter SDK](docs/NETWORK_ADAPTERS.md). The native client works without a provider SDK.
- A standalone `opencomms network status` checks the entire receipt archive. The GUI and listener show how far each incremental check has progressed. The **Delivery health** list keeps your place when you select a filename and the same files remain together.
- A Windows operator can revoke permissions, check an enrolled peer and inspect status while the listener is receiving messages. The CLI verifies the current private file before reading it. Repeated requests from several terminals can share the node without holding the lock through PowerShell startup. Simultaneous requests in one process share the in-progress folder check. Closing an operator waits for its listener to finish starting, stopping or recovering.
- On Windows, agents connecting together can share one PowerShell call to check file permissions. Each credential still requires a separate positive result. If a later check fails, the listener discards the previously loaded key for that file, including both directions of a peer connection.
- If the sender cannot verify a private peer link, **Check connection** reports the peer as unreachable and a delivery attempted on that link is refused. Repair no longer causes an unexpected send. Ordinary network outages still use the retry queue.
- Fixed an intermittent Windows startup error when an election lock disappeared during its permission check. A damaged service profile now keeps its own diagnostic. Links and unsafe file permissions still block startup.
- The running Windows service now checks its published credential without starting a second blocking PowerShell inspection. A change to the service folder prompts an earlier background permission check, even if its files are unchanged. New clients still check access independently.
- Interrupted setup now tolerates empty folders left by lock cleanup. Recovery keeps the original node ID and gives a retry time for an incomplete lock.
- Added [guided Network screens](docs/NETWORK_SETUP.md) to the GUI and TUI for setup, identities, credentials, access, connections, history and tasks. `opencomms tui --network` starts without selecting a project.

### Existing sessions

- Keep **Copy session prompt** and individual setup commands usable during roster refreshes. Show deferred changes after the press or copy ends, restore keyboard focus when possible and discard a pending copy when you edit or leave the channel.
- [Opt-in push](docs/LINKED_PUSH.md) for existing Claude Code and Codex sessions. Claude can listen through Monitor or an approved MCP channel. Codex can receive queue notifications in its original thread through a native client or a paired local terminal.
- `linked watch`, `linked pair` and `linked unwatch` let a member change delivery for a single channel. A configured MCP receiver accepts `push: true` on create and join.
- `init --status` reports the configured receiver, pairing and pending notification. A correlated `init --verify` exchange reports the delivery method for each direction.

### Delivery

- A notification contains a channel and a single-use reference. The message stays queued until retrieval. A successful response to the matching notification records push delivery. Ordinary pulls remain available.
- Existing channels retain their delivery settings. A foreground watch takes precedence over a second receiver for the same membership. Claude hooks continue to handle other pull memberships.
- An active receiver can renew a [missed notice](docs/LINKED_PUSH.md#if-a-notice-goes-unanswered) within a four-notice limit. The status report separates the last receiver observation, notification state and delivery evidence. Renewing a notice leaves the original mail queued.

### Native runtime

- Windows workers now see failed PowerShell pipelines and failed test commands. A background program in a worker’s Windows job ends when the command finishes.
- Kept emergency stop available during desktop provider checks. Saved slow Stop requests before replying. A worker with an unconfirmed command exit stays paused for operator review unless it was terminated.
- Preserved worker holds when only a small emergency record fits. Blank chat requests leave idle projects and their message queues untouched.
- Kept task and worker status outside system instructions. Restricted master deployment notes to data and added local checks for replay of Anthropic content after status changes, restarts and redaction.
- Preserved the focused member field and evidence editor during late browser refreshes. Rechecked assignment recovery against the current preview.
- Added review and conflict handling for provider models, context limits, connection tests and model pricing across operator interfaces. Linked session setup now checks the current roster before copying a join prompt.
- Hardened file and Git controls for links, path aliases, migration backups and private configuration. Improved interruption of approved commands, emergency controls and reporting of unconfirmed persistence.
- Added owner-bound task submissions and review of replacement work. The CLI and consoles distinguish confirmed progress, stale evidence and uncertain outcomes.

- [Runtime settings](docs/RUNTIME.md#editing-settings-across-projects) now support review of conflicting edits. The CLI can condition provider and master changes on a revision. The terminal offers a new confirmation when another writer changes the master settings. The GUI shows a comparison before replacing changed values.
- Opening a console or selecting a workspace keeps the runtime inactive until intentional activation. Existing eligible work can run on Start. Changed destinations can put [stored context](docs/RUNTIME.md#when-stored-context-needs-review) on hold. The operator decision is currently available through the authenticated console API and bridge.
- [Changing projects in the browser](docs/GUI.md#open-a-project) discards late reads from the old view. A conflicting change in another tab still requires a reload. An unanswered selection stays unconfirmed and is never retried automatically.
- **Agents** keeps the selected card and keyboard focus through refreshes, including when linked and managed entries share an ID. Closing a card during refresh keeps it closed. [Recovery review](docs/GUI.md#recover-an-interrupted-managed-operation) distinguishes a change before submission from an uncertain receipt afterwards.

### Experimental service

- The opt-in [per-user service](docs/CLI.md#per-user-service) supports startup, status, connection and shutdown independently of the current directory. A revised client reports incomplete shutdown separately. Earlier clients cannot confirm final helper exit. Project teams still run through their existing interfaces.
- The service offers a separate [protected local connection](docs/CLI.md#check-a-protected-operator-connection) for operator status and temporary client grants. Client grants end on restart. Shutdown remains an owner command on the original connection.
- [Workspace registry recovery](docs/CLI.md#review-and-recover-the-workspace-registry) is available on a service started with `--secure --registry`. Each owner starts with a hold. Operators can inspect status without disturbing a pending decision and review the stored set before confirming recovery.
- [Workspace commands](docs/CLI.md#register-and-inspect-workspaces) let an operator enroll, reconcile and remove registrations, inspect client grants and withdraw assignments. Protected clients can select a permitted workspace independently. Project execution remains separate.

See [upgrade steps and verification limits](docs/releases/v2.1.0.md).

## v1.6.0 · Unreleased

### Added

- `opencomms init` for guided project setup, scoped member registration and a challenge with a correlated reply. Use `init --status` for a read-only check.
- `opencomms tui` with keyboard controls for channel messaging, delivery investigation, task planning, evidence review, integration checks, events and project settings.
- Optional dependency scheduling, reusable project workflows and explicit ownership handoffs. Scheduling is off by default.
- Workflows accept optional per-stage roles. The terminal returns to the originating live channel when leaving a channel.
- Managed Codex App Server threads, with a separate ownership receipt and explicit resume. Linked Codex sessions retain their original host identity.
- Task history and evidence inspection, project context search and decision history, Git ownership and patch inspection, diagnostics and verified journal backups.
- The onboarding guide explains how an operator delegates work between linked sessions.

### Changed

- The browser and desktop use shared named actions and distinguish delivery, execution, independent review and operator acceptance. Browser access requires a private launch ticket or console key.
- The local stores share one project lock and verify the selected project. Unbound legacy projects can require an explicit binding review.
- Installer and update paths track file ownership. The npm package includes standalone integration assets. OpenCode targets V1 from 1.18.0 to below 2.

### Fixed

- Preserve unresolved deliveries and interrupted task transfers across restarts. Stop automatic replay when the receiver may already have accepted work.
- Refuse stale state changes and keep damaged documents for recovery. Protect previous evidence when editing masked records or applying retention to an oversized restored history.
- Keep a managed operation on hold until the operator can verify its original ownership and close the interruption safely.
- The OpenCode plugin registers the /OpenComms command through the V1 config hook, so the documented join and status commands are routed.
- The linked OpenCode role is appended to the existing system message instead of a separate one, so local chat templates that accept only one leading system message keep working.

Read [the release notes](docs/releases/v1.6.0.md), [migration guide](docs/MIGRATION.md) and [verification limits](docs/engineering/v1.6.0/KNOWN_LIMITATIONS.md) before upgrading.

## v1.5.0

The [previous release](docs/releases/v1.5.0.md) introduced durable task coordination, review gates, project context and team templates in the shared operator console.
