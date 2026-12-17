# Browser console responsiveness

The first populated Overview took a median **123.6 ms** on the v1.6.0 development build and **66.8 ms** on the public v1.5.0 baseline. The candidate was slower to open in all four measured pairs. Returning to Overview in an existing tab was faster, at 17.6 ms versus 23.6 ms. The benchmark uses the actual browser console, a separate loopback coordinator per trial and synthetic project data.

## Reproduce

Use [benchmark-browser.mjs](../../../scripts/benchmark-browser.mjs) with Node 22, Playwright and an installed Chrome. The recorded run used Node 22.14.0, Playwright 1.66.0 and headless Chrome 158.0.8127.37 on Windows x64 build 26200, an AMD Ryzen 9 9950X3D2 with 32 logical CPUs and 62 GiB reported RAM. Other project builds paused during sampling.

Prepare separate trusted builds. In each frozen source tree with its installed dependencies, run `node node_modules/typescript/bin/tsc -p tsconfig.build.json`. Keep the matching package.json above each dist directory. The harness verifies package, resolved and static versions, then checks the compiled module digests again at the end. It accepts an external Playwright entry via `OPENCOMMS_PLAYWRIGHT_PATH` when the package is installed separately.

| Build              | Revision  | SHA-256 of compiled JavaScript modules, excluding bundles          |
| ------------------ | --------- | ------------------------------------------------------------------ |
| v1.5.0             | `8a6d8de` | `e97cc48d0b945fbf1a74da04fb5fe7c41ebd1d04068e67ef46d218d6ad3cbcab` |
| v1.6.0 development | `e6b2ade` | `2f5f96a65b2a188180d67d35ec3959e8c879cd7199c892432e5e733381b857c7` |

Run from the checkout containing the benchmark. Substitute the two dist paths if needed. The output directory must exist before redirecting stdout.

```sh
node scripts/benchmark-browser.mjs test/output/baseline/dist test/output/browser-e6b2ade/dist --smoke
node scripts/benchmark-browser.mjs test/output/baseline/dist test/output/browser-e6b2ade/dist > test/output/browser-results.json
```

Smoke mode checks one pair. The full run discards a warm-up pair, then alternates baseline-first and candidate-first for four measured pairs. Progress goes to stderr. JSON contains per-trial timings, environment details and module digests. The report omits secrets, request URLs and machine paths.

## What was measured

- Each trial seeds one channel with four synthetic managed OpenCode records, pull endpoints, 64 operator messages and 32 real task assignments. The channel store contains 96 queued envelopes. The legacy API addresses a managed member by its native session ID. The candidate uses a separate member ID. Both must successfully persist the same number of tasks and envelopes.
- A fresh coordinator binds to an ephemeral IPv4 loopback port. Chrome uses one temporary Playwright profile and a new 1440 × 900 browser context per trial. The launch ticket exchange runs normally on the candidate. The browser permits only the trial's origin, with service workers blocked. Playwright request interception adds overhead and disables the browser HTTP cache. Provider commands, authentication and model calls are outside the workload.
- Server startup measures the in-process call to start the prepared coordinator through its listening callback. Fixture creation, module imports, Node startup and Chrome launch are excluded. The first Overview measures from document navigation to a populated roster. Navigation and searches measure from captured browser click through the first matching layout. Search input is filled before timing. A DOM observer requires the expected row count, content and layout boxes, and checks the result again after two animation frame callbacks. No screenshot or pixel presentation latency is inferred.
- Both consoles open the channel list, display the fourth channel member, load all 32 tasks, filter to one task, open its detail and return to Overview. Candidate-only message search runs after all 96 retained messages are counted. It finds a unique older message outside the initial 60-row page and verifies a single result. Channel detail timing ends at the populated roster on both versions.
- Unexpected page errors, failed HTTP responses, off-origin requests or missing outcomes fail the run. Each context and coordinator closes before the next trial. Chrome shuts down and the temporary project tree is removed at the end.

## Recorded results

Each cell reports milliseconds. The first two columns show medians and observed ranges. The final columns give medians through the two animation frame checks, including time to the first matching layout. All four measured pairs and the excluded warm-up passed.

