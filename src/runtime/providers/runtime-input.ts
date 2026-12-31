import type { ChatMessage } from "./types.js"

/** Rebuild the data shown on each provider turn without rewriting the stored
 * conversation. A snapshot belongs to the input just before its reply. Only
 * changes add text, and a tool result always stays paired with its call. */
export function runtimeInput(history: ChatMessage[], current: string | undefined, kind: string) {
  let last: string | undefined
  const messages: ChatMessage[] = []
  const observe = (context?: string) => {
    const input = messages.at(-1)
    if (!input || input.role === "assistant" || !context || context === last) return false
    last = context
    if (input.role === "user") {
      messages[messages.length - 1] = { role: "user", content: context + "\n\n" + input.content }
    } else {
      // Do not alter structured tool output or split a group of results.
      messages.push({ role: "user", content: context })
    }
    return true
  }
  for (const message of history) {
    if (message.role === "assistant" && message.provider_content?.kind === kind) {
      const context = message.provider_content.replay?.context
      if (typeof context === "string") observe(context)
    }
    messages.push(message)
  }
  const appended = observe(current) ? current : undefined
  return { messages, appended }
}
