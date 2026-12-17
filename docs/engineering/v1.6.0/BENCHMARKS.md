# Local measurements

Run `node scripts/benchmark.mjs [dist-directory]` after building. The optional directory permits comparison against a frozen build. The workload uses generated fixtures with no vendor calls. Every team sends 320 distinct direct messages in ten batches of 32. Each batch writes state under the lock, drains and commits under a second lock. Cooldown is zero and rate cap is 1,000. P95 latency runs from enqueue start through persistent local commit. It excludes model time. Each run then loads the document 24 times and submits 16 concurrent task assignments using the shared API and a no-op event sink. Recovery is a fresh two-document reopen with count checks. GUI startup stops at listen, API latency measures 11 warm sessions requests and idle CPU covers approximately 1.5 s. Memory is process RSS in one sequential run. Five separate processes measure CLI status startup.

## Baseline v1.5.0

Windows 10.0.26200 x64, AMD Ryzen 9 9950X3D2 16-Core Processor, 32 logical CPUs, 61.64 GiB RAM, Node 22.14.0. Single run, local filesystem, ambient system load uncontrolled. CPU accounting is coarse. A zero CPU sample means below observed resolution. Results should be compared with repeated runs on this machine.

| Members | Messages/s | P95 ms | Batch drain median ms | Load median ms | CPU ms | 16 tasks ms | Reopen ms | GUI ms | API median ms | Idle CPU ms | RSS MiB |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 2 | 6238 | 5.293 | 2.079 | 1.070 | 47 | 132.535 | 1.322 | 12.025 | 2.476 | 16 | 67.086 |
| 4 | 7048 | 4.550 | 2.059 | 0.973 | 46 | 111.862 | 1.005 | 2.157 | 1.761 | 0 | 70.180 |
| 8 | 6790 | 4.646 | 2.116 | 0.861 | 47 | 106.385 | 1.021 | 1.512 | 1.584 | 0 | 77.457 |
| 16 | 7226 | 4.703 | 1.897 | 0.853 | 47 | 105.887 | 0.998 | 1.637 | 1.717 | 0 | 89.078 |

CLI status median 83.412 ms. Serialized state ranged from 322,260 to 333,392 bytes. Later teams benefit from process warm-up. The workload does not demonstrate sustained per-envelope fsync throughput, production scalability or physical machine crash recovery.
