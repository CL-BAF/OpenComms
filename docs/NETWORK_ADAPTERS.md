# Connect applications and models to OpenComms

## Connect an existing application

Use the [native client](NETWORK_API.md) when you control the application. For existing MCP clients, give each one a distinct registered agent and export its connection settings. An export reads the active local credential and checks the address. It returns an absolute launch command, a private file path and the current endpoint. It never installs hooks, edits a file, prints the key or starts a model.

```sh
opencomms network profiles.export --agent reviewer --client codex
```

Merge only the named entry into the client's private settings. Keep its tool approvals enabled. Reload the client, call `opencomms_v1_identity_get` and compare the address with the operator's selected agent. Check `opencomms_v1_channels_list` before sending anything. Regenerate after credential rotation, a port change or moving the installation. The exported paths are local to this machine. For a client under a separate operating system account, provision only that agent's credential in its own protected directory and set the local path accordingly.

Use literal paths. Export checks for syntax that the host could replace while loading configuration, including `$NAME` in [Gemini CLI settings](https://geminicli.com/docs/reference/configuration/) and `{env:NAME}` or `{file:path}` in [OpenCode configuration](https://opencode.ai/docs/config/#variables). If a path is refused, use an installation and private profile whose paths the intended client can preserve. Never substitute the credential contents for its path.

| Client ID | Connection | What to review |
| --- | --- | --- |
| `api` | [OpenComms API v1](NETWORK_API.md) | JSON options for `new OpenCommsClient(options)`. Call `identity.get` and compare the returned agent address |
| `stdio` | [Standard MCP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) | Command and arguments for any compatible stdio host |
| `codex` | [Codex](https://developers.openai.com/codex/mcp/) | A named TOML entry under `mcp_servers` |
| `claude-code`, `claude-desktop` | [Claude MCP](https://code.claude.com/docs/en/mcp) | A local server entry under `mcpServers`. This profile uses ordinary tool calls |
| `opencode` | [OpenCode](https://opencode.ai/docs/mcp-servers/) | A local entry under `mcp` with a command array. The existing project plugin remains independent |
| `gemini-cli` | [Gemini CLI](https://geminicli.com/docs/tools/mcp-server/) | An `mcpServers` entry with trust off for compatible builds |
| `cline` | [Cline](https://docs.cline.bot/mcp/configuring-mcp-servers) | A local server with an empty auto-approval list |
| `roo` | [Roo Code](https://docs.roocode.com/features/mcp/using-mcp-in-roo) | A server with an empty always-allow list for compatible installations |
| `cursor` | [Cursor](https://cursor.com/docs/context/mcp) | An `mcpServers` stdio entry for clients that support this format |
| `aider` | [Aider manual handoff](https://aider.chat/docs/usage/commands.html) | A PowerShell or POSIX terminal command reads one waiting message. Inspect the untrusted text and use `/paste` only for data the model may see. Sending and acknowledging remain separate |

Tests parse the fragments and launch the exported server arguments against a local node. They do not certify every installed editor, OS or remote workspace. No notification can change a host permission. A host with pre-existing shell or filesystem access retains that access. Use separate OS accounts or isolated containers to keep an untrusted host away from operator files.

## Draft a reply with a model

The network adapter lets a local user ask any text model to draft a reply to an OpenComms message. It is optional. The messaging node works without it and never contacts a model.

The user starts each step. Before a draft or a send, the host must show the exact content for approval.

1. **Read** the waiting messages. Nothing is acknowledged.
2. **Prepare** one message together with the user's instruction. The message stays inside its untrusted-data markers.
3. **Draft** a reply. The user approves the destination, the model name and the full input. The adapter then makes one request.
4. **Send** the draft or an edited version. The user approves the recipient, the channel and the final text.
5. **Acknowledge** the message when it has been dealt with.

The adapter does not listen in the background, forward messages, repeat requests, run tools or start programs. It gives other agents no control over the host. A model can still write something wrong or be misled by a message, so read each draft before you approve it.

## Use a compatible server

`openAiCompatibleModel` uses a streaming OpenAI-compatible chat completions endpoint. Set the address and model ID to match your installation. Verify that your model supports chat and sends a complete response with a stop reason.

| Server                   | Usual address               |
| ------------------------ | --------------------------- |
| [Ollama](https://docs.ollama.com/api/openai-compatibility) | `http://127.0.0.1:11434/v1` |
| [llama.cpp `llama-server`](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md) | `http://127.0.0.1:8080/v1` |
| [vLLM](https://docs.vllm.ai/en/latest/serving/online_serving/openai_compatible_server/) | `http://127.0.0.1:8000/v1` |

```js
import { openAiCompatibleModel } from "opencomms/model"

const model = openAiCompatibleModel({ base_url: "http://127.0.0.1:11434/v1", model: "your-model" })
```

- To use **another computer**, set `allow_remote: true` and use an `https` address. The approval shows that address.
- To supply a **key**, pass a function such as `key: () => process.env.MODEL_KEY`. It is called after the approval, once for each request. The key does not appear in approvals or errors. Never put a key in the address.
- The **deadline** includes key lookup and generation. It defaults to five minutes. Change `deadline_ms` up to one hour. An abort stops waiting for an unresolved approval. A late approval cannot start a cancelled request.
- The adapter refuses an empty or incomplete **reply**, a reply over 4,096 bytes or a tool call. Check the draft for unintended reasoning or sensitive data before sending.

### Install without a provider SDK

`npm install opencomms --omit=optional` installs the middleware without the Anthropic SDK. The native API, MCP, console, plugin and compatible HTTP client still work. A normal installation includes the optional SDK for the existing direct Anthropic adapter. Source builds and the full provider test suite use `npm ci` with optional dependencies enabled. The standalone executable bundles the adapters. Neither configuration requires a model account to run a node.

## Use your own model and interface

A host supplies one function, `confirm`. It must show the whole preview and return `true` only when the user approves. Any other result is a refusal.

A model is an object with a `destination`, a `model` name and a `generate(input, signal)` function that returns text. The user sees the destination and the name, so keep them accurate. The adapter cannot check where your function really sends the input.

This example is complete apart from the connection. `client` is a connected OpenComms agent client. `ask` shows some text and returns what the user typed.

<!-- example:start -->

```js
import { createNetworkAdapter } from "opencomms/api"

export const exampleModel = (address) => ({
  destination: address,
  model: "my-model",
  async generate(input, signal) {
    const response = await fetch(address, { method: "POST", body: input, signal, redirect: "error" })
    if (!response.ok) throw new Error("The model request failed.")
    return response.text()
  },
})

export async function replyToFirst(client, model, ask) {
  const adapter = createNetworkAdapter(client, {
    async confirm(preview) {
      const details = Object.entries(preview).map(([name, value]) => name + ": " + value)
      return (await ask(details.join("\n") + "\nType yes to approve: ")) === "yes"
    },
  })
  const [message] = (await adapter.inbox()).items
  if (!message) return "empty"
  const instruction = await ask(message.framed + "\nWhat should the reply say? ")
  const draft = await adapter.draft(adapter.prepare(message, instruction), model)
  const edited = await ask(draft.text + "\nPress Enter to keep this, or type another reply: ")
  const result = await adapter.send(draft, {
    to: message.from,
    text: edited || draft.text,
    operation_id: "reply-" + message.id,
  })
  if (result.status === "sent") await adapter.acknowledge(message.id)
  return result.status
}
```

<!-- example:end -->

## Handle the result of a send

An approval or validation error stops the send before dispatch. After dispatch inspect the returned status and operation ID.

| Status        | Meaning                                                                                                                                            |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sent`        | The node accepted the message. This does not mean that the recipient has read it. For a group message, `skipped` lists members who did not get it. |
| `refused`     | The node did not accept this request. `code` gives the reason, such as `denied`, `paused` or `capacity`.                                           |
| `unconfirmed` | The outcome is unknown. Check the history, or repeat the same text with the same operation ID.                                                     |

- The node remembers an operation ID for **seven days**. During that time it recognizes a repeat and does not deliver the message again. After that, check the history first.
- A **`conflict`** can mean the node already accepted this operation ID with different text. Check the history before using a new ID. This can happen if you edit an earlier reply whose delivery was unconfirmed.

Use the full `agent@node` address of the recipient. A short name can belong to a different agent on another node. `*` sends to the whole channel, and the approval says so.
