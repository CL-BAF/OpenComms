# Changelog

## v1.6.0 · Unreleased

### Added

- `opencomms init` for guided project setup, scoped member registration and a challenge with a correlated reply. Use `init --status` for a read-only check.
- `opencomms tui` with keyboard controls for channel messaging, delivery investigation, task planning, evidence review, integration checks, events and project settings.
- Optional dependency scheduling, reusable project workflows and explicit ownership handoffs. Scheduling is off by default.
- Managed Codex App Server threads, with a separate ownership receipt and explicit resume. Linked Codex sessions retain their original host identity.
- Task history and evidence inspection, project context search and decision history, Git ownership and patch inspection, diagnostics and verified journal backups.

### Changed

- The browser and desktop use shared named actions and distinguish delivery, execution, independent review and operator acceptance. Browser access requires a private launch ticket or console key.
- The local stores share one project lock and verify the selected project. Unbound legacy projects can require an explicit binding review.
- Installer and update paths track file ownership. The npm package includes standalone integration assets. OpenCode targets V1 from 1.18.0 to below 2.

### Fixed

- Preserve unresolved deliveries and interrupted task transfers across restarts. Stop automatic replay when the receiver may already have accepted work.
- Refuse stale state changes and keep damaged documents for recovery. Protect previous evidence when editing masked records or applying retention to an oversized restored history.
- Keep a managed operation on hold until the operator can verify its original ownership and close the interruption safely.

Read [the release notes](docs/releases/v1.6.0.md), [migration guide](docs/MIGRATION.md) and [verification limits](docs/engineering/v1.6.0/KNOWN_LIMITATIONS.md) before upgrading.

## v1.5.0

The [previous release](docs/releases/v1.5.0.md) introduced durable task coordination, review gates, project context and team templates in the shared operator console.
