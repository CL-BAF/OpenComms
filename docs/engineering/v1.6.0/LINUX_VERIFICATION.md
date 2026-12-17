# Linux verification for v1.6.0

These are local engineering builds. All projects, identities and provider responses were fixtures. The package and executable digests identify individual runs and carry no publisher signature.

## Environment and isolation

On 17 December 2026 UTC, the team tested Linux x86_64 on the Windows x64 development host with [QEMU direct kernel boot](https://www.qemu.org/docs/master/system/linuxboot.html). The early source and package checks used software emulation. The desktop exercises used [WHPX](https://www.qemu.org/docs/master/system/i386/whpx.html), six virtual CPUs and 14 GiB of guest memory. The guests had no network interface besides loopback, no host directory mounts and no vendor authentication. Each boot started with a fresh in-memory filesystem. Selected results left the guest over a write-only virtual serial port. The host compared SHA-256 with the guest before inspecting them.

The verifier checked the signed MSYS2 package index and the QEMU 11.1.4 package hashes. It checked Debian 13.8 release signatures with [Debian archive keys](https://ftp-master.debian.org/keys.html), the SHA-256 of the x86_64 package index and the hashes of packages used in the guests. The build environment assembled a subset of Debian packages and the 6.12.117+deb13-cloud-amd64 kernel. Git was 2.47.3. The Linux Node 22.14.0 distribution matched the signed release checksum using the [Node.js release keys](https://github.com/nodejs/release-keys). npm was 10.9.2. Input archives contained sources from Git and the indicated patches. The npm cache contained integrity-matching lockfile packages only. Cargo used a local sparse index and verified crate archives with the committed lockfile. All builds ran offline as an unprivileged user.

A missing UTF-8 locale and a missing `getopt` in the early guest prevented reliable shell checks. Adding the corresponding Debian files fixed the fixture. The early graphical test also reported an absent accessibility bus. Later runs included AT-SPI and observed successful bus activation. A QEMU interrupt-vector warning at boot and Node SEA section-name warnings during injection did not prevent the subsequent explicit checks.

## Command line and terminal

| Source | Check | Observed result |
|---|---|---|
| `e7ee647` with the pending `da417b5` repairs | Offline install, release build, Linux tarball smoke and copied standalone | Passed checksums, exact payload, loopback console, isolated installation, update, restoration and uninstall. Generated a user service file without enabling it. The copied executable passed five local integration installations, a plugin import and a linked exchange with synthetic identities. |
| `da417b5` | Full Linux unit and contract runs | 1,136 unit passes, seven platform skips, zero failures. Two contract passes. |
| `6586429` | Real Git repository fixtures on a case-sensitive filesystem | 18/18 including backslashes and whitespace in POSIX filenames. |
| `ce23b19` with the terminal script from `0c2b0b4` | Python 3.13.5 pseudoterminals, CLI and standalone | Normal and interrupted exits restored terminal attributes and escape modes. Resize, search, input overflow and paging through 510 retained envelopes passed. Queue and message state stayed unchanged. |

From a clean Linux x86_64 checkout with the pinned Node release and Python 3, run the following. Use a fresh output directory for each release build.

```sh
npm ci
npm run typecheck
npm run test:unit
npm run test:contract
npm run build:release
node scripts/test-linux-release.mjs
node scripts/test-standalone-artifacts.mjs dist-release/opencomms
OPENCOMMS_TEST_STANDALONE=1 python3 scripts/test-terminal-linux.py
```

## Native desktop

The build guest used Rust and Cargo 1.96.0, GCC 14.2, Tauri 2.11.5, the Tauri CLI 2.11.4, GTK 3.24.49, WebKitGTK 2.52.6 and libsoup 3.6.5. The [desktop guide](../../../desktop/README.md#linux-desktop-packaging) lists the source build, hidden window and extracted package commands. Xvfb ran on private local displays with explicit authentication, TCP disabled, a new session bus and temporary application profiles. The smoke tests did not disable the WebKit sandbox.

- `e7e6a19` passed all 34 Rust application tests and 28 transport tests with a real Linux coordinator. The CLI archive transferred from this guest matched `09241241de04dab9ab4d2e7ec3c8b45292a77cc41ca4e21400680400a6e0200e`.
- `ce23b19` with the Linux hidden-window changes passed the separate WebKit interaction test in 1.48 seconds. A matching Windows build passed its hidden WebView2 run in 2.50 seconds. The first Linux Debian bundle declared GTK and WebKit dependencies twice and had an empty application category. Tauri already supplies [Debian runtime dependencies](https://v2.tauri.app/distribute/debian/). The configuration now selects the [DeveloperTool category](https://v2.tauri.app/reference/config/#category) and relies on the generated dependency list.
- `0aea377` with the bundle changes produced a package with one entry per required library. Seven files matched the build, including the exact standalone executable and the GUI after accounting for Tauri's DEB marker. The mapped process and sidecar completed the handshake. Normal window close saved dimensions and stopped the coordinator. A verified 1280×800 capture exposed a broken wordmark and version, and a truncated project prompt.
- `0c2b0b4` with those changes and the CSS from `2b9fb83` passed 34 Rust tests and 28 transport tests. The separately opted-in hidden WebKit workflow passed in 1.47 seconds. The sidecar reported 59 operations and SHA-256 `7d7c8de40ca4a7db141b367c263ef250ab1e70d8975fe210b868ac0eb23555fa`. A diagnostic tar preview used the wrong leading `./` in the desktop entry path. The independent extraction, `desktop-file-validate`, exact category, file identity and startup checks all passed. The second capture showed the unbroken name, version and project label. Chrome reproduced the original failure at 1024 pixels and passed the correction at widths 1280, 1024, 821 and 360 with two font settings.

The optional Linux workflow checks the extracted desktop in a separate read-only job. It targets Ubuntu 24.04 to avoid the [retiring 22.04 hosted runner](https://github.com/actions/runner-images/issues/14254). Neither this workflow nor a local Debian 13 build proves compatibility with older glibc versions. Follow [Tauri's baseline guidance](https://v2.tauri.app/distribute/appimage/) when selecting distribution targets.

## Real Debian package installation and removal

The next build used `2b9fb83` plus the pending Linux package and WebKit changes. The package SHA-256 was `149e18a9c983b42291e0f708b6b8db777bc392cc2fe191c94b855bd4787b540f`. After the extracted launch passed, the verifier exported the unsigned amd64 Debian package, compared its SHA-256 on the host and in a second guest, and checked the control archive. It contained `control` and `md5sums` with no maintainer scripts.

The installation target was a separate Debian 13.8 minbase root in a throwaway, disconnected Linux guest. [Debootstrap](https://manpages.debian.org/trixie/debootstrap/debootstrap.8.en.html) checked the local mirror's signed Release with the Debian archive keyring. The first bootstrap attempt needed Debian's `wget` executable even for the local mirror. Supplying that dependency and repeating the check succeeded. APT installed the runtime libraries, fonts, Xvfb and test dependencies from the local mirror. It reported a consistent dependency set. The application ran as UID 1000. Only the package manager and preparation of the disposable operating system required guest root.

1. `dpkg --install` registered the package. `apt-get check` and `dpkg --verify` passed. The application entry declared `Categories=Development;`.
2. `node scripts/test-linux-desktop.mjs --installed --deb "$DEB" --sha256 "$DEB_SHA256"` compared the package database and all seven installed files with a fresh extraction. The check verified regular files, owner, permissions and hashes. It located the mapped process at `/usr/bin/opencomms-desktop` and its child at `/usr/bin/opencomms-coordinator`, observed the handshake, issued a normal close and confirmed saved geometry and clean exit. The capture from this run matched the reviewed second window byte for byte.
3. Reinstallation of the same package passed verification and a second installed launch and shutdown. This tested repair of the same version. No older native package upgrade is implied.
4. `dpkg --purge open-comms-tauri-desktop-gui` removed the application, coordinator, launcher and icons. `apt-get check` passed and `dpkg -C` reported no outstanding issues. Independent fixture files in the user's project data and settings survived with their original contents.

This exercise used a package database inside a minimal guest. Full desktop menus, a persistent login session, service enablement, signing, AppImage, hosted CI and distribution-specific upgrades still require separate evidence. No binary left the local verification workspace for distribution.

## Notice path and eight installed files

The next package included the MIT licence. The initial Debian check expected a directory based on the binary name. The real archive contained `usr/lib/OpenComms Tauri Desktop GUI/LICENSE`. The [Tauri Debian bundler](https://github.com/tauri-apps/tauri/blob/dev/crates/tauri-bundler/src/bundle/linux/debian.rs) places resources under the configured product name. Commit `6c3814a` uses that exact name and continues to require one unique regular file per expected path. The Linux CLI, copied executable, tar and user installation checks passed independently.

The original amd64 package SHA-256 was `43897c67625c1dd616e6be2c05e44eb1241e0c1b41980df8556be945a52c1519`. An initial install check compared an LF licence to a reference with Windows line endings. We used Git's exact LF bytes as the reference and repeated the exercise on the same package. On a fresh Debian 13.8 minbase installation the eight-file check passed. Both installed launches verified mapped processes, WebKit window, coordinator handshake and graceful exit. Reinstallation and purge passed. User project and preference files survived. The reviewed 1280 × 800 fixture capture had SHA-256 `358b89fae68502495ffdff3c62324b25a91b6282d83a118623b7cecfd8ab4ab2`.

## npm consumer on Linux

For `58b4296`, the disconnected Debian x86_64 guest used Node 22.14.0, npm 10.9.2 and lock-verified cache contents. We checked the cached public toml metadata and tarball against the locked version, URL and SHA-512 before use. A fresh `npm ci` and `npm run test:package` exercised the generated command, its linked target, a named package import, copied adapters and loopback console. The two synthetic shell identities were private fixtures. A separate selection of 39 tests passed 38 and skipped the case requiring a signed Windows Node distribution. All three two-worker scheduler smoke scenarios passed. [Package comparison](RELEASE_CI.md) describes the Windows rerun.
