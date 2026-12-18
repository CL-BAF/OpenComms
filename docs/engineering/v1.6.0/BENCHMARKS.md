# Local coordination benchmarks

PERF-01 compares the public v1.5.0 engine at `8a6d8de` with a v1.6.0 development snapshot at `176b64c`. Both use disposable projects and generated member records. No AI model, provider process, prompt, remote service or existing user workspace participates. These results measure local OpenComms operations. They cannot establish model latency, observed provider availability or end-to-end agent productivity.

## Reproduce

Use Node 22.14.0 and the checkout's installed dependencies. Keep a frozen TypeScript build of v1.5.0 in a separate directory with its matching package.json above dist. The harness checks the resolved package version against each build's static version. The commands below create a separate candidate output from a checkout with the candidate package.json at its root. Use a fresh output directory for each snapshot so deleted modules cannot survive.

```sh
node node_modules/typescript/bin/tsc -p tsconfig.build.json --outDir test/output/perf-candidate/dist
node scripts/benchmark.mjs test/output/perf-candidate/dist --smoke
node scripts/benchmark-compare.mjs test/output/baseline/dist test/output/perf-candidate/dist 4
```

[benchmark.mjs](../../../scripts/benchmark.mjs) accepts a single build directory, defaulting to dist. Smoke mode checks the two-member path and shortens idle sampling. Exclude smoke timings from comparisons. [benchmark-compare.mjs](../../../scripts/benchmark-compare.mjs) runs an even number of pairs from two to ten. It writes progress to stderr and JSON containing per-run samples, compiled module digests and medians to stdout. A changed build, failed child, missing record, duplicate dispatch or incorrect recovery outcome aborts the comparison.

## Method

- Four baseline–candidate pairs alternate order, AB BA AB BA. Each run uses a fresh Node process, private profile and temporary project per team. Team sizes are always 2, 4, 8 and 16, in sequence. Later teams benefit from warm code. Compare the same team across versions. Results are medians of four run-level samples unless stated. The historical single-run snapshot at the end predates this matched comparison.
- Each team sends 320 unique direct messages around a ring, ten batches of 32. Payloads contain a sequence label and 128 padding characters. A locked load, enqueue and save is followed by a second locked load, drain for all members, commit as pull and save. Cooldown is zero, with a cap of 1,000 sends/minute. The test verifies all 320 deliveries and a single attempt per message. Throughput covers both lock scopes. P95 measures the time from each enqueue call to the end of its batch's commit. Drain time includes the second lock and persistence. These are batched commits.
- The next 24 reads instantiate a fresh store per read and verify all 320 envelopes. The 16 concurrent single-process assignments use Promise.all, the real API and both persistent documents with a no-op event sink for historical comparability. The reopen sample reads both documents through fresh stores and verifies 16 tasks and 336 envelopes. Timed reads and writes count application store calls. Their durations include serialization or parsing, validation and filesystem activity inside the call.
- GUI startup ends at loopback listen. The sessions API sample is the median of 11 requests after one warm-up. It includes response parsing and the build's normal local authorization. CLI startup uses five independent Node processes executing status on the two-member project with 336 envelopes and checks the expected channel in stdout. API timings exclude browser rendering.
- RSS is the resident process snapshot after each team's 1.5-second idle interval. It includes application modules, stores, benchmark allocations and the loopback HTTP client. A separate 6.1-second idle sample reopens the 16-member GUI coordinator with no client traffic, spanning four 1.5-second polling intervals. CPU means process user plus system time. Windows CPU counters are coarse. A zero sample means below observed resolution. Event loop active time is a separate utilization measure.
- [benchmark-writers.mjs](../../../scripts/benchmark-writers.mjs) opens another project per team. Four independent Node processes wait at a start barrier. Each submits four tasks and awaits completion of its locked orchestration event writes. Wall time ends at the final completion report, excluding process startup. CPU sums the four workers' measured intervals. Reopen checks 16 unique task IDs, requests, envelopes and corresponding task-assigned events. Resubmitting the first request with a fresh API must replay its original result without another dispatch.
- A separate Node process drains those 16 envelopes, saves them in flight, releases the lock and exits deliberately before acknowledgement. Recovery covers a fresh store, lock, read, sweep and save. It excludes process startup, fault setup and verification reads. v1.5.0 restores the queue. v1.6.0 records uncertainty for explicit reconciliation. The policies differ. This test covers interrupted handover, with no physical power failure or disk corruption.

