# Windows installer build verification

The standalone per-user installer compiled on Windows x64 with Inno Setup 6.2.2. A second environment checked its three payloads byte for byte. The output is an unsigned local build from `6586429` plus the reviewed installer changes. The installed application, shortcuts, registry edits, upgrade and removal remain untested. No setup program was run.

## Build and checks

The fixture used an isolated checkout under `test/output/inno-review`, Node 22.14.0, the matching dependency lock, a private temporary profile and an explicit path to the verified compiler. For a repeat run, use a clean Windows x64 build directory with locked dependencies, the Windows SDK and a reviewed Inno Setup 6 compiler. Set `ISCC_EXE` to its absolute executable path for the build process.

```powershell
node scripts/build-exe.mjs --out dist-release --require-unsigned
if ($LASTEXITCODE -ne 0) { throw 'Standalone executable build failed' }
node scripts/build-installer.mjs
if ($LASTEXITCODE -ne 0) { throw 'Installer compilation failed' }
Get-FileHash -Algorithm SHA256 -LiteralPath dist-release/OpenComms-Setup-1.6.0.exe
```

- The standalone CLI reported `1.6.0` and state schema v2. The SDK removed the inherited Node signature on a fresh copy. Neither output was signed.
- ISCC compiled the original script in 8.172 seconds and the revision in 8.328 seconds with no warnings. These are individual build observations. The revised script SHA-256 was `FE7D62F2D2C74648696723152CDA3B29CA6114836BB956E6F10E2A46731673AE`.
- The revised setup had product version `1.6.0`, no PE certificate table and 23,063,241 bytes. Its SHA-256 was `887142B4CBCE50ABB2A824F222F935140B5A38BC4D607688AD6EC0196E8CF40A`. These digests identify this run only. Rebuild and recheck the final reviewed commit.
- A separate copy with an intentional preprocessor `#error` failed with ISCC status 2. The wrapper rejected the build, retained the prior setup digest and left no staging directory.
- The isolated test compilation and `release-assets.test.ts` plus `release.test.ts` suites passed 15/15. The architecture and PATH assertions inspect installer source. They cannot exercise Windows installation events.

In a disposable Linux x64 guest, `innoextract --test` and `innoextract --extract` both passed on the resulting setup. Exactly three files were extracted. Their SHA-256 values matched the source inputs.

| Payload         | SHA-256                                                            |
| --------------- | ------------------------------------------------------------------ |
| `opencomms.exe` | `82DB3AF2A14CAD7D83B3CE4009CAEB6C7135551A1663FE05FD029ED75939711E` |
| `icon.ico`      | `146A4454A2D3068B1A263CAF355F78B80D9339EF53348B8BAFC50DEBAF7EC248` |
| `OpenComms.vbs` | `224036EF67251AB7CE1C69B3828908EF026D7AC4A4619F7465CE298B28B5AD9C` |

## Compiler provenance

