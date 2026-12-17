# ChatGPT deployment preflight

**OpenComms ships an offline configuration check and a deployment checklist.** They do not start an MCP service, install a ChatGPT plugin, obtain an account token or access a conversation. ChatGPT and the [Codex project MCP integration](CODEX.md) are separate clients.

## Check the proposed configuration locally

From the selected project root, run the following commands.

```sh
opencomms install chatgpt
opencomms doctor --json
```

The installer creates `opencomms-chatgpt/README.md` and `opencomms-chatgpt/mcp-streamable-server.mjs`. Despite the module's filename, running it performs a local check and exits. Doctor checks generated files only. In the [connector report](CAPABILITIES.md#how-to-read-a-connector-report), look for `id: "chatgpt"` and `mode: "scaffold"`. Its only supported capability is `deployment_preflight`. Even when `configuration_validated` is true, the proposed deployment settings still need the separate check below. Reachability, authentication, model communication and verified operations remain unknown.

To exercise the preflight, provide these three values in the environment of the check. Use your proposed identifiers. The example domains are illustrative only.

| Setting                  | Required value                                                                                |
| ------------------------ | --------------------------------------------------------------------------------------------- |
| `OPENCOMMS_PROJECT_DIR`  | The absolute project root containing this scaffold and its `.opencomms` directory             |
| `OPENCOMMS_MCP_RESOURCE` | The exact canonical HTTPS resource identifier, for example `https://tools.example.org/mcp`    |
| `OPENCOMMS_OAUTH_ISSUER` | The exact canonical HTTPS authorisation server issuer, for example `https://auth.example.org` |

```sh
node opencomms-chatgpt/mcp-streamable-server.mjs
```

A zero exit status confirms that the local paths and URL formats passed. The preflight rejects a different project, single-label hosts, `.local` and `.localhost` names, IP literals, credentials in URLs, query strings, fragments and attempts to disable authentication. Keep `OPENCOMMS_ALLOW_UNAUTHENTICATED` unset. The script performs no DNS, TLS, OAuth or model checks. Its exported `assertConfiguration` function returns proposed resource metadata with `transport: "not_installed"` and `authentication: "unverified"`. It does not publish that metadata.

## What a separate deployment needs

Only proceed with an authorised service and a workspace that permits custom MCP servers. Never expose the OpenComms console, forward its local port or share its state directory. Keep credentials outside project files, URLs and diagnostic exports.

1. **Transport.** Provide a dedicated MCP service over public HTTPS using Streamable HTTP, typically at `/mcp`. [OpenAI's connection guide](https://developers.openai.com/plugins/deploy/connect-chatgpt) also describes Secure MCP Tunnel for eligible private deployments. The OpenComms preflight covers the public HTTPS configuration only. It supplies neither transport.
2. **Authentication.** Follow [OpenAI's OAuth flow](https://developers.openai.com/plugins/build/auth) and the [MCP authorisation specification](https://modelcontextprotocol.io/specification/latest/basic/authorization). Publish protected-resource and authorisation-server discovery metadata. Use OAuth 2.1 with PKCE and advertise `S256` in `code_challenge_methods_supported`. Set up a supported client registration method and its matching callback URI. Keep the canonical resource and issuer consistent, including paths and trailing slashes.
3. **Authorisation.** Verify each token using an appropriate signature check or introspection, then check expiry, issuer, audience and required scopes. Return the appropriate OAuth challenge for invalid credentials. Bind each verified principal to the permitted project, member and channels on the server. A tool argument must never choose an arbitrary identity or filesystem root.
4. **Tool permissions.** Begin with no permissions. Pass only a verified scope array to the exported `permittedTools` helper. It returns candidate tool names and ignores unknown scopes, including `*` and `opencomms:admin`. Enforce the same principal, tool, channel and membership checks during tool discovery and execution. Do not forward a remote caller to an unrestricted local MCP server. Keep launches and administrative operations unavailable.

| Scope            | Candidate tools                                            | Effect                                                 |
| ---------------- | ---------------------------------------------------------- | ------------------------------------------------------ |
| `opencomms:read` | `opencomms_status`, `opencomms_inbox`, `opencomms_history` | Read authorised records and preview pending mail       |
| `opencomms:pull` | `opencomms_pull`                                           | Consume pending messages after handover                |
| `opencomms:send` | `opencomms_send`                                           | Submit a message to an authorised recipient or channel |

`opencomms:read` cannot consume messages. The pull and send scopes grant separate operations. The helper supplies neither channel creation nor membership changes. `opencomms join-command review --host chatgpt` prints operator guidance only. Provision membership through an independently authorised service workflow before testing. A local pin cannot authenticate a remote user. Keep peer messages framed as untrusted data and require explicit approval for actions with side effects.

## Verify an approved service

- In an authorised test project, verify that expired credentials, missing scopes and attempts to use another project are refused. Check that a read-only principal cannot consume queued messages.
- For a directly configured server, follow [OpenAI's custom MCP setup](https://developers.openai.com/plugins/deploy/connect-chatgpt). Open ChatGPT Plugins, choose **Add custom MCP server**, review the connection and authentication settings, and inspect the tools discovered from the service. Account and workspace controls determine availability.
- Verify a scoped read first. With separately granted send and pull permissions, exchange a fresh challenge and a distinct correlated response in a dedicated channel. Check the original sender, intended recipient and `reply_to` relationship in the service records. Confirm both participants actually received the exchange. The [local challenge procedure](guides/providers.md#verify-a-reply) illustrates the evidence required. A local CLI check cannot certify a separate remote deployment.
- After changing a custom server, deploy the reviewed revision and refresh its metadata in ChatGPT. Verify the advertised tools again. OpenAI documents separate review rules for published plugins.

OpenComms cannot discover, resume or send unsolicited messages into arbitrary ChatGPT conversations. Conversation identity, background operation, model selection, authentication and an actual exchange remain unverified through this scaffold.

## Repair and remove

Rerun `opencomms install chatgpt` to restore missing, unchanged generated files. Preserve local edits before resolving any conflict. Keep independent service code outside the generated layout. `opencomms uninstall chatgpt` removes recognised local scaffold files. Separately revoke access to any service or plugin you deployed.

The [preflight tests](../test/unit/core/chatgpt-install.test.ts) exercise path and URL validation, denial of unauthenticated operation, scope mapping and credential-safe errors without contacting any provider. See the [connector ledger](engineering/v1.6.0/CONNECTOR_VERIFICATION.md) for live verification gaps. Official guidance was checked on 17 December 2026.