## Paired measurements

The system ran Windows 10.0.26200 x64, Node v22.14.0 and an AMD Ryzen 9 9950X3D2 16-Core Processor with 32 logical CPUs and 61.644 GiB RAM. Both builds used the same machine, filesystem, runtime and installed dependencies. Other planned builds and browser checks paused for the paired window. Background OS activity, filesystem caches, frequency scaling and garbage collection were uncontrolled. The harness ran 32 team workloads across eight fresh processes.

| Build           | SHA-256 of the sorted compiled JS modules used to identify the build |
| --------------- | -------------------------------------------------------------------- |
| v1.5.0          | `e97cc48d0b945fbf1a74da04fb5fe7c41ebd1d04068e67ef46d218d6ad3cbcab`   |
| v1.6.0 snapshot | `9db17b0682c33485de6247642d2a4b7ed5c8083b5f9840a870c0b64b726e1b21`   |

The digest covers names and content under the build directory, excluding the bundled plugin. It identifies a local measurement input. Installer and release checksums are separate.

### Messaging and state

| Members | Version | Messages/s | P95 ms | Drain ms | Load ms | CPU ms | State bytes |
| ------: | :------ | ---------: | -----: | -------: | ------: | -----: | ----------: |
|       2 | 1.5.0   |       6650 |  4.720 |    2.021 |   0.972 |   47.0 |      322260 |
|       2 | 1.6.0   |       4841 |  6.648 |    2.870 |   1.267 |   78.5 |      329345 |
|       4 | 1.5.0   |       7700 |  4.338 |    1.794 |   0.913 |   47.0 |      323742 |
|       4 | 1.6.0   |       5375 |  6.134 |    2.699 |   1.166 |   62.5 |      330207 |
|       8 | 1.5.0   |       7692 |  4.337 |    1.732 |   0.830 |   47.0 |      326706 |
|       8 | 1.6.0   |       5609 |  6.270 |    2.545 |   1.118 |   62.5 |      331931 |
|      16 | 1.5.0   |       7664 |  4.297 |    1.756 |   0.797 |   46.5 |      333392 |
|      16 | 1.6.0   |       5413 |  7.008 |    2.775 |   1.148 |   62.5 |      336137 |

### Assignment, reopening and interruption

| Members | Version | 16 API calls ms | API CPU ms | Four writers ms | Writers CPU ms | Reopen ms | Sweep ms |
| ------: | :------ | --------------: | ---------: | --------------: | -------------: | --------: | -------: |
|       2 | 1.5.0   |         117.589 |      141.0 |         109.535 |          101.0 |     1.179 |    1.367 |
|       2 | 1.6.0   |         148.545 |      179.5 |         142.959 |          125.5 |     1.642 |    1.938 |
|       4 | 1.5.0   |         106.584 |      109.5 |         113.434 |          123.5 |     1.011 |    1.293 |
|       4 | 1.6.0   |         139.199 |      156.5 |         138.780 |          140.0 |     1.829 |    1.759 |
|       8 | 1.5.0   |         103.038 |      109.5 |         115.280 |          116.0 |     1.031 |    1.201 |
|       8 | 1.6.0   |         135.390 |      149.0 |         138.855 |          125.0 |     1.523 |    1.648 |
|      16 | 1.5.0   |         101.282 |      101.5 |         114.560 |           92.5 |     0.988 |    1.238 |
|      16 | 1.6.0   |         137.307 |      133.0 |         139.196 |          133.5 |     2.134 |    1.724 |

### Console

| Members | Version | Listen ms | Sessions API ms | RSS MiB | Short idle CPU ms |
| ------: | :------ | --------: | --------------: | ------: | ----------------: |
|       2 | 1.5.0   |    11.392 |           2.297 |    68.3 |               7.5 |
|       2 | 1.6.0   |    10.895 |           2.616 |    86.1 |               0.0 |
|       4 | 1.5.0   |     2.171 |           1.733 |    70.4 |               0.0 |
|       4 | 1.6.0   |     2.391 |           2.047 |    97.3 |               0.0 |
|       8 | 1.5.0   |     1.585 |           1.652 |    77.3 |               0.0 |
|       8 | 1.6.0   |     1.822 |           2.087 |   100.2 |               0.0 |
|      16 | 1.5.0   |     1.621 |           1.638 |    89.6 |               0.0 |
|      16 | 1.6.0   |     1.847 |           2.158 |    98.8 |               7.5 |

### Time inside the stores

