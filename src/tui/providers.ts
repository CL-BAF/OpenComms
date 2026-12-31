/** A narrow view of the operator settings API. Never retain credentials, prompt
 * text, header names or values, tasks, or transcripts in the provider screen. */
import { showFormatting } from "../core/display.js"
import { containsRedaction } from "../runtime/redaction.js"
import { priceView } from "../runtime/pricing-view.js"
import { MODEL_PRICE_RANGE, SETTING_RANGES, validProvider } from "../runtime/settings.js"
import { providerAddress } from "../runtime/providers/http.js"
import type { ProviderConfig, PricingEntry } from "../runtime/providers/types.js"
import type { Call } from "./backend.js"
import type { Row } from "./rows.js"
import { clean } from "./text.js"

export type ProviderItem = {
  config: ProviderConfig
  headers: boolean
  pricing: boolean
  rates: Record<string, PricingEntry>
  blocked?: string
}
export type ProviderPage = {
  revision: string
  items: ProviderItem[]
  master: string | null
  model: string | null
  context: number
  active: boolean
}

export const providerFailure = "Cannot verify settings. Check the user settings file and press R to retry."
export const providerHelp = [
  "Providers · user settings shared across projects",
  "N   Add a provider · choose a server with the arrow keys",
  "E   Edit the selected connection    X   Remove it",
  "T   Test a connection and choose a model · only after reviewing the destination",
  "P   Review the selected provider’s model prices    Enter   Edit rates",
  "M   Use the selected provider for the master    C   Fallback context size",
  "Changing the URL or API clears the credential choice. Enter a reference again only after checking the new address.",
  "Tab   Next field    Ctrl+U   Clear    Ctrl+S   Review",
  "Enter   Read next page    Ctrl+E   Edit again    Esc   Cancel",
  "↑ ↓   Select a connection    Enter   Details",
  "A   Actions    R   Refresh saved settings",
  "Esc   Back    Ctrl+N   Network    Q   Quit",
  "",
  "Reading the list never sends a model request.",
  "Use a saved credential name or an environment variable. Never paste a key into a form.",
  "A provider is optional for messaging, the API and MCP.",
]
export const providerKey = (id: string) => "provider:" + id
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value)
export const visibleValue = (v: string) => clean(v) === v && showFormatting(v) === v && !containsRedaction(v)
function optionalName(value: unknown) {
  if (value === null) return null
  if (typeof value !== "string" || !value || !visibleValue(value)) throw new Error(providerFailure)
  return value
}
const hasEntries = (value: unknown) => {
  if (value === undefined) return false
  if (!record(value)) throw new Error(providerFailure)
  return Object.keys(value).length > 0
}

export function providerItem(value: unknown): ProviderItem {
  if (!record(value) || typeof value.base_url !== "string" || !record(value.credential))
    throw new Error(providerFailure)
  const { id, kind, base_url, default_model, credential, timeout_ms, max_retries } = value
  const hidden = typeof providerAddress(base_url) === "string" || !visibleValue(base_url)
  // Legacy settings may carry a withheld address. Permit replacing that address
  // while preventing an edit, test or clipboard action from using it as a URL.
  const config = validProvider({
    id,
    kind,
    base_url: hidden ? "https://redacted.invalid" : base_url,
    credential,
    default_model,
    timeout_ms,
    max_retries,
  })
  if (hidden) config.base_url = ""
  if (
    !visibleValue(config.id) ||
    (config.default_model && !visibleValue(config.default_model)) ||
    (config.credential.source !== "none" && !visibleValue(config.credential.name))
  )
    throw new Error(providerFailure)
  const rates: Record<string, PricingEntry> = Object.create(null)
  if (record(value.pricing))
    for (const name of Object.keys(value.pricing)) {
      if (name === "__proto__" || name.length > 200 || !name || name.trim() !== name || !visibleValue(name)) continue
      const view = priceView(value.pricing, name, MODEL_PRICE_RANGE[1])
      if (!view) throw new Error(providerFailure)
      rates[name] = {
        ...(view.input_per_mtok !== null ? { input_per_mtok: view.input_per_mtok } : {}),
        ...(view.output_per_mtok !== null ? { output_per_mtok: view.output_per_mtok } : {}),
      }
    }
  const issue = hidden
    ? "Address hidden. Enter a complete safe URL before testing."
    : providerAddress(base_url, config.credential.source !== "none")
  return {
    config,
    headers: hasEntries(value.headers),
    pricing: hasEntries(value.pricing),
    rates,
    ...(typeof issue === "string" ? { blocked: issue } : {}),
  }
}

