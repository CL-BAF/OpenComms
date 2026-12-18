# CLI startup follow-up

On 17 December 2026, the median time to start a fresh Node process and print `opencomms status` fell from **128.27 ms to 75.44 ms** on the measured Windows workstation. The two distributions in this comparison differed only in `dist/cli/main.js`. The result applies to this local CLI workload.

## Change and compatibility

[The CLI entry point](../../../src/cli/main.ts) loads the GUI server, bridge, TUI, task and agent clients, onboarding, update and archive handlers when their command needs them. The async doctor export forwards to its existing implementation. Imports use literal paths so the executable bundler can include the modules in a single artifact. A missing command module fails without exposing loader details and preserves a structured error for `--json`.

`runCli(argv)` still returns its result synchronously. Its status, installation, wizard and project registration dependencies remain available at load time. A static traversal of compiled ESM imports and re-exports went from 116 entries to 50, counting the entry point and external package names once each and omitting Node built-ins. Synchronous configuration helpers account for some remaining imports. The change avoids a second dispatcher or a dependency on synchronous loading of ESM through CommonJS.

## Measurements

The [original benchmark](BENCHMARKS.md) recorded 78.394 ms for v1.5.0 and 128.125 ms for the development build at `176b64c`. The follow-up used Windows x64 build 10.0.26200, Node 22.14.0, an AMD Ryzen 9 9950X3D2 16-Core Processor with 32 logical CPUs and 61.6 GiB of RAM.

Each [smoke run](../../../scripts/benchmark.mjs) starts five separate Node processes on a disposable two-member project with 336 messages and 16 pending. It checks the benchmark channel and message counts in stdout. Timing includes process creation, imports, project reads, formatting and exit. There was no discarded startup sample. Four paired runs alternated the launch order as AB, BA, AB, BA. The table reports each build's run medians in collection order, then the median of those four values.

| Comparison             | Build               | Per-run medians in ms              | Median in ms |
| ---------------------- | ------------------- | ---------------------------------- | -----------: |
| Identical dependencies | A, original CLI     | 127.996, 128.535, 128.866, 127.227 |     128.2655 |
| Identical dependencies | B, deferred imports | 75.413, 75.460, 78.485, 75.281     |      75.4365 |
| Earlier snapshot       | A, frozen `176b64c` | 126.021, 126.655, 128.854, 127.411 |     127.0330 |
| Earlier snapshot       | B, deferred imports | 76.632, 74.577, 76.257, 76.154     |      76.2055 |

The controlled comparison saved 52.83 ms per median startup, a 41.2% reduction. The separate frozen snapshot comparison showed a 40.0% reduction. For the controlled pair, a separate `--profile` run measured seven fresh imports of `cli/main.js` per build. Import time inside Node fell from 86.965 ms to 38.521 ms at the median. The import figure overlaps the end-to-end measurement.

To repeat, prepare two isolated distributions with matching package metadata, compiled JavaScript and bundled adapters. Use the same current distribution for the controlled pair and substitute the original compiled CLI entry in A. The measured pair matched byte for byte in 139 of 140 distribution files. The original entry matched the one in `176b64c`. Run these commands for each build in the order above, using the same benchmark script throughout.

```sh
node scripts/benchmark.mjs <build>/dist --smoke
node scripts/benchmark.mjs <build>/dist --profile
```

The script isolates host configuration, suppresses spawning and disables the installer wizard. Repeated runs may benefit from the OS file cache. These figures do not measure a cold machine boot, a provider launch, GUI rendering or startup of a signed installer.

## Verification

[Four startup checks](../../../test/unit/core/cli-startup.test.ts) cover the synchronous interface with optional modules blocked, structured loader errors, requested ESM command execution and a standalone CommonJS bundle. The combined run passed **199 tests in 23 suites** with no failures or skips. The first run lacked the source copy of the Desktop manifest inside the isolated test tree. Restoring an exact copy of the repository manifest resolved that fixture failure.

An isolated Windows single executable was also built from the compiled entry using the repository bundler, Node's SEA preparation step and local `postject`. The executable and ESM distribution each passed version, status, onboarding inspection, doctor, diagnostics, channel creation and listing, invalid agent and task requests, redirected TUI refusal, invalid update arguments and bridge handshake plus session listing.

Each form installed all six project integrations into disposable directories. The OpenCode plugin, MCP server, two hook bundles and Desktop manifest matched the five bundled assets byte for byte. The copied servers for Claude Code, Codex and Gemini CLI returned a tool list when run with Node. No vendor application, account, provider session or remote update check participated.

The CommonJS bundler warned about `import.meta` on an existing source-path fallback in the OpenCode installer. The SEA asset path passed the copy check. Injection warned about the signature of the copied Node binary. The resulting local executable is unsigned. This check provides no signing, installer, native desktop or cross-platform release approval.
