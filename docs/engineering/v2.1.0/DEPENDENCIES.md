# OpenComms 2.1.0 dependency checklist

The source beta uses locked dependencies. A local build cannot establish the current status of a registry or advisory service.

## Node and npm

The npm runtime requires Node.js 22.14.0 or later. Standalone release builds require Node.js 22.24.0. Before distributing binaries, verify the signed runtime and repeat the checks below with current registry access.

```sh
npm ci
npm run audit
npm audit
npm ci --prefix desktop
npm audit --prefix desktop
```

Review the [root lockfile](../../../package-lock.json), [desktop lockfile](../../../desktop/package-lock.json) and any new advisories. Check both the default installation and an installation without optional model providers.

## Desktop

Review updates in the [Rust lockfile](../../../desktop/src-tauri/Cargo.lock) against the RustSec advisory database. Build and test the locked versions. Six archives were unavailable during offline verification.

| Crate | Version |
| --- | --- |
| `async-executor` | 1.14.1 |
| `cookie` | 0.18.4 |
| `form_urlencoded` | 1.2.3 |
| `pin-project-lite` | 0.2.19 |
| `serde_json` | 1.0.157 |
| `url` | 2.5.9 |

Follow the [desktop instructions](../../../desktop/README.md) and the [Windows release checks](../../WINDOWS_RELEASE.md) with the reviewed lockfile. The beta contains no prebuilt installer.
