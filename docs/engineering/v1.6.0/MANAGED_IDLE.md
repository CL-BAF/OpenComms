# PERF-04 managed idle polling

With 320 retained messages, a fresh idle coordinator tick averaged **8.216 ms for two members** and **12.330–12.499 ms for four to sixteen members** on the Windows fixture. Average elapsed time fell 62.0–73.6% across team sizes. Average process CPU time fell 47.65–55.62%. All 24 paired team comparisons improved on idle elapsed time. Unchanged idle polls took **zero writer locks**. The 30-second heartbeat and delivery paths still require locks.

## Results per idle tick

| Members | Build  | Channel reads | Journal reads | Bytes read | Locks | Mean ms | P50 ms | P95 ms | CPU ms |
| ------: | :----- | ------------: | ------------: | ---------: | ----: | ------: | -----: | -----: | -----: |
|       2 | Before |            11 |             8 |  3,657,820 |     4 |  31.161 | 31.115 | 32.245 | 17.729 |
|       2 | After  |             7 |             5 |  2,327,524 |     0 |   8.216 |  8.031 | 10.124 |  9.281 |
|       4 | Before |            21 |            14 |  7,016,254 |     8 |  32.924 | 31.092 | 46.851 | 30.750 |
|       4 | After  |            11 |             7 |  3,674,160 |     0 |  12.499 | 12.220 | 14.130 | 13.646 |
|       8 | Before |            21 |            14 |  7,087,570 |     8 |  32.458 | 31.194 | 44.962 | 28.469 |
|       8 | After  |            11 |             7 |  3,710,792 |     0 |  12.330 | 12.041 | 13.313 | 13.333 |
|      16 | Before |            21 |            14 |  7,246,680 |     8 |  32.978 | 31.225 | 45.730 | 26.323 |
|      16 | After  |            11 |             7 |  3,792,674 |     0 |  12.488 | 12.221 | 13.579 | 13.177 |

With four active workers, one tick now reads the channel document once for GUI preflight, once for the shared initial sample, twice per worker for fresh host guards and once for the grouped post-status check. These synchronous fixtures have all four replies ready together. When replies arrive on separate turns, each later group needs its own final read of both documents.

### When heartbeat renewal is due

The table gives per-tick averages across a complete renewal rotation. All six pairs preserved the same number of lock acquisitions and updated every heartbeat. The small sample does not establish a consistent renewal speedup. The four-member median increased from 34.277 ms to 36.124 ms. Mean CPU rose for the 8 and 16 member groups.

| Members | Ticks per rotation | Channel reads before → after | Journal reads | Locks | Mean ms before → after | CPU ms before → after |
| ------: | -----------------: | ---------------------------: | ------------: | ----: | ---------------------: | --------------------: |
|       2 |                  1 |                      11 → 10 |             8 |     4 |        31.533 → 26.163 |       21.167 → 21.000 |
|       4 |                  1 |                      21 → 18 |            14 |     8 |        38.967 → 36.302 |       39.500 → 26.000 |
|       8 |                  2 |                      21 → 18 |            14 |     8 |        38.614 → 34.694 |       30.000 → 36.500 |
|      16 |                  4 |                      21 → 18 |            14 |     8 |        44.804 → 35.995 |       30.083 → 31.333 |

## Delivery and recovery checks

The old idle path repeatedly parsed both project documents and took two writer locks per worker even when the documents needed no changes. The controller now captures each selected worker's membership, channel, coordination epoch and unsettled evidence together at tick start. It continues to load current channel state before each passive resume and status request. It remembers any unsettled delivery observed during those checks. An earlier handover invalidates the idle sample even if an acknowledgement arrives before the queue lock.

Unchanged, fresh idle reports get another read after status. Only reports already waiting when that read begins share it. A later response, even within the same tick, gets new evidence. An empty queue and a matching status, detail and heartbeat allow the worker to finish without taking the writer lock. Work that arrives after that final read remains for the next eligible poll.

Any pending queue for the worker, uncertainty for that endpoint, in-flight attempt anywhere in the project, changed report or due heartbeat keeps the original locked path. This preserves recovery for a different recipient whose owner exited. Ownership, exact identity, membership, emergency epoch, handoff suspension and attempt receipt checks still run at their original mutation and submission boundaries. The optimization never authorizes a delivery. There is no cache across polls and no format change.

