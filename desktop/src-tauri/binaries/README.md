# Coordinator sidecar

The native shell requires the standalone coordinator from the same release.
Generated binaries are ignored by Git.

From the repository root, use the pinned Node version and run
`npm run build`, `npm run build:release` and
`node scripts/build-desktop-sidecar.mjs` on the target platform.
The packaging hook also runs this last check before a Tauri release build.

The script reads the release SHA256SUMS, checks the executable version,
validates its protocol and exact operation list, acknowledges the greeting
and requires clean shutdown. The target-specific sidecar is replaced only
after verification. A checksum from the same build detects accidental
changes. It provides no independent publisher signature.
