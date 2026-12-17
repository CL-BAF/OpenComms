# Core message performance

The [PERF-01 comparison](BENCHMARKS.md) found a throughput regression after the new durability and delivery checks. This follow-up isolates the channel engine and state store. On the Windows fixture the change raised median throughput by **5.1–9.0%** and reduced P95 local handover time by **0.458–0.755 ms** versus the preceding development build. The optimized engine still handled **22.3–23.5% fewer messages per second than v1.5.0** in this experiment.

## What changed

- [Engine](../../../src/core/engine.ts) now plans terminal history eviction once per synchronous send. It checks capacity for the entire fan-out before mutation, then evicts after all send checks and enqueues succeed. A single eviction uses a linear minimum selection with insertion order breaking timestamp ties. Multiple evictions still use stable sorting. Pending, in-flight and uncertain mail are protected. Removal notices use the same rules.
- Empty drains skip the history scan. Other drains use one message-key snapshot to find channels blocked by an earlier handover and check whether retention might need pruning. A member's digest can be reused within that synchronous drain. An external delivery predicate disables digest reuse and forces a fresh retention check after a successful drain. Broadcasts compute their common sender digest once.
- [Store](../../../src/core/store.ts) collects pending IDs while validating every envelope and removes IDs as it validates their queues. Missing pending entries still fail closed. Membership and endpoint digests require the exact existing length and lowercase hex alphabet. Legacy backfill still visits every message.
- No cache survives a call. File reads, migration, owner and revision checks, lock acquisition, fsync, rename and recovery retain their existing paths. The serialized schema and retention cap are unchanged. A new storage engine was unnecessary for these changes.

An initial eight-member attribution run measured about 0.263 ms to validate the 320-message document on the development build. About 0.159 ms was in envelope validation. Allocating the extra message entries alone took about 0.032 ms. Repeated enumeration at enqueue and drain, a second validation pass and repeated endpoint hashing were targets for reducing work.

## Method and inputs

Windows 10.0.26200 x64, Node v22.14.0, AMD Ryzen 9 9950X3D2 16-Core Processor, 32 logical processors, 61.644 GiB RAM. All inputs were synthetic and project-local. No host, model or user session participated.

The v1.5.0 baseline is `8a6d8de`. The preceding development snapshot is `f287736`, with current membership markers. It is later than the `176b64c` development build in PERF-01. Before and after core builds used identical TypeScript settings. SHA-256 digests of the compiled modules were checked before and after timing. Other compiled dependencies of the two development stores were identical.

| Build  | engine.js                                                          | store.js                                                           |
| ------ | ------------------------------------------------------------------ | ------------------------------------------------------------------ |
| v1.5.0 | `5e2da51046f6ef34e63d3717efec8aa1c5e28da59de453e60a93346e645c3485` | `c84874ce9fd312afa2d4a2eb55377803b2d35a9b2907abfe9215b3156c896845` |
| Before | `f1fbdf81e5889abea206a34c37feeb8bc3a30037cbb9ec6fdfa15177e8e586eb` | `0f8f1cf315c3e144b1b8d7754d1c312fa4171b470be8260acdd7eda1144e907d` |
| After  | `c6134d4cb26dc101b8cdc60a7621df2290ba23128968fcafb2ffcf91a4208d80` | `bd205edcfca6912660441a55335b8447d134601d58583a7d1de54ac2621767b3` |

The diagnostic run followed the messaging part of [benchmark.mjs](../../../scripts/benchmark.mjs). Each fresh Node process loaded one engine and store and ran teams of 2, 4, 8 and 16 in that order. Each team used a fresh private project. The harness omitted task, GUI, CLI and writer workloads and took extra timings around the send and drain loops. The 36 processes ran sequentially with all six permutations of baseline, before and after repeated twice. Other planned builds paused for the timed window. OS and filesystem activity, memory allocation and CPU frequencies were uncontrolled.

Each team sent 320 distinct direct messages around a ring in ten batches of 32. The payload was `message-` plus the sequence number, a space and 128 padding characters. Cooldown was zero. Rate limit was 1,000 per minute. Each batch used a locked load, enqueue and save followed by a second locked load, drain all recipients, commit by pull and save. Every run checked 320 distinct IDs, 320 finite delivery timings and delivered status with one attempt for every envelope on reopen. Each team timed 24 reads using fresh store objects.

P95 runs from the enqueue call to the end of that batch's durable commit. Drain includes the second lock and its storage operations. Load includes the store constructor. Within each run percentiles use nearest rank. Across 12 runs per build the tables report the median of each metric, averaging the middle two values. Timings are in milliseconds. Comparisons are within this experiment and by matching team size. Later teams benefit from warm code.

