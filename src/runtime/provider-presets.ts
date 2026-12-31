/**
 * Starting points for local model servers, shared by the console, the CLI and the terminal. Data only: nothing here looks for a
 * server, sends a request or saves a setting. Defaults and advice were checked against each project's own documentation and
 * source on 2026-12-29. Check them again before changing one.
 */
import type { ProviderConfig } from "./providers/types.js"

export interface ProviderPreset {
  readonly id: string
  readonly label: string
  /** Suggested values for a provider that is not saved yet. The operator can change every one of them. */
  readonly values: Readonly<Pick<ProviderConfig, "id" | "kind" | "base_url">>
  /** What to check on the server itself. Shown as text, never applied. */
  readonly advice: readonly string[]
  /** The project's own page for the advice. */
  readonly source: string
}

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: "ollama",
    label: "Ollama",
    values: { id: "ollama", kind: "openai-compatible", base_url: "http://127.0.0.1:11434/v1" },
    advice: [
      "Ollama can allocate as little as 4k of context. Its guide suggests at least 64,000 tokens for agents. Set OLLAMA_CONTEXT_LENGTH before you start it.",
      "Run ollama ps to see what was allocated.",
    ],
    source: "https://docs.ollama.com/context-length",
  },
  {
    id: "llama-cpp",
    label: "llama.cpp",
    values: { id: "llama-cpp", kind: "openai-compatible", base_url: "http://127.0.0.1:9931/v1" },
    advice: [
      "The Docker examples and older builds use port 8080. Use the address that your server prints.",
      "Set the context size with -c and a short model name with --alias.",
    ],
    source: "https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md",
  },
  {
    id: "vllm",
    label: "vLLM",
    values: { id: "vllm", kind: "openai-compatible", base_url: "http://127.0.0.1:8000/v1" },
    advice: [
      "Start it with --host 127.0.0.1 to keep it on this computer.",
      "Tool calls need --enable-auto-tool-choice and the --tool-call-parser for your model.",
    ],
    source: "https://docs.vllm.ai/en/latest/features/tool_calling/",
  },
]

export const providerPreset = (id: string): ProviderPreset | undefined => PROVIDER_PRESETS.find((p) => p.id === id)
