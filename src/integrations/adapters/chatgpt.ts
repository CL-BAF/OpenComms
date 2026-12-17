/** An installed scaffold is evidence of local configuration files only. */
import { CHATGPT_CAPABILITIES, CHATGPT_SCAFFOLD_DIR, prepareChatGptScaffold } from "../../adapters/chatgpt/install.js"
import { generatedAdapter } from "../generated-adapter.js"

export { CHATGPT_SCAFFOLD_DIR }

export const chatgptAdapter = generatedAdapter({
  id: "chatgpt",
  name: "ChatGPT",
  directory: CHATGPT_SCAFFOLD_DIR,
  files: { "mcp-streamable-server.mjs": "scaffold preflight", "README.md": "scaffold readme" },
  capabilities: CHATGPT_CAPABILITIES,
  details: [
    "Platform setup required. This scaffold checks local project and HTTPS settings only.",
    "No MCP endpoint or OAuth service is installed. Login, runtime and model access remain unverified.",
  ],
  removalAdvice: "Removing local files leaves separately deployed services unchanged.",
  prepare: prepareChatGptScaffold,
})