| Members | Build  | Messages/s |   P95 | Drain P50 | Load P50 | Batch CPU | State bytes |
| ------: | :----- | ---------: | ----: | --------: | -------: | --------: | ----------: |
|       2 | v1.5.0 |       6486 | 4.959 |     2.182 |    0.965 |        54 |      322283 |
|       2 | Before |       4622 | 6.770 |     2.842 |    1.238 |        78 |      329470 |
|       2 | After  |       5036 | 6.129 |     2.888 |    1.153 |        77 |      329470 |
|       4 | v1.5.0 |       7137 | 4.888 |     1.873 |    0.956 |        47 |      323765 |
|       4 | Before |       5102 | 6.925 |     2.671 |    1.193 |      63.5 |      330434 |
|       4 | After  |       5496 | 6.467 |     2.478 |    1.059 |      77.5 |      330434 |
|       8 | v1.5.0 |       7220 | 4.828 |     1.907 |    0.933 |        47 |      326729 |
|       8 | Before |       5295 | 6.896 |     2.626 |    1.163 |        78 |      332362 |
|       8 | After  |       5567 | 6.141 |     2.414 |    1.062 |        63 |      332362 |
|      16 | v1.5.0 |       7185 | 4.719 |     1.882 |    0.928 |        47 |      333414 |
|      16 | Before |       5158 | 6.962 |     2.835 |    1.199 |        63 |      336975 |
|      16 | After  |       5497 | 6.335 |     2.623 |    1.092 |      70.5 |      336975 |

Throughput was higher in 47 of the 48 before/after team comparisons. Load time improved in 48 and P95 in 44. The two-member median drain rose by 0.046 ms. Windows CPU accounting has coarse resolution and these observations show no consistent CPU improvement.

## Time by operation

These are totals per 320 messages. Send and drain loops exclude the lock and store calls. The drain loop includes commit and collecting IDs. Reads and saves include validation, JSON handling and the filesystem calls inside the store. Each column has its own median.

| Members | Build  | Send loop | Drain loop |  Reads |  Saves | Elapsed |
| ------: | :----- | --------: | ---------: | -----: | -----: | ------: |
|       2 | Before |    10.580 |      2.903 | 15.409 | 30.295 |  69.235 |
|       2 | After  |     8.954 |      1.541 | 14.720 | 28.653 |  63.541 |
|       4 | Before |     8.117 |      2.244 | 14.044 | 29.779 |  62.720 |
|       4 | After  |     7.317 |      1.111 | 13.053 | 27.662 |  58.222 |
|       8 | Before |     7.442 |      2.532 | 14.206 | 27.311 |  60.431 |
|       8 | After  |     7.113 |      2.055 | 12.963 | 26.302 |  57.478 |
|      16 | Before |     7.538 |      4.387 | 13.778 | 27.464 |  62.035 |
|      16 | After  |     6.885 |      1.781 | 12.811 | 27.902 |  58.219 |

Full-document saves remain the largest measured component. At 16 members median save time increased by 0.438 ms. Future storage comparisons should preserve all lease, validation, flush and recovery guarantees. These batched measurements do not establish per-envelope durable throughput or model latency.

## At the retention cap

The separate in-memory test followed [the 5,000-message engine fixture](../../../test/unit/engine.test.ts). It sent one message at a time between two members with a one-hour deduplication window, zero cooldown and a rate limit of 10,000. It drained and committed on every seventh iteration starting with index zero. Each run verified 2,000 retained envelopes, one pending final message and valid state.

Four pairs ran in alternating order with one fresh Node process per sample. The four before times were 3452.351, 3425.527, 3422.811 and 3443.167 ms. The four after times were 1494.645, 1493.532, 1488.659 and 1496.833 ms. Median elapsed time fell from **3434.347 to 1494.088 ms**, a 56.5% reduction. This isolates retention and delivery logic. It excludes filesystem and lock costs.

## Correctness checks

- [Nine focused regressions](../../../test/unit/core/core-performance.test.ts) cover retention ties, reply lineage, failed sends, broadcast capacity, removal notices, old over-cap stores, callback changes, uncertain handovers, queue integrity and exact digest syntax.
- A supplementary in-memory comparison used deterministic IDs and a fixed clock. All 72 before/after cases produced byte-identical operation results and final state. Cases mixed every delivery status across 10, 1,998, 1,999, 2,000, 2,001 and 2,010 envelopes and exercised direct and broadcast sends, refusals, member removal, drains and pruning.
- The first wider run passed 195 of 203 tests. All eight failures reproduced with the earlier build. [Atomic save tests](../../../test/unit/atomic-save.test.ts) needed to retain the loaded revision and inject disk failure at the temporary document write, after the lock descriptor write. [Budget tests](../../../test/unit/core/budgets-orchestrator.test.ts) needed the actual temporary project, a matching managed API member and a real operator send. Both fixtures now reach the original assertions. The rebuilt isolated cohort passed **203/203** with zero skips.

To repeat the full end-to-end benchmark, use the [paired reproduction procedure](BENCHMARKS.md#reproduce) with complete, version-matched builds and compare the same team sizes. It includes additional application work, so its absolute timings can differ from this isolated core measurement.
