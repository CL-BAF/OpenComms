# Local diagnostics and repair

## Inspect a project

Run from the intended project root or pass its path explicitly.

```sh
opencomms doctor --project ./project --json
opencomms doctor --project ./project --port 31415
opencomms diagnostics --project ./project --json --limit 100
```

Doctor validates the project and both state documents without starting a provider, migrating old state, creating a write probe, or repairing a rejected document. A fresh project may legitimately have no documents. A wrong project identity, unsafe link, malformed document, or conflicting member pin needs inspection. Preserve both copies and return to the original project before making changes. A stopped coordinator stays stopped.

The port check runs only for an explicit port. It briefly listens on IPv4 loopback, closes accepted sockets and releases the listener. Availability describes that instant. It cannot identify the occupying program, authenticate a service, or reserve a port for later use.

Local executable discovery checks absolute PATH entries. Host trust, host versions, authentication, model access and actual delivery require independent evidence. The Node runtime check covers the asset loader. Standalone builds have a separate pinned runtime.

## Repair

Read the findings before running `opencomms doctor --fix`. The manager rechecks a broken or outdated project integration while holding its mutation lock. A removed integration, a new placeholder or a newer build cancels repair. Explicit member registration and host approval remain operator actions. Preserve locally edited artifacts and compare them with the intended build before reinstalling.

The report retains **pre-repair** checks. A successful repair also requires a new local configuration check. Review `fixed` and `unfixable`, then run doctor again. An initially broken integration may cause a failing exit code even after repair. A warning about an absent optional host is normal.

## Data boundary

`diagnosticExport(projectDir, {limit})` builds a local report with the following sections.

- `health` distinguishes absent, valid, invalid, unsafe, busy and foreign state. A null stop flag means the check could not establish the current state. Review a partial or unsafe log before relying on its history.
- `queues` counts retained envelopes by delivery state. Check `available` first. Oldest pending age and handover percentiles use milliseconds. Unknown timing values are null. A handover interval measures recorded transport boundaries. It cannot establish model response time or that the recipient acted.
- `events` and `errors` contain at most 100 rows each by default. The upper bound is 500. Source identifies a retained message snapshot, local event, coordinator error, orchestration entry or health check. Multiple sources may describe the same operation. These views are unsuitable for summing billable usage.
- Only fixed labels, levels, component names, bounded numbers and project-specific references cross the export boundary. Message bodies, free-form error text, task evidence, credentials, arbitrary metadata and project paths stay out. Member, host-session, task, message and agent references are distinct. References support correlation within a project and can be guessed by someone who knows the project path and candidate identifiers. Review a report before sharing it.

`logDiagnostic` appends to `.opencomms/logs/events.jsonl` and keeps up to two older generations. Each file is capped at 64 KiB. A separate lease protects rotation. Linked targets and foreign project tags are refused. Invalid lines are skipped and the export reports partial history. Event logging is best effort. Contention or an unavailable filesystem returns false and leaves the application operation independent. The event log cannot replace the state documents or act as a tamper-proof audit trail. No telemetry leaves the machine.

## Verification

The diagnostic export, doctor and integration-manager suites passed 42 local tests on Windows. They cover private data filtering, interrupted appends, generation limits, directory redirects, hardlinks, copied state, read-only checks, explicit loopback conflict detection, identity mismatch, nested installer locks and cancellation after removal. No provider sessions were launched.

Run `node scripts/benchmark-diagnostics.mjs [compiled-source-directory]` after building. One local run on Windows 10.0.26200, Node 22.14.0 and an AMD Ryzen 9 9950X3D2 with 32 logical CPUs produced the measurements below. The fixture uses 256-byte message bodies and 128 local log appends. Four warm-up exports precede 20 timed exports of the 100 newest rows. Percentiles use nearest rank.

| Retained envelopes | State bytes | 128 appends, ms | Export P50, ms | Export P95, ms |
| -----------------: | ----------: | --------------: | -------------: | -------------: |
|                320 |     243,079 |         114.319 |          1.636 |          2.157 |
|              2,000 |   1,518,159 |         102.051 |          5.188 |          6.734 |

Project validation still reads both documents. The export hashes only the selected rows. Timings reflect one machine under ambient load and exclude vendor interaction. No Linux, installer or production throughput claim follows from this fixture.
