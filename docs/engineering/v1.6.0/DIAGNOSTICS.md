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

## Read the report

`diagnosticExport(projectDir, {limit})` builds a local schema v1 report. The CLI exposes it as `opencomms diagnostics --json`. The authenticated console route is `GET /api/diagnostics/export?limit=100`. The native command is `diagnostic_export` with a numeric `limit`. These surfaces use the selected project. Inspect the workspace before comparing reports.

- `health.state` and `health.orchestrator` distinguish absent, valid, invalid, unsafe, busy and foreign documents. A null stop flag means the current state could not be established. A partial or unsafe log means its history is incomplete.
- `runtimes.available` means the saved orchestration document could be read and validated. The six counters describe its recorded starting, running, idle, stale, stopped and failed agents. When the journal is unavailable those counts are null. Even a recent running or idle entry cannot establish present connectivity, authentication or responsiveness.
- `queues.available` is true for valid state and for an absent channel document in a fresh project. Treat all queue counters as unknown when it is false. `retained` counts all retained envelopes across the seven delivery states. `attempted` counts envelopes with at least one recorded attempt, `retried` counts those with two or more and `retry_pending` counts pending envelopes with an earlier attempt. A broadcast can contribute several envelopes.
- `oldest_pending_ms` is age since the original enqueue. `oldest_in_flight_ms` and `oldest_uncertain_ms` use the latest recorded attempt start. The instant an outcome became uncertain may be unknown. Ages are null for empty groups or incomplete timing coverage. Check the corresponding queue count to distinguish them.

### Timing

Each timing object reports `samples`, `p50` and `p95` in milliseconds using nearest rank. An observed zero is valid. No samples yields null percentiles. All three measures use retained envelopes and local wall-clock timestamps.

| Field           | Start               | End                  | Evidence required                                                 |
| --------------- | ------------------- | -------------------- | ----------------------------------------------------------------- |
| `queue_wait_ms` | Enqueue             | First attempt start  | One recorded attempt with its start preserved                     |
| `handover_ms`   | Final attempt start | Transport acceptance | Recorded transport, attempt start and acceptance                  |
| `delivery_ms`   | Enqueue             | Transport acceptance | Recorded transport and acceptance, including time through retries |

The engine preserves only the latest attempt start. Retry records cannot establish the first wait. Operator confirmation of uncertain work can record delivery much later, so a resolution without a transport method cannot supply an acceptance interval. Missing legacy timestamps remain unknown. A contradictory sequence, fractional time, negative value or future timestamp excludes the affected observation from event and timing windows while preserving queue counts. `summary.invalid_timestamps` counts excluded observations. Each timing series keeps up to 2,000 eligible samples, visiting messages in reverse document order. `summary.timing_samples_truncated` identifies an over-cap history where this changed the sample population.

These intervals measure local handover records. They cannot establish provider response time, execution, task completion or cost. Model identity, token totals, quota, billing and live provider health are outside this export.

### Activity and errors

`events` and `errors` each contain up to 100 observations by default, newest first. The upper bound is 500 per window. The error window independently retains the latest error-level observations even when newer informational rows fill the event window. `summary.total`, `by_level` and `by_category` cover valid retained observations before applying that limit. `events_truncated` and `errors_truncated` identify shortened windows.

- Use `event_id` to merge the two windows without duplicating their shared observations. Equal-millisecond duplicates receive distinct references. These IDs identify projected observations. They are unsuitable as durable cursors or operation IDs. A retained message moving from pending to delivered changes its observation while preserving its `message_id` reference.
- `source` identifies a local log entry, retained message snapshot, coordinator error list entry, orchestration event or health check. Several sources can describe the same operation. The legacy coordinator error list can also contain maintenance and operator notices.
- `category` is one of delivery, runtime, task, storage, access, integration, request and coordination. `level` is debug, info, warn or error. An operation refused by a normal permission or validation gate can be a warning. Prefer the explicit severity over guessing from a code suffix.
- A retained message includes its `attempts` and `time_basis` of `queued_at`, `attempt_started_at` or `delivery_recorded_at`. An event timestamp may therefore describe a boundary earlier than the current state. A known transport receipt can add `delivery_method` and a measured final handover `duration_ms`. Local operation durations are separate.

## Privacy and retention

Only fixed labels, levels, component names, bounded numbers and project-specific references cross the export boundary. Message bodies, free-form error text, task evidence, credentials, arbitrary metadata and project paths stay out. Member, host-session, task, message and agent references are distinct. References support correlation within one project and can be guessed by someone who knows the path and candidate identifiers. Review a report before sharing it.

`logDiagnostic` appends to `.opencomms/logs/events.jsonl` and keeps up to two older generations. Each file is capped at 64 KiB. A separate lease protects append and rotation. The writer verifies active file identity, rechecks each rotation destination and refuses linked targets or foreign project tags. The reader retries changed generations together to avoid counting one generation twice. Invalid lines are skipped and the export reports partial history. Contention or unavailable storage makes logging return false independently of the application operation. The log cannot replace state recovery or act as a tamper-proof audit trail. No telemetry leaves the machine.

## Verification

The focused [export](../../../test/unit/core/diagnostic-export.test.ts), [observation](../../../test/unit/core/diagnostic-observations.test.ts), [transport](../../../test/unit/core/diagnostic-transports.test.ts) and [doctor](../../../test/unit/core/diagnostic-doctor.test.ts) suites passed 25/25 on Windows. A wider isolated cohort passed 112/112, including managed delivery, CLI, TUI and recovery neighbors. Both host-neutrality contract checks passed. No live provider or packaged desktop session participated.

Tests cover retries, unavailable journals, operator resolution, contradictory clocks, private metadata, interrupted appends, rotation during reads and writes, hardlinks, redirects, copied state, clock ties and independent error windows. A 4,310-observation fixture checked both 500-row limits and the 1 MiB response budget. A loopback test compared authenticated HTTP, CLI JSON and the native command dispatcher. The earlier 37 ms handover fixture had put the drain before enqueue. Its timestamps now follow enqueue → drain → acceptance and separate cases assert rejection of impossible timing.

Run `node scripts/benchmark-diagnostics.mjs [compiled-source-directory]` after building. The diagnostic comparison used Windows 10.0.26200, Node 22.14.0 and an AMD Ryzen 9 9950X3D2 with 32 logical CPUs. Four before/after pairs ran in alternating order in fresh Node processes with the same compiled engine and store. Only the diagnostic implementation changed. The fixture uses 256-byte message bodies and 128 local log appends. Four warm-up exports precede 20 timed exports of the 100 newest rows. The table reports medians of run-level measurements. Percentiles within each run use nearest rank.

| Retained envelopes | Build  | State bytes | 128 appends, ms | Export P50, ms | Export P95, ms |
| -----------------: | :----- | ----------: | --------------: | -------------: | -------------: |
|                320 | Before |     288,984 |         115.947 |          1.711 |          2.268 |
|                320 | After  |     288,984 |         118.126 |          2.228 |          3.092 |
|              2,000 | Before |   1,804,304 |         116.016 |          5.349 |          5.830 |
|              2,000 | After  |   1,804,304 |         126.689 |          5.693 |          7.193 |

The added checks, categories, counts and references cost 0.517 ms at the median for 320 envelopes and 0.344 ms for 2,000 in this experiment. The fixture omits authenticated provider work and uses generated delivery metadata. Its runtime measurements cannot validate transport timings.

Project validation still reads both documents. The export hashes only the selected rows. Timings reflect one machine under ambient load and exclude vendor interaction. No Linux, installer or production throughput claim follows from this fixture.
