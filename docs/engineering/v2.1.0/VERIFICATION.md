# OpenComms v2.1.0-beta.1 verification

This source beta is intended for testing. The results below apply to the Windows development build. The desktop installer remains unqualified.

## Results

| Check | Outcome |
| --- | --- |
| Windows x64, Node.js 22.14.0 | 4,648 unit tests and both contract tests passed. The serial run skipped 18 tests and had no failures. |
| Follow-up tests | Twelve older runtime cases and the ten-minute queue test passed separately. Five platform or packaging checks remain. |
| Terminal package | Both the default installation and an installation with optional providers omitted worked. Package tests exercised the CLI, JavaScript SDK, MCP, linked adapters and browser console. |
| Network | Two- and three-node loopback runs exercised delivery, recovery after interruption, acknowledgements, explicit permissions and revocation. |
| Browser | Local tests exercised setup, network operations and permission review. A simulated native bridge does not qualify the installed WebView. |

## Historical runtime checks

The upgrade rehearsal used earlier local runtime builds and disposable state. It checked that newer readers preserved waiting work and that incompatible readers refused newer documents without rewriting them. Earlier development builds are optional test inputs and are not distributed with the beta. See [rehearsal instructions](../../DEVELOPMENT.md#rehearse-a-native-runtime-upgrade).

## Remaining checks

- Exercise the packaged coordinator, the signed release runtime, two symbolic-link fixtures and POSIX permissions.
- Repeat current dependency and advisory checks, then qualify the locked native build. See the [dependency checklist](DEPENDENCIES.md).
- Verify the Windows installer, real WebView2 launch, updates and removal. Review the GUI and TUI before the stable release.
- Check live providers in authorised test environments and independently hosted nodes on the target platforms. Local tests establish no compatibility guarantee for those environments.

See [development and testing](../../DEVELOPMENT.md) for reproduction commands and [migration](../../MIGRATION.md) before opening an existing project.
