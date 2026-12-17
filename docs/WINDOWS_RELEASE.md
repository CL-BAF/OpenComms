# Windows release

Normal Windows users should download the clearly named `OpenComms-Setup-x.y.z.exe`
from the release artifacts. It is an Inno Setup 6 per-user installer: the
default destination is `%LOCALAPPDATA%\Programs\OpenComms`, a Start Menu entry
and desktop shortcut are enabled by default, and the OpenComms icon is included.
The optional user-PATH integration is opt-in.

The installed shortcuts run `OpenComms.vbs gui` through `wscript.exe`, so no
console window is required. The GUI is an embedded offline HTML/CSS/JavaScript
frontend served by the local loopback backend. It restores a valid recent
project or presents a project picker; it never uses the install directory as a
project merely because the shortcut was launched there.

Build on Windows with Node 22.14.0 and Inno Setup 6.4.x. Run these commands in the source checkout.

```powershell
npm.cmd ci
npm.cmd run build:release
```

The output in `dist-release/` includes `opencomms.exe`,
`OpenComms-Setup-x.y.z.exe` and the executable SHA-256 checksum.

**Run the installer smoke test only in a fresh disposable Windows account or VM.**
Inno writes to the real per-user registry and the account's Desktop and Start
Menu even when its destination is temporary. The test refuses a detected
installation, existing shortcut locations or an account missing those folders.
Keep the flag unset on your normal account. In the disposable account, use
the checkout containing the built artifacts.

```powershell
$env:OPENCOMMS_DISPOSABLE_WINDOWS_PROFILE = "1"
try {
    npm.cmd run test:windows-release
    if ($LASTEXITCODE) { throw "Installer smoke failed" }
} finally {
    Remove-Item -LiteralPath Env:OPENCOMMS_DISPOSABLE_WINDOWS_PROFILE
}
```

The smoke test installs into a temporary directory, checks both shortcuts,
starts the installed GUI over loopback, uninstalls and checks a separate
project state file for changes. Inspect registration and shortcut cleanup
before discarding the test account.

Uninstall removes the installed application and shortcuts. It does not remove
any project-local `.opencomms` state or archives.