[Thirteen focused tests](../../../test/unit/core/managed-idle.test.ts) exercise fair rotation, read bounds, zero writes, heartbeat expiry, detail redaction, delayed status, abandoned work, emergency stop and resume, ownership changes, identity replacement and read errors. The first shared-sample experiment allowed a later batch through after a sibling started and settled a lease during observation. That regression passed on the original build, failed on the first experiment and passed after retaining the fresh guard evidence.

The isolated `baec1de` source build with these changes passed 74/74 managed and ownership tests. A broader run initially missed the standalone ACP fixture while copying TypeScript sources into the scratch project. Including the repository's [local Node fixture](../../../test/fixtures/acp-agent.mjs) restored the ACP tests. The final combined run passed **135/135** with zero skips, including scheduling, tasks and emergency coordination. No vendor process was launched.

## Method

The public [benchmark](../../../scripts/benchmark-idle.mjs) uses a fresh temporary project and profile per process, real state files, validation, locking, the managed controller and a local callback in place of a host. It mirrors the [GUI preflight](../../../src/gui/server.ts) with scheduling off by inspecting the journal and loading channel state before each tick. There is no browser, real timer interval, authenticated provider or network dependency. The results isolate coordinator work while idle. They exclude runtime receipt I/O, provider response times and the cost of an enabled scheduler.

Each team has one channel and 320 retained direct messages, drained and committed in batches of 32. The ring uses unique payloads with 128 padding characters. Each callback reports local ownership and an existing idle session. The run requires passive resume, no prompt, no status-change notification, no pending receipts and complete round-robin coverage. The controller starts up to four workers in one tick. The 8 and 16 member teams therefore need two and four ticks respectively for a full rotation.

Each fresh Node process runs teams of 2, 4, 8 and 16 members in order. Four warm-up ticks precede 16 measured ticks. The simulated clock advances by 1,500 ms per measured tick without sleeping. A separate renewal sample starts at the 30-second heartbeat threshold and covers one complete rotation. The benchmark checks every last heartbeat before and after renewal. The measurements use real elapsed time and process CPU time.

The meter counts successful reads of the two primary JSON documents, bytes returned by those reads and successful exclusive opens of the project lock. These are application-level reads and acquisitions. Operating system caches, stat calls, contention probes and temporary file operations are outside the byte and read counters. Each process restores the instrumented Node file functions after each team.

Both builds used `2ea3412` and the same TypeScript settings. Only the [managed delivery controller](../../../src/orchestrator/managed-delivery.ts) and its [observation helper](../../../src/orchestrator/managed-observation.ts) differ in the compiled output. The comparison ran six pairs sequentially, alternating which build ran first. Other planned builds paused during timing. Windows 10.0.26200 x64, Node v22.14.0, AMD Ryzen 9 9950X3D2 16-Core Processor, 32 logical CPUs and 61.644 GiB RAM. Windows CPU accounting is coarse. Background activity and filesystem caching were uncontrolled.

The paired timings use only the second complete run. A concurrent TypeScript compilation overlapped the first run, so all six original pairs were excluded. The retained run started at 12:37:47 UTC on 17 December 2026. The tables compare identical team sizes. Idle P50 and P95 are medians of each process's nearest-rank statistics. For 16 samples, P95 is the slowest tick. Mean wall and CPU figures are pooled totals divided by measured ticks. CPU covers the benchmark process and includes the clock and instrumentation around each sample.

| SHA-256 input                  | Digest                                                             |
| :----------------------------- | :----------------------------------------------------------------- |
| Before `managed-delivery.js`   | `d65eff4146e29f4fbba1528f4a17c5faabee05763b90283ce52848453c3337be` |
| After `managed-delivery.js`    | `007453ca33c7204f85410910178e6ad6bcd64bbe7aa45633f6461595431bbdf8` |
| After `managed-observation.js` | `cfbf78ca535ba5820cea07743009a503e4cdaa28a62705d9f8780375764bb728` |

### Reproduction

Use the same script against both builds. Each build needs its matching package manifest.

```sh
node scripts/benchmark-idle.mjs path/to/before/dist
node scripts/benchmark-idle.mjs path/to/after/dist
```

Append `--smoke` for four measured idle ticks per team. This shorter run verifies checks and counters. Use the full run for timing comparisons.