| Operation              |           v1.5.0 |  v1.6.0 development | v1.5.0 with frames | v1.6.0 with frames |
| ---------------------- | ---------------: | ------------------: | -----------------: | -----------------: |
| Start loopback server  |    1.5 (1.5–1.7) |       1.8 (1.6–1.9) |                  — |                  — |
| First Overview         | 66.8 (65.0–68.1) | 123.6 (122.0–127.8) |               82.6 |              124.9 |
| Channel list           | 16.0 (15.5–16.7) |    16.2 (15.7–16.8) |               47.2 |               47.2 |
| Channel detail, roster | 29.6 (29.3–29.8) |    27.8 (27.2–28.3) |               49.2 |               49.1 |
| Message search         |      Unavailable |    15.9 (15.7–16.3) |                  — |               47.3 |
| Task list              | 19.4 (19.2–19.8) |    20.9 (20.6–21.5) |               48.0 |               48.6 |
| Task search            | 18.4 (18.0–19.0) |    17.0 (16.8–17.2) |               48.2 |               47.9 |
| Task detail            | 17.1 (16.9–17.4) |    19.8 (19.6–20.0) |               48.4 |               47.6 |
| Return to Overview     | 23.6 (23.0–24.5) |    17.6 (17.5–17.9) |               48.4 |               48.3 |

## Interpretation and verification limits

First Overview regressed by 53.9–60.2 ms within individual pairs. The decoded HTML grew from 115,602 to 347,889 bytes. Median DOMContentLoaded completion moved from 10.6 to 16.3 ms. Chrome recorded 1.3–1.7 ms for the candidate's unlock request. Both builds issued two workspace requests before the initial view settled. Browser Resource Timing exposed only one completed workspace entry on the candidate. The startup authorization path checks the response status without consuming that body. The available timings cannot attribute the full gap to any one operation.

Profile the interval between script initialization, workspace validation, capability discovery and the parallel Overview reads. If reusing an authenticated workspace response, preserve project epoch checks, credential validation and stale-tab protection. Repeat the paired measurements before drawing conclusions about a fix.

Initial harness attempts failed when relocating Chrome's installation lookup and temporary profile, and when the legacy API received distinct managed and native IDs. The harness now lets Playwright resolve Chrome and create its own temporary profile while restricting executable search paths and isolating application configuration. The synthetic identity mapping follows each version's routing model. A first timing method waited for Playwright to return before observing content, clustering results near 48 ms. Capturing activation and content inside Chrome removed that delay from the primary measurement.

An earlier four-pair run before adding navigation timing fields also showed slower first load, with medians of 68.9 and 128.7 ms. It is excluded from the table. The samples cover one machine and a small warm workload. Millisecond-scale differences should be treated cautiously. These results do not establish native WebView responsiveness, cold installation performance, accessibility, provider availability or successful task execution.

## Layout and workspace rerun

The first result above describes `e6b2ade`. A disposable instrumented run found the unlock resource completed quickly while the fetch promise waited around 45 ms for the page. A Chrome timeline recorded two layout spans near 40 and 31 ms. Isolated comparisons of the existing Windows variable font family, the default system typeface and a smaller set of weights reduced layout time. The tuned console uses the system typeface, three weights and one authenticated workspace read. That read checks the project header against the returned workspace identity. The one-use unlock exchange, project checks and native IPC boundaries remain enabled.

Repeated the uninstrumented command with the same baseline and a build from `1406de3` plus the startup, stale workspace and keyboard changes. The candidate compiled module SHA-256 was `9470f0481e87152c7bc67720078021926dc57a68b02c3c5abe568c1dd65ebbb2`. Both builds passed four measured pairs after the excluded warm-up. The candidate made one startup workspace read in every pair. The same Chrome version, workload, machine and measurement method apply.

| Operation | Baseline DOM ms | Tuned DOM ms | Baseline frames ms | Tuned frames ms |
| --- | ---: | ---: | ---: | ---: |
| First Overview | 70.9 | 78.7 | 84.0 | 85.9 |
| Return to Overview | 23.4 | 22.1 | 48.3 | 48.2 |
| Channels | 16.4 | 15.5 | 47.3 | 47.1 |
| Channel roster | 30.4 | 21.3 | 49.3 | 48.2 |
| Tasks | 19.0 | 20.0 | 47.9 | 48.3 |
| Task search | 18.7 | 17.1 | 48.4 | 47.7 |
| Task detail | 16.9 | 18.6 | 48.1 | 47.9 |
| Timeline search | Unavailable | 16.1 | Unavailable | 47.5 |

The new median for first Overview was 44.9 ms lower than the earlier candidate run. The matched v1.5.0 baseline still populated 7.8 ms sooner on this machine. Absolute costs and font behavior may differ on another desktop. This small comparison cannot isolate a portable percentage improvement or demonstrate multi-user performance.
