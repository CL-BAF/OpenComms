# Concurrent task planning and scheduler recovery

The v1.6.0 snapshot at `a99efc8042a01031100b4fc5453ef188cd5a02c8` completed all 36 measured trials. Across 24 interrupted dispatches, a fresh scheduler published zero duplicate envelopes. In each of the 12 trials stopped just before publication, one unresolved reservation still occupied a slot and needed review. No provider ran or acknowledged work.

## Reproduce

Use the current [task benchmark](../../../scripts/benchmark-tasks.mjs) and a fresh, trusted build directory. For the recorded Windows run, the installed dependency lock matched the archived snapshot. The following PowerShell commands assume that same dependency tree and a new output directory under the checkout.

```powershell
$target = "test/output/tasks-snapshot"
New-Item -ItemType Directory -Path $target -ErrorAction Stop
git archive --format=tar --output="$target/source.tar" a99efc8 src tsconfig.json tsconfig.build.json package.json package-lock.json
tar -xf "$target/source.tar" -C $target
node node_modules/typescript/bin/tsc -p "$target/tsconfig.build.json"
node scripts/benchmark-tasks.mjs "$target/dist" --smoke
node scripts/benchmark-tasks.mjs "$target/dist" > "$target/results.json"
```

Smoke mode runs all three scenarios once for two agents. The normal run drops one two-agent warm-up, reverses team order in round two, and rotates scenario order over three rounds. Progress goes to stderr. The JSON report contains every trial and the digest of the compiled JavaScript modules, excluding bundled modules. The harness verifies that digest again after measurement. Unexpected child exits, queue or journal discrepancies, and stale locks after recovery fail the run.

The recorded run used Windows x64 build 26200, Node 22.14.0, an AMD Ryzen 9 9950X3D2 with 32 logical CPUs and 62 GiB reported RAM. Other project builds and browser tests paused for this run. Module SHA-256 was `ae030d173ebd9f232bcf292935f4117830b2894313c84e6e27750a359db1d0c1`. The lockfile SHA-256 was `05f138b552f210323f1a39945d3ee41404dc6223be3b25be6be1efd594a79578`.

## Workload

Each trial creates an empty disposable project, an operator channel, and 2, 4, 8 or 16 local idle agent records with unique roles and pull endpoints. The records use synthetic OpenCode metadata. An isolated profile, restricted executable search path and runtime guard keep the exercise local. The real channel engine, task journal, scheduler, project lock and on-disk stores handle the requests.

1. Four separate Node processes load their project, wait at an IPC barrier, then compete to submit the same initial request. They also plan disjoint portions of the remaining batch. Exactly 35 calls must yield 32 unique plans, three replays of the same task ID and 32 planning events. Each of 16 independent roots owns a distinct file and has a dependent review waiting for verified completion.
2. Scheduling is explicitly enabled with concurrency equal to team size and fallback disabled. Each root has a unique priority and one preferred agent, assigned round-robin. Two processes compete to run the same automatic pass used by the console timer, without a manual task or agent override. The harness checks the highest-priority roots, unique owners, journal message IDs and exact per-recipient queues.
3. Each crash trial uses a new project and one scheduler. It exits with code 73 on the final assignment, immediately before or immediately after the channel store save in [commitTaskDispatch](../../../src/orchestrator/tasks.ts). At both boundaries the project lock remains on disk and exactly one raw journal entry is still dispatching.
4. After every scenario, a fresh process runs an automatic pass and replays the original planning request. It must release the project lock, return the original task ID, schedule no further work and leave the exact envelope IDs unchanged. No worker drains a queue. A matching committed envelope allows the recovered view to resolve a pending dispatch. A missing envelope leaves delivery uncertain.

## Measurements

Times are milliseconds. Values are medians. Ranges in parentheses show the observed minimum and maximum. Each planning row covers nine independent batches for that team size. Scheduler timings use the three clean races. The timing window starts at the IPC barrier release and ends when the parent receives the last result. It excludes worker startup, seeding, project verification and process teardown.

