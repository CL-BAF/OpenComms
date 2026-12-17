# Native sidecar and MCP framing review

Reviewed and verified locally on 2026-12-17 using Windows x64 and Node 22.14.0. This checkpoint covers local transports. No provider, account or linked conversation was used.

## Wire contracts

| Boundary               | Limit and behaviour                                                                                                                                                                                                             |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Native request         | The [Rust encoder](../../../desktop/src-tauri/src/bridge_io.rs) allows 4,000,000 bytes including LF and 1,000,000 UTF-16 units excluding LF. [The TypeScript sidecar](../../../src/orchestrator/bridge.ts) applies both limits. |
| Native hello and reply | Rust permits 16,384 bytes for the hello and 4,000,000 bytes for each subsequent reply, including LF. The coordinator announces first and ignores commands until it receives a valid `hello_ok` acknowledgement.                 |
| MCP                    | [The stdio server](../../../src/mcp/server.ts) permits 1,048,576 bytes before LF and up to 16 MiB per response. Valid non-object JSON receives `-32600`. Malformed or ambiguous frames receive `-32700`.                        |

The earlier native reader could decode malformed bytes as replacement characters. Both JSON handlers accepted repeated keys by retaining the last value. [The shared reader](../../../src/core/json-frames.ts) bounds each byte buffer, handles characters split across chunks, decodes strictly, and resumes at the next LF after discarding an invalid frame. An incomplete tail at EOF never executes. Object requests, including the native acknowledgement, go through `parseJsonDocument`. Duplicate keys are refused at any nesting level, including equivalent escaped spellings. Its 100,000-token and depth-128 limits also apply.

The [CLI bridge](../../../src/cli/main.ts) now waits for each output write callback. A broken pipe ends dispatch without writing a replacement response. MCP retains its existing write and post-write receipt sequence. Large task detail pages and compact task receipts still use the existing board API. If a response cannot be encoded within the native budget, the sidecar returns a small correlated failure. For a mutation, `code: outcome_uncertain` and `outcome: unknown` mean the operator must check persisted state and the request ID before retrying.

## Local evidence

- [Eleven independent frame tests](../../../test/unit/core/frame-review.test.ts) covered split UTF-8 and UTF-16, invalid input, CRLF, duplicate acknowledgement and argument fields, nesting depth, boundary sizes, backpressure, broken pipes, response correlation, EOF and a real Node CLI child writing a disposable project.
- The [packaged probe](../../../test/unit/core/bridge-parity.test.ts) initially skipped because the checkout had no staged Windows sidecar. Staging an isolated unsigned build exposed an obsolete `--port` argument. The probe now uses the [Rust launcher's](../../../desktop/src-tauri/src/coordinator.rs) exact `bridge --project <profile> --bootstrap` arguments, verifies empty selection, then selects a separate disposable project before checking the node and runtime catalogue. All prior handshake and capability checks remain.
- Both isolated TypeScript builds passed. The final Node run passed **127 of 127** tests across `frame-review`, `bridge-parity`, `mcp-size`, `mcp-server`, `mcp-reliability`, `mcp-pull`, `mcp-capabilities`, `mcp-profiles`, `mcp-principal`, `orchestrator`, `gui-upgrade` and `review-board`. All four CLI startup and CommonJS bundle tests also passed. No tests skipped in the final run.
- The copied standalone MCP bundle and Windows executable recovered at the next line after duplicate fields, invalid UTF-8 and oversized input. A valid mutation persisted once. An unterminated trailing mutation had no effect.
- The default offline Cargo cache lacked `syn 3.0.5`. A diagnostic run used `syn 3.0.10` in a temporary harness only. The final [Rust transport probe](../../../scripts/test-desktop-bridge.mjs) used the verified offline cache and **the original desktop lockfile versions**, including `syn 3.0.5`. All **23 of 23** tests passed against the isolated unsigned coordinator, including startup, command correlation, workspace isolation and shutdown.

The tested executable had SHA-256 `2b4a35ffa3e3a63ffbd53a8f5d2c297af00d0573e27cf84f1cfa13b2d10600b0`. It was an intermediate engineering build. Repeat the probe on the final release bytes. This pass did not test signing, installation, a visible WebView, Linux or authenticated vendor interoperability.
