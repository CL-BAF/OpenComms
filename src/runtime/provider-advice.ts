/**
 * What an operator can check when a provider check points to a likely setup mistake. Text only: nothing is changed, refused or
 * tried on the operator's behalf. Null whenever the reason is not clear enough to name.
 */
import type { ProviderConfig } from "./providers/types.js"
import type { RuntimeSettings } from "./settings.js"

/** A check reports at most this many models, so a longer list cannot show that a name is missing. */
const MAX_LISTED = 200

/**
 * For a check answered with HTTP 404: the address that was probably meant. Only an address without a path, or one that already
 * names an endpoint, is clear. Hosted services can use other paths, so those are left alone.
 */
export function addressAdvice(provider: ProviderConfig | undefined): string | null {
  if (provider?.kind !== "openai-compatible") return null
  if (!URL.canParse(provider.base_url)) return null
  const url = new URL(provider.base_url)
  // Suggestions must never copy credentials, signed queries or fragments into a diagnostic.
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null
  const given = url.pathname.replace(/\/+$/, "")
  const base = given.replace(/\/(?:chat\/completions|completions|models)$/, "") || "/v1"
  if (base === given) return null
  url.pathname = base
  return `The address may be wrong. Try ${url} instead.`
}

/** For a check that passed: a configured model the server does not list. Some servers accept any name, so this is never a refusal. */
export function modelAdvice(settings: RuntimeSettings, providerId: string, listed: string[]): string | null {
  const provider = settings.providers.find((p) => p.id === providerId)
  if (provider?.kind !== "openai-compatible" || listed.length >= MAX_LISTED) return null
  const configured = [provider.default_model, settings.master.provider === providerId ? settings.master.model : null]
  // Ollama lists "name:latest" and accepts "name".
  const known = new Set(listed.flatMap((name) => [name, name.replace(/:latest$/, "")]))
  const missing = [...new Set(configured)].filter((name) => name && !known.has(name.replace(/:latest$/, "")))
  if (!missing.length) return null
  return `The server does not list the configured model ${missing.join(" or ")}. Some servers accept other names. If a chat fails, use a listed one.`
}