No installed compiler was available. The [official 6.2.2 release](https://github.com/jrsoftware/issrc/releases/tag/is-6_2_2) was treated as inert input. Its SHA-256 was `8117D10D00A2AD33A1390978EA3872861C330E087914410A6377B22C4C5B8563`. A content-only signature check was inconclusive. Windows `Get-AuthenticodeSignature -LiteralPath` on the exact bytes under their original executable name returned Valid for [the historical publisher](https://jrsoftware.org/inno-setup/downloads/verify), Open Source Developer, Martijn Laan.

The guest used Debian 13's `innoextract 1.9-0.1+b1` from signed archive metadata. The tool advertised support through 6.0.5. Its first run warned about a renamed input file. Retesting with the original extension and a UTF-8 locale completed without warnings. All 89 regular files matched the first extraction. Only regular files and directories under the compiler's application tree were unpacked in the build fixture. The 12 top-level EXE and DLL signatures were valid for the expected publisher. The compiler SHA-256 was `29856CF82D9A993AFD7DA8F99FB89F24D65CE3271C5B042CF387257C8FD7660F`. No global installation or trust-store changes were needed.

## Installation boundaries and pending checks

- The CLI is an x64 binary. [Architecture eligibility](https://jrsoftware.org/ishelp/topic_setup_architecturesallowed.htm) and [64-bit installation mode](https://jrsoftware.org/ishelp/topic_setup_architecturesinstallin64bitmode.htm) are separate settings. Both use `x64` in the compiled 6.2.2 branch. The [6.3.0 revision notes](https://jrsoftware.org/files/is6-whatsnew.htm) recommend `x64compatible` for modern compilers. Compile that branch with the intended release toolchain. Windows on Arm compatibility is unverified.
- User PATH integration is optional. The script distinguishes absent, unreadable and existing values, records ownership before changing PATH and uses [RegWriteStringValue](https://jrsoftware.org/ishelp/topic_isxfunc_regwritestringvalue.htm) to preserve existing string types. Removal checks the marker and exact segment, and deletes a previously absent value only when no other entries remain. Reading again before the edit narrows the window for concurrent changes. Separate registry operations cannot guarantee atomicity. An interruption may leave a marker requiring inspection.
- Before release, test in disposable standard-user Windows accounts with PATH absent, empty, `REG_SZ`, `REG_EXPAND_SZ`, unreadable, already containing the directory and modified after installation. Check unrelated entries, variable references, value types and existing shortcuts after upgrade and uninstall. Exercise cancellation, linked paths, conflicts with the portable wizard, a folder with spaces, and the launcher's behaviour when Windows Script Host is unavailable. Preserve project data and record any manual recovery steps.

## Four-file notice check

At the `d052a3d` milestone the installer gained a separate MIT notice. Inno Setup 6.2.2 produced an unsigned per-user setup file from the Windows x64 build. The Windows SDK and Node 22.14.0 were used for the standalone executable. The local checks exercised the CLI, copied adapter entry points and 59-command bridge parity. Linux `innoextract` in a separate offline guest matched all four expected payloads by digest. No Windows installer was launched.

| Historical input | SHA-256 |
| --- | --- |
| Standalone executable | `41970f5d94d984f5a0c6d0eda6d600032dd993576b356ffe85dd8068a068c1d0` |
| Inno installer | `1939af41cc2a98cc5920fa41a96dc3947543851a40515c686340c6339b73c01d` |

That local build copied the original working tree notice with CRLF. Subsequent clean builds use the LF content from Git with SHA-256 `69a7117d3209e9927716a2a832d4785eaf6e9f7b4cc731d909aefe9c8888f737`. Verify the exact release inputs again before distribution. The shortcuts, Windows registry, upgrade, PATH repair and uninstall gates above remain open.

## Guarded live runner and local fixtures

`04b91cb` and `d8576c3` add two explicitly separate [installer checks](../../WINDOWS_RELEASE.md#verify-installation-and-removal). Both require a disposable Windows account. With the additional PATH selection enabled, the pre-install probe calculates the expected UTF-16 digest before any installer execution. It never returns the PATH text. The default check expects no change. The [task selection](https://jrsoftware.org/inno-setup/documentation/topic_setupcmdline.htm) and [registry type behaviour](https://jrsoftware.org/inno-setup/documentation/topic_isxfunc_regwritestringvalue.htm) follow the Inno documentation.

Nine local test groups exercised the runner using inert files, synthetic observations and a PowerShell calculation with in-memory keys. They covered absent, empty, Unicode and unexpanded entries, duplicate or wrong ownership, payload and shortcut mismatches, preservation of an unrelated file, and exact recovery. The new opt-in tests failed twice on the prior runner. The revised tests passed. No live registry, Windows Script Host or Windows installer execution was part of this local run. CI still needs a disposable Windows profile with real installer records and the separately listed edge cases.