| Agents |          Batch wall | Unique plans/s | Request p95 | Planner CPU | Planner lock wait | Two scheduler passes | Scheduler CPU | Scheduler lock wait |
| -----: | ------------------: | -------------: | ----------: | ----------: | ----------------: | -------------------: | ------------: | ------------------: |
|      2 | 117.9 (106.6–138.1) |            271 |        72.1 |         110 |             204.0 |     26.9 (24.8–27.2) |            31 |                23.5 |
|      4 | 126.2 (107.0–137.8) |            254 |        72.8 |         108 |             216.5 |     41.5 (32.9–41.5) |            31 |                37.7 |
|      8 | 126.5 (106.4–142.7) |            253 |        69.8 |          92 |             216.7 |     70.2 (49.1–74.6) |            31 |                66.7 |
|     16 | 126.0 (108.7–141.4) |            254 |        71.2 |          78 |             217.3 |     80.0 (74.7–86.1) |            93 |                75.5 |

Unique throughput uses 32 plans per batch. Request p95 is the median of the nearest-rank 95th percentile across each batch's 35 individual planning calls. CPU sums user and system time across workers after the barrier. Windows CPU accounting was coarse enough to report zero on some short replays. Lock wait sums elapsed time from entering the shared lock wrapper to acquiring it, including acquisition overhead. Concurrent waits can sum to more than wall time.

### Restart and replay

Each cell covers three trials. Restart begins before launching the fresh process and includes module loading, initial state reads, the scheduler pass and idempotent planning replay. The last column shows the median time for just the two operations and IPC after the startup barrier, in the same scenario order. Filesystem caches may be warm.

| Agents |    Clean restart | Exit before queue save | Exit after queue save | Post-barrier clean / before / after |
| -----: | ---------------: | ---------------------: | --------------------: | ----------------------------------: |
|      2 | 61.8 (60.8–63.3) |       69.4 (68.1–70.7) |      71.0 (68.1–73.0) |                   6.5 / 16.9 / 14.1 |
|      4 | 61.7 (58.8–62.6) |       74.9 (72.5–77.0) |      74.4 (73.7–81.1) |                   6.6 / 21.3 / 17.7 |
|      8 | 64.2 (63.2–64.8) |       76.1 (73.0–79.9) |      75.0 (71.8–82.1) |                   6.7 / 18.1 / 17.6 |
|     16 | 61.1 (60.1–62.6) |       78.9 (77.7–80.0) |      78.7 (77.5–79.9) |                   6.7 / 22.8 / 22.6 |

### Queue outcomes

Every planning batch produced 16 ready tasks, 16 dependency blockers and zero active tasks. After the first scheduling pass and again on restart, no root was eligible for another dispatch. All 16 reviews stayed blocked. Other unassigned roots were waiting for their preferred agent. Counts below come from the scheduler view and the stored queues.

| Agents | Active | Waiting roots | Blocked, clean or after save | Queued, clean or after save | Blocked, before save | Queued, before save |
| -----: | -----: | ------------: | ---------------------------: | --------------------------: | -------------------: | ------------------: |
|      2 |      2 |            14 |                           30 |                           2 |                   31 |                   1 |
|      4 |      4 |            12 |                           28 |                           4 |                   29 |                   3 |
|      8 |      8 |             8 |                           24 |                           8 |                   25 |                   7 |
|     16 |     16 |             0 |                           16 |                          16 |                   17 |                  15 |

An unresolved reservation appears in **both** active and blocked before publication. Subtract this overlap when counting distinct tasks. Active counts describe reserved scheduler slots. They give no evidence that an agent started or completed work.

## Interpretation and limits

Planning stayed within a narrow median range at a fixed 32 tasks. The clean race took longer as the number of actual dispatches grew. At 16 agents the two scheduler processes accumulated 75.5 ms of lock acquisition time in an 80.0 ms race. The winner holds the shared lock across repeated journal and queue commits while its competitor waits. Profiling serialization and durable writes separately would help quantify the cost before changing those recovery boundaries.

The first smoke fixture reused a channel role. The engine rejected the second join, so the fixture now uses distinct roles. The corrected smoke and all measured trials passed. These small local samples describe one snapshot and machine. They do not measure provider throughput, real execution, browser timer delays, operator resolution time, cold storage performance, arbitrary mid-write failures or power loss. The benchmark does not claim a speedup over v1.5.0, which lacks this scheduler workload.