export function providerPage(value: unknown): ProviderPage {
  if (
    !record(value) ||
    value.withheld !== undefined ||
    value.settings_unavailable !== undefined ||
    typeof value.settings_revision !== "string" ||
    !/^(absent|sr1_[0-9a-f]{64})$/.test(value.settings_revision) ||
    !record(value.settings)
  )
    throw new Error(providerFailure)
  const { providers, master, defaults, schema_version } = value.settings
  if (
    schema_version !== 1 ||
    !Array.isArray(providers) ||
    !record(master) ||
    !record(defaults) ||
    typeof defaults.context_window !== "number" ||
    !Number.isSafeInteger(defaults.context_window) ||
    defaults.context_window < SETTING_RANGES.context_window[0] ||
    defaults.context_window > SETTING_RANGES.context_window[1]
  )
    throw new Error(providerFailure)
  const items = providers.map(providerItem)
  if (new Set(items.map((p) => p.config.id)).size !== items.length) throw new Error(providerFailure)
  return {
    revision: value.settings_revision,
    items,
    master: optionalName(master.provider),
    model: optionalName(master.model),
    context: defaults.context_window,
    active: value.active === true,
  }
}

export async function readProviders(call: Call): Promise<ProviderPage> {
  const result = await call("runtime_state")
  if (!result.ok) throw new Error(providerFailure)
  return providerPage(result.data)
}

export function providerRows(page?: ProviderPage): Row[] {
  if (!page)
    return [
      {
        id: "settings-error",
        title: "Settings unavailable",
        subtitle: "R retries without saving",
        badge: "Check file",
        value: {},
        details: () => [providerFailure, "No provider changes are available until the settings can be read."],
      },
    ]
  if (!page.items.length)
    return [
      {
        id: "no-providers",
        title: "No providers yet",
        subtitle: "Local servers and hosted APIs",
        badge: "Setup",
        value: {},
        details: () => [
          "A provider connects the optional built-in runtime to a model.",
          "Network messaging, the SDK and MCP work without a model.",
          "No project or active model is needed to configure a connection.",
        ],
      },
    ]
  return page.items.map(({ config: p, blocked, headers, pricing }) => {
    const selected = page.master === p.id
    return {
      id: providerKey(p.id),
      title: p.id,
      subtitle: p.base_url || "Address hidden",
      badge: blocked ? "Check URL" : selected ? "Master" : p.kind === "anthropic" ? "Anthropic" : "Compatible",
      value: { provider: p.id },
      details: () => [
        p.id + " · " + p.kind,
        ...(blocked ? [blocked] : []),
        ...(p.base_url ? [p.base_url] : []),
        "Default model · " + (p.default_model ?? "not selected"),
        ...(!blocked ? ["T   Test connection and list models    M   Set master model"] : []),
        "Credential · " + (p.credential.source === "none" ? "none" : p.credential.source + " · " + p.credential.name),
        ...(selected
          ? [
              "Master model · " + (page.model ?? p.default_model ?? "not selected"),
              "Choose another master provider before removing this one.",
            ]
          : []),
        "Fallback context window · " + page.context + " tokens",
        ...(headers ? ["Custom headers · set"] : []),
        ...(pricing ? ["P   Review or change model prices"] : ["P   Add a model price"]),
        ...(p.timeout_ms !== undefined ? ["Timeout · " + p.timeout_ms + " ms"] : []),
        ...(p.max_retries !== undefined ? ["Retries · " + p.max_retries] : []),
        "",
        "User settings apply across projects. This screen never starts a runtime.",
      ],
    }
  })
}
