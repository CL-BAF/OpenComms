# Verification results

## 8a6d8de baseline, Windows x64

Node 22.14.0, npm 10.9.2, Git 2.56.1. The host executable search path was constrained during local tests to keep vendor CLIs out of provider detection. Local v1.5.0 distribution and logs are held in ignored test output.

| Check | Result | Evidence |
|---|---|---|
| npm ci --prefer-offline --fetch-retries=0 --no-fund | Passed with warning | 35 packages. ini 7.0.0 engine warning. |
| npm run build | Passed | tsc and self-contained esbuild adapters |
| npm run typecheck | Passed | strict tsconfig |
| npm run format:check | Failed | 124 files on a CRLF checkout. Rechecking with end-of-line auto passed. |
| npm run test:unit | Passed with one skip | 439 tests, 438 passed, 0 failed, 1 missing packaged Windows sidecar, 19.260 s |
| npm run test:contract | Passed | 2/2 host-neutrality tests |
| npm run audit | Blocked | npm security endpoint request failed in restricted network, exit 1. No vulnerability count available. |
| node scripts/test-browser-workflows.mjs | Passed with probe warning | Real Chrome with real local state, 23 checks per surface, browser and emulated native contract. No uncaught page errors. OpenCode executable version detection logged EEXIST trying to initialise user config. No development agent or authenticated model launched. |
| test:live and test:all | Not run | Full test depends on an authorised OpenCode server, credentials, disposable OPENCOMMS_LIVE_PROJECT and a model for idle exchange. The combined script includes the live suite. |
| test:vendor | Not run | Needs explicit OPENCOMMS_VENDOR_LIVE opt-in, host, disposable project and authenticated runtime. No such opt-in. |
| Graphify | Unavailable | No checked-in graph, CLI or Python module. Source inspection and search used instead. |

Historical release CI, live model interoperability, browser automation, native IPC fixtures and installed desktop execution are separate gates. A skipped check is never a pass.