| Members | Version | Batch reads ms | Batch saves ms | Other batch time ms | API reads ms | API saves ms |
| ------: | :------ | -------------: | -------------: | ------------------: | -----------: | -----------: |
|       2 | 1.5.0   |         14.168 |         19.611 |              14.136 |       56.454 |       45.057 |
|       2 | 1.6.0   |         15.308 |         28.411 |              22.241 |       63.381 |       65.357 |
|       4 | 1.5.0   |         11.209 |         18.434 |              11.927 |       51.358 |       42.721 |
|       4 | 1.6.0   |         13.788 |         26.071 |              19.936 |       59.275 |       62.345 |
|       8 | 1.5.0   |         11.614 |         17.873 |              12.070 |       48.939 |       41.841 |
|       8 | 1.6.0   |         12.823 |         25.609 |              18.761 |       58.308 |       61.618 |
|      16 | 1.5.0   |         11.427 |         17.746 |              12.443 |       48.838 |       41.252 |
|      16 | 1.6.0   |         14.028 |         25.559 |              19.534 |       59.034 |       63.140 |

The store samples sum all calls per workload. Other batch time covers lock handling, engine work and harness bookkeeping. Each displayed figure is a separate median, so components can differ slightly from their displayed total.

### Startup and idle

| Version | CLI status P50 ms | Range of per-run CLI medians ms | Extended idle CPU ms summed | Extended idle wall s summed | Event loop active median ms per interval |
| ------- | ----------------: | ------------------------------: | --------------------------: | --------------------------: | ---------------------------------------: |
| 1.5.0   |            78.394 |                   77.288–78.606 |                          63 |                      24.413 |                                    5.284 |
| 1.6.0   |           128.125 |                 126.890–128.524 |                          92 |                      24.422 |                                    6.521 |

The extended idle intervals consumed about 0.26% and 0.38% of one logical CPU respectively. CPU observations per interval ranged from 0 to 47 ms on the baseline and 0 to 62 ms on the candidate. The coarse clock and short intervals limit the meaning of small differences. RSS snapshots include heap growth across the four teams. They cannot establish a leak.

## Costs and engineering follow-up

1. Across matched team sizes the candidate handled 27.1–30.2% fewer messages per second. It took 1.8–2.7 ms longer at P95 to persist local handovers. At eight members the four throughput readings ranged from 7,621 to 7,797 messages/s on v1.5 and 5,502 to 5,637 on the candidate. The slower saves account for roughly 8 ms of additional work per 320 messages. [Document checks](../../../src/core/document.ts), [atomic file writes](../../../src/core/atomic-file.ts) and [lease ownership checks](../../../src/core/project-lock.ts) now validate revisions, flush state and verify lock ownership. Profile these costs before changing persistence. Keep the durability and endpoint checks.
2. The single-process task workload took 26.3–35.6% longer. Both builds issued 80 document reads. Writes increased from 48 to 64, reflecting an additional journal stage in [commitTaskDispatch](../../../src/orchestrator/tasks.ts) that preserves the intended envelope identity across interruption. Store saves took about 20–22 ms longer for the 16 assignments. Investigate redundant preflight reads while retaining the locked recheck and idempotency. The independent four-writer workload took 20.5–30.5% longer. Every run retained exactly 16 tasks, events and queued assignment envelopes after reopening and replay.
3. Every interrupted candidate run held all 16 envelopes for explicit reconciliation with zero automatic requeues. The baseline returned all 16 to pending. The measured candidate sweep remained below 2 ms at the run medians. This policy change matters when the receiving host may have accepted a message.
4. CLI startup increased by 49.731 ms. A separate attribution run suggests most of the increase comes from loading modules. A small status and version entry point with deferred interactive UI imports is worth measuring. Warm sessions API calls increased by 0.31–0.52 ms. Browser responsiveness needs separate interactive tests.

### Attribution checks

Run `node scripts/benchmark.mjs <dist-directory> --profile` separately on each build. Each module is imported in seven new Node processes with the clock inside each child. The empty critical section uses seven groups of 100 uncontended lock acquisitions. The table gives medians. This secondary check ran outside the paired quiet window.

| Version | CLI module import ms | GUI server import ms | Core store import ms | Empty lock ms |
| ------- | -------------------: | -------------------: | -------------------: | ------------: |
| 1.5.0   |               43.596 |               37.388 |                7.805 |         0.288 |
| 1.6.0   |               88.180 |               64.277 |                9.936 |         0.403 |

