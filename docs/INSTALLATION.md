# Install and maintain OpenComms

**v1.6.0 is an unpublished review candidate.** The [package version](../package.json) is `1.6.0`. The corresponding release tag would be `v1.6.0`. Use a trusted local build or an approved package. Publication and distribution still require review and approval.

| I want to use                                           | Start here                                                                  |
| ------------------------------------------------------- | --------------------------------------------------------------------------- |
| Windows CLI, TUI or browser console                     | [Portable executable, Inno Setup or the Windows setup wizard](#windows-cli) |
| Linux x86_64 CLI, TUI or optional local console service | [Standalone Linux archive](#linux-cli)                                      |
| Desktop application with its matching coordinator       | [Windows NSIS or Debian amd64](#native-desktop)                             |
| A local Node.js installation                            | [npm package from a reviewed checkout](#local-npm)                          |

For an existing installation, read [Update, repair and rollback](#update-repair-and-rollback) first. Keep project files outside application and extraction directories. Use a disposable project for the first check.

## Before running a package

Check the source, intended platform, version and exact file name. Compare the SHA-256 digest with the single matching entry in a trusted manifest or with a separately verified build record. Stop if it is missing, duplicated or different. A checksum alone cannot establish publisher identity. See [Windows package verification](WINDOWS_RELEASE.md#check-a-download-and-upgrade).

The [release workflow](../.github/workflows/publish-release.yml) prepares checksums for the portable Windows executable, two Windows installers and one Linux CLI archive. Verify local npm and Debian packages against their own build records. The separate [Claude Desktop extension](CLAUDE_DESKTOP.md) is an unsigned MCPB that you can build locally with `opencomms pack claude-desktop` after inspecting its generated files. The desktop configuration also lists AppImage as a build target. This guide covers the tested Debian packaging path on Linux.

## Windows CLI

Choose one installation method for the Windows x64 build. The CLI includes its own runtime. Host-side MCP servers and hook scripts can still require Node.js 22.14.0 or later.

- For a **portable copy**, keep the verified `opencomms.exe` in its own folder. Run `.\opencomms.exe version` from that folder or invoke it by full path. Opening the standalone executable with no arguments normally starts the Windows setup wizard.
- For **Inno Setup**, run `OpenComms-Setup-1.6.0.exe` as the intended user. The default folder is `%LOCALAPPDATA%\Programs\OpenComms`. The Start Menu launcher opens the browser console. The desktop shortcut is selected by default. Adding the CLI folder to the user PATH is optional. Open a new terminal after a PATH change. See the [Inno installer](../installer/OpenComms.iss).
- To use the **standalone wizard**, run `.\opencomms.exe install-wizard` from a separate folder. Review the installation directory, shortcuts and PATH choice. Wait for the wizard to finish. Preserve `opencomms-wizard.json` in the installed directory. The [wizard](../src/cli/wizard.ts) uses Windows PowerShell and records the files it owns.

Inno and the wizard use the same default folder. Keep the original installer family for that folder. If setup reports an existing executable, receipt or shortcut, identify its owner before making changes.

## Linux CLI

The archive targets Linux x86_64. Use a fresh extraction directory. First compare the archive digest to the trusted build record.

```sh
sha256sum opencomms-linux-1.6.0-x86_64.tar.gz
```

After that comparison passes, extract and check the [five payload files](../scripts/build-release.mjs). Proceed to `version` only if all five checks pass.

```sh
tar -xzf opencomms-linux-1.6.0-x86_64.tar.gz &&
  sha256sum -c opencomms/SHA256SUMS &&
  ./opencomms/opencomms version
```

For portable use, keep the extracted folder and invoke the binary by its full path. For a per-user installation, run the [installer](../scripts/install.sh) from the extraction directory without elevation. This example uses the local binary and leaves the shell profile unchanged.

```sh
./opencomms/install.sh --version v1.6.0 --exe "$PWD/opencomms/opencomms" \
  --bin-dir "$HOME/.local/bin" --no-path-edit
"$HOME/.local/bin/opencomms" version
```

Keep the hidden `.opencomms-install` receipt beside the installed binary and save the matching installer. Use an absolute directory without symlinks. Without `--exe`, the installer downloads a release. Without `--no-path-edit`, it may append a PATH entry to `~/.profile`. If the folder is absent from PATH, use the full executable path.

### Optional systemd user service

Only set up background coordination for a project you intend to keep active. Add `--service --project "/absolute/path/to/project"` to the per-user install command. Keep the supplied [unit template](../installer/linux/opencomms.service) beside the script. The installer writes `opencomms.service` under `$XDG_CONFIG_HOME/systemd/user` or `~/.config/systemd/user`. It leaves activation to you.

Inspect the executable, working directory and project in the unit. The console uses loopback port 4919 by default. If you approve starting it now and at future user-service startup, run the following in a systemd user session.

```sh
systemctl --user daemon-reload
systemctl --user enable --now opencomms
systemctl --user status opencomms
```

Doctor only checks the unit path. Verify service ownership, live status and the selected project separately. The service runs the local browser console. A remote node daemon is unavailable.

## Native desktop

The desktop application includes a private coordinator. Keep the matching shell, assets and coordinator together. Install a CLI separately if you also want the `opencomms` command.

On **Windows**, use the reviewed `OpenComms-GUI-Setup-1.6.0.exe` NSIS package. Ensure WebView2 is available. Launch OpenComms Tauri Desktop GUI and select the intended project. See [Windows packaging and test gates](WINDOWS_RELEASE.md#verify-installation-and-removal).

On **Debian amd64**, use a trusted local desktop package. Replace the example path with the exact reviewed file and check its digest and metadata.

```sh
DEB='/absolute/path/to/reviewed-package.deb'
sha256sum "$DEB"
dpkg-deb --field "$DEB" Package Version Architecture Depends
```

Expect `open-comms-tauri-desktop-gui`, version `1.6.0`, architecture `amd64`. Ensure the listed runtime dependencies, including GTK 3 and WebKitGTK 4.1, are available. With system administrator approval and dependencies installed, install the package and verify the registration.

```sh
sudo dpkg --install "$DEB"
dpkg-query --show open-comms-tauri-desktop-gui
dpkg --verify open-comms-tauri-desktop-gui
```

Run `opencomms-desktop` as the ordinary desktop user in a graphical session. The [Linux verification record](engineering/v1.6.0/LINUX_VERIFICATION.md#real-debian-package-installation-and-removal) identifies the exact tested builds and environment.

## Local npm

Use [Node.js 22.14.0 or later](../package.json). To prepare a local package, use a clean, reviewed checkout with the lockfile and build tools described in [Development](DEVELOPMENT.md#build-from-a-clean-checkout). Dependency installation may need registry access or a prepared cache.

```sh
npm ci
npm run build
npm pack --ignore-scripts
```

Keep the resulting `opencomms-1.6.0.tgz` and its digest. Place the reviewed archive in a dedicated tools directory outside the source and work projects. From that directory, install into the local prefix.

```sh
npm install --prefix . --ignore-scripts --no-audit --fund=false ./opencomms-1.6.0.tgz
node ./node_modules/opencomms/dist/cli/main.js version
```

Use `./node_modules/.bin/opencomms` on Linux or `.\node_modules\.bin\opencomms.cmd` in PowerShell from this directory. For project commands supply `--project` with the actual absolute project path. The [npm package test](../scripts/test-npm-package.mjs) checks the package inventory and local installation.

## Verify the installation

Run the following with the intended CLI from the project root. Substitute the full executable or npm launcher path if needed. Use `Get-Command opencomms -All` in PowerShell or `type -a opencomms` in Bash to identify competing copies.

```sh
opencomms version
opencomms license
opencomms init --status --project . --json
opencomms doctor --project . --json
```

For this candidate, expect `opencomms 1.6.0 (state schema v2)` and the MIT notice. Inspect project binding, both journals and any reported integration problems. A fresh project may have no host registrations. A successful file check cannot establish provider authentication or delivery.

- For the [terminal](TUI.md) or [browser](GUI.md#open-a-project), use `opencomms tui --project .` or `opencomms gui --project .`. The browser launch uses a one-use ticket. With `opencomms gui --server --project .`, use the printed loopback address and private key file. Keep credentials and launch URLs private.
- In the **desktop application**, confirm the project path and inspect Overview and Integrations. The native sidecar uses a private bridge. For startup or version mismatches, see [desktop recovery](../desktop/README.md#transport-and-recovery).
- For **existing clients**, follow [provider setup](guides/providers.md) and [confirm a real exchange](ONBOARDING.md#confirm-a-real-exchange). Keep existing conversations open. Do not launch a replacement to validate a linked session.

## Update, repair and rollback

1. Preserve unfinished work and keep the old application, installer and associated host files. Pause coordination, inspect outstanding deliveries and stop the relevant controllers safely. For a service, use `systemctl --user stop opencomms`. Follow [the pre-upgrade checklist](MIGRATION.md#before-changing-versions) before any candidate writes.
2. Upgrade the same installation. Use the matching Windows installer or the new executable's wizard. Replace a closed portable copy. For a Debian desktop, use the reviewed replacement package. For local npm, install the new tarball into the original tools prefix. On Linux, repeat the local installer command with the new binary, tag and original directory, including service options when refreshing a unit.
3. Repeat [verification](#verify-the-installation). For damaged integrations, inspect `opencomms doctor --project . --json` before authorising `opencomms doctor --fix --project .`. This can update multiple eligible project integrations. Rerun doctor afterward. Missing installations and identity decisions require explicit [setup](CLI.md#installation-and-repair). Preserve custom files and resolve ownership conflicts before retrying. For a broken executable or desktop sidecar, reinstall the matching package.
4. If returning to an older version, follow [the rollback procedure](MIGRATION.md#return-to-an-earlier-build). After new writes, preserve the new state separately and reconcile all work before restoring an older matching snapshot. A binary downgrade cannot reverse provider actions or convert journals. The Linux installer requires `OPENCOMMS_ALLOW_DOWNGRADE=1` for an intentional software downgrade. Limit that setting to the reviewed operation.

After a successful update, restart only the controllers you intend to use. For a previously active user service, verify its project and executable. Run `systemctl --user daemon-reload` after a unit change, then `systemctl --user start opencomms` when ready.

`opencomms update --check` contacts GitHub to compare stable versions. Its result cannot certify an unpublished candidate. [In-place update](../src/cli/update.ts) with `opencomms update` only supports a user-owned standalone Linux x86_64 executable named `opencomms`. Desktop automatic updates are disabled. Keep different builds from writing to the same project.

## User data

Protect the complete project and any worktrees, including uncommitted changes, host settings, the private `.opencomms/` directory and any legacy `.opencode-comms/`. The [backup command](ONBOARDING.md#back-up-and-recover) covers the channel and orchestration documents. Preserve archives, pins, runtime receipts, logs, TUI preferences and generated integration files separately. Treat backups as sensitive.

[Workspace preferences](../src/gui/workspace.ts) normally live in `%LOCALAPPDATA%\OpenComms` on Windows or `$XDG_CONFIG_HOME/OpenComms` on Linux, defaulting to `~/.config/OpenComms`. `OPENCOMMS_CONFIG_DIR` overrides this location. Desktop window state and lifecycle logs use [separate per-user storage](../desktop/README.md#startup-and-project-selection). Review any retained settings privately before removing them.

## Remove OpenComms

If retiring a project integration, use `opencomms uninstall <host> --project .` from that project **before** removing the CLI. Check [provider-specific removal](guides/providers.md) for client entries, extension removal and manual profiles. Keep shared files needed by other clients. Removing the application leaves project history, provider accounts and independently installed integrations under your control.

| Installed through     | Removal                                                                                                                                                                                                                                                                                                                                |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Windows Inno or NSIS  | Close the matching application and use its own entry in Windows Installed apps. Check shortcuts and any optional PATH entry.                                                                                                                                                                                                           |
| Windows wizard        | Use its uninstall shortcut or run the installed executable with `uninstall-self --confirm` after reviewing the tracked files. Removal continues after the CLI exits. Check the reported installer log for the result.                                                                                                                  |
| Portable copy         | After closing the program, remove only its reviewed standalone files.                                                                                                                                                                                                                                                                  |
| Linux per-user script | If enabled, run `systemctl --user disable --now opencomms` first. From the extraction directory run `./opencomms/install.sh --uninstall --bin-dir "$HOME/.local/bin"`, substituting the original directory. Run `systemctl --user daemon-reload` after unit removal. Inspect any installer-added PATH line in `~/.profile` separately. |
| Debian desktop        | Close the application. With administrator approval use `sudo dpkg --remove open-comms-tauri-desktop-gui`.                                                                                                                                                                                                                              |
| Local npm             | From the dedicated tools directory run `npm uninstall --prefix . opencomms`. Keep the original tarball separately if needed for recovery.                                                                                                                                                                                              |

If an installer reports changed files, an unknown receipt or an interrupted replacement, preserve the files, logs and recovery copies. Inspect them with the original installation records before proceeding. Never delete the project directory as an uninstall step.