The CLI module import increased by 44.584 ms. The dependency graphs overlap, so individual import medians cannot be added. The extra 0.115 ms per empty lock would account for about 2.3 ms over 20 uncontended locks if the same difference held for a loaded project. These measurements guide investigation. They do not isolate a single cause.

The candidate measurements apply only to this development snapshot. Repeat the comparison after startup, persistence or assignment changes and on each release platform. These fixtures leave sustained per-envelope flush rates, large retained histories, physical crash durability and long-running memory behavior unmeasured.

## Historical v1.5.0 single-run reference

Windows 10.0.26200 x64, AMD Ryzen 9 9950X3D2 16-Core Processor, 32 logical CPUs, 61.64 GiB RAM, Node 22.14.0. Single run, local filesystem, ambient system load uncontrolled. CPU accounting is coarse. A zero CPU sample means below observed resolution.

| Members | Messages/s | P95 ms | Batch drain median ms | Load median ms | CPU ms | 16 tasks ms | Reopen ms | GUI ms | API median ms | Idle CPU ms | RSS MiB |
| ------: | ---------: | -----: | --------------------: | -------------: | -----: | ----------: | --------: | -----: | ------------: | ----------: | ------: |
|       2 |       6238 |  5.293 |                 2.079 |          1.070 |     47 |     132.535 |     1.322 | 12.025 |         2.476 |          16 |  67.086 |
|       4 |       7048 |  4.550 |                 2.059 |          0.973 |     46 |     111.862 |     1.005 |  2.157 |         1.761 |           0 |  70.180 |
|       8 |       6790 |  4.646 |                 2.116 |          0.861 |     47 |     106.385 |     1.021 |  1.512 |         1.584 |           0 |  77.457 |
|      16 |       7226 |  4.703 |                 1.897 |          0.853 |     47 |     105.887 |     0.998 |  1.637 |         1.717 |           0 |  89.078 |

CLI status median 83.412 ms. Serialized state ranged from 322,260 to 333,392 bytes. Later teams benefit from process warm-up. The workload does not demonstrate sustained per-envelope fsync throughput, production scalability or physical machine crash recovery.

## Task read projections

A separate Windows experiment compared `e151036` with the ownership matcher and projection in `a04910d`. Node 22.14.0 used the same disposable project files and two registered fixture members for each pair. The generator reused one initial dispatch and expanded the journal to 2,000 assigned rows, of which the second member owned 64. The detail target was the final task. The denied request used the second member to read the first member’s task. Each case alternated the order of five measured pairs. Timings include the project reads and projection. Response digests checked the output after the timed operation. No models, HTTP overhead or on-screen rendering were included.

| File claims and operation | Before ms | After ms | Before heap change MiB | After heap change MiB |
| --- | ---: | ---: | ---: | ---: |
| Shared file, one detail | 136.92 | 13.65 | 54.70 | 12.01 |
| Shared file, denied detail | 134.34 | 13.18 | 54.61 | 11.48 |
| Shared file, operator board | 142.73 | 22.62 | 57.64 | 8.77 |
| Shared file, member board | 135.77 | 14.41 | 56.52 | 12.80 |
| Shared file, full member list | 130.85 | 18.98 | 54.55 | 13.06 |
| Shared file, full operator list | 139.37 | 149.94 | 52.47 | 52.32 |
| Mixed parent and child claims, operator board | 278.22 | 64.48 | 61.54 | 20.74 |
| Disjoint claims, operator board | 21.55 | 23.34 | 9.61 | 10.02 |

Values are medians. Heap change is the immediate change in Node’s reported used heap across one call, including garbage collection effects. It does not measure peak memory. The shared path was `src/first.ts`. Disjoint tasks claimed separate files, and the mixed set alternated a directory and child paths with additional repeated claims. The journals were 1,887,626, 1,892,516 and 1,943,713 bytes respectively. Matched results had identical digests. See the [read parity cases](../../../test/unit/core/task-read-views.test.ts) for ordering, visibility and release of hidden claims.

These are synthetic stored histories. Ordinary assignment checks prevent many overlaps. An explicit operator override, an older journal or previous owners can still yield many matches. The optimisation helps detail and board projections with heavy overlap. The unpaged full-list result still materialises every reference. That call and the disjoint board were slower in this sample. Do not extrapolate a general throughput improvement.

## Restored history reads

The [opt-in fixture](../../../test/fixtures/retained-history.ts) is available after `npm run build:test`. Run `node --test dist-test/test/fixtures/retained-history.js`. This is a local recovery stress case for historical records outside normal retention. The fixture creates 27 prior transitions with 128 superseded proofs each, for a 34,822,300-byte detail projection. A plain detail read must stop without partial output. The next three independent CLI processes use the loopback console to retrieve nine records per page. A transition then omits 18 older records. The verified private backup must restore all 27.

Windows x64, build 26200, Node 22.14.0, AMD Ryzen 9 9950X3D2, 32 logical CPUs and 61.64 GiB physical RAM. Each duration includes one CLI process start, project validation, server reads, redaction, byte pagination, checksum verification and JSON decoding by the fixture. Peak resident memory covers the fixture and the in-process coordinator through restoration. It excludes separate CLI children. Use these values to assess unusually large project records. They are unrelated to provider response times.

| Windows build | Median elapsed time per page | Median peak KiB over three runs |
| --- | ---: | ---: |
| `db087b9` before the read changes | 1,697 ms | 508,228 |
| First revision-bound display mask experiment | 1,158 ms | 553,864 |
| Integrated read path through `c027734` | 1,020 ms | 478,336 |

Each row has nine page timings across three separate runs. The mask experiment reduced repeated document reads but did not reduce peak memory. A separate internal reviewer alternated four matched baseline and prototype pairs with no intentional competing builds. Reusing only the immutable text of superseded proofs reduced median page time from 1,147.5 to 1,039.5 ms and median process peak from 550,698 to 477,292 KiB. The integrated version also checks the field types before reusing strings and keeps every mutable array, evidence object and extension independent. [Parity test](../../../test/unit/core/task-history-copy.test.ts).

The isolated Debian guest completed the integrated workload in a separate run with 902, 1,605 and 927 ms per page and 496,500 KiB peak. The guest shares physical resources. Avoid direct speed comparisons with Windows. Large journals still require substantial memory for parsing, display filtering and recovery. No universal speedup or upper bound is inferred from this sample.

## Final candidate re-measurement

PERF-06 repeats the paired comparison for the release candidate at `afcd2d2` against the same frozen v1.5.0 build, with four alternating pairs on the machine described above. The candidate module digest is `889475a5d401da34fef2d56e5bfc6e65d011e73f25f888d6aab58641568bcaed`. No build ran during the measurement. A local language model server was resident on the GPU, one linked OpenCode session was editing documentation, and a second was reading files. Treat small differences with care.

| Members | Version | Messages/s | P95 ms | Load ms | Batch ms | Tasks ms | Writers ms | RSS MiB |
| ------: | :------ | ---------: | -----: | ------: | -------: | -------: | ---------: | ------: |
| 2 | 1.5.0 | 6677 | 5.008 | 0.974 | 47.9 | 116.4 | 110.3 | 68.6 |
| 2 | 1.6.0 | 5515 | 5.760 | 1.084 | 58.0 | 143.9 | 136.5 | 99.6 |
| 4 | 1.5.0 | 7700 | 4.356 | 0.891 | 41.6 | 104.7 | 112.8 | 70.4 |
| 4 | 1.6.0 | 6087 | 5.816 | 1.080 | 52.6 | 134.5 | 142.7 | 102.3 |
| 8 | 1.5.0 | 7858 | 4.229 | 0.788 | 40.7 | 101.3 | 115.6 | 78.0 |
| 8 | 1.6.0 | 6299 | 5.784 | 1.057 | 50.8 | 133.9 | 143.0 | 106.6 |
| 16 | 1.5.0 | 7618 | 4.369 | 0.788 | 42.0 | 100.6 | 115.2 | 89.8 |
| 16 | 1.6.0 | 6002 | 5.631 | 1.084 | 53.3 | 131.3 | 152.9 | 106.7 |

Compared with the `176b64c` snapshot above, candidate throughput rose by about 12–14% and P95 delivery fell from 6.1–7.0 ms to 5.6–5.8 ms. The remaining gap to v1.5.0 is about 17–21% in throughput. Task and writer workloads take 24–33% longer and RSS is 17–31 MiB higher. Idle CPU over the sampled interval fell from 32 ms to 15 ms, and `opencomms status` p50 rose from 78.0 ms to 90.9 ms. An interrupted handover recovers as `uncertain` for explicit reconciliation, where v1.5.0 returns it to `pending`. The v1.5.0 throughput reproduces the earlier baseline within about 2%; its P95 values vary by up to 6%.
