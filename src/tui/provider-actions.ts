/** Reviewed changes to user settings. No provider traffic while choosing or saving a connection. */
import { PROVIDER_PRESETS, providerPreset } from "../runtime/provider-presets.js"
import { SETTING_RANGES, validProvider, providerReplacementNote, sameProviderIdentity } from "../runtime/settings.js"
import { providerAddress } from "../runtime/providers/http.js"
import type { ProviderConfig } from "../runtime/providers/types.js"
import type { Action, Field } from "./actions.js"
import type { Call, Fields } from "./backend.js"
import { providerPage, visibleValue, type ProviderPage, type ProviderItem } from "./providers.js"

import { pricingAction, reviewPrice, savedPrice, type PriceChange } from "./provider-pricing.js"
export type ProviderChange = { page: ProviderPage } & (
  | PriceChange
  | { kind: "preset" | "add" }
  | { kind: "edit" | "remove"; item: ProviderItem }
  | { kind: "master"; item: ProviderItem }
  | { kind: "test"; item: ProviderItem }
  | { kind: "models"; item: ProviderItem; names: string[] }
  | { kind: "context"; selected?: string }
)
export function providerActions(page?: ProviderPage, selected?: unknown): Action[] {
  if (!page) return []
  const options: Action[] = [
    {
      title: "Add provider",
      key: "n",
      provider: { page, kind: "preset" },
      fields: [
        {
          name: "preset",
          label: "Server",
          options: [...PROVIDER_PRESETS.map((p) => p.id), "manual", "anthropic"],
          labels: [...PROVIDER_PRESETS.map((p) => p.label), "OpenAI-compatible", "Anthropic"],
          hints: [
            ...PROVIDER_PRESETS.map((p) => p.values.base_url + " · " + p.advice[0]),
            "Enter the base URL supplied by your server, including its API prefix.",
            "Enter the Anthropic API base URL. Use a credential reference, never a raw key.",
          ],
          initial: PROVIDER_PRESETS[0]!.id,
        },
      ],
    },
  ]
  const item = page.items.find((p) => p.config.id === selected)
  if (item) {
    options.push({
      title: "Edit " + item.config.id,
      key: "e",
      command: "runtime_settings",
      provider: { page, kind: "edit", item },
      fields: connectionFields(item.config),
    })
    if (!item.blocked)
      options.push(
        {
          title: "Test " + item.config.id,
          key: "t",
          command: "runtime_provider",
          provider: { page, kind: "test", item },
        },
        masterModel(page, item),
      )
    options.push(pricingAction(page, item))
    if (page.master !== selected)
      options.push({
        title: "Remove provider",
        key: "x",
        command: "runtime_settings",
        provider: { page, kind: "remove", item },
      })
  }
  options.push(contextSize(page, item?.config.id))
  return options
}

export function masterModel(page: ProviderPage, item: ProviderItem, model?: string): Action {
  const p = item.config
  return {
    title: "Master model · " + p.id,
    key: "m",
    command: "runtime_settings",
    provider: { page, kind: "master", item },
    fields: [
      {
        name: "model",
        label: "Model ID",
        initial: model ?? (page.master === p.id ? page.model : null) ?? p.default_model ?? "",
        help: "Use the exact model ID for this connection. This setting applies to all projects.",
      },
    ],
  }
}

function contextSize(page: ProviderPage, selected?: string, value?: string): Action {
  return {
    title: "Fallback context size",
    key: "c",
    command: "runtime_settings",
    provider: { page, kind: "context", selected },
    fields: [
      {
        name: "context_window",
        label: "Tokens",
        initial: value ?? String(page.context),
        numeric: SETTING_RANGES.context_window,
        help: "Used when a model does not report its context window. Applies to all projects.",
      },
    ],
  }
}

/** Only a definitive revision conflict may offer the draft again. Never move a
 * proposed model to a new endpoint, another credential or hidden headers. */
export function providerDraft(
  change: ProviderChange,
  page: ProviderPage | undefined,
  values: string[],
): Action | undefined {
  if (!page || page.revision === change.page.revision || values.length !== 1 || !values[0] || !visibleValue(values[0]))
    return
  if (change.kind === "context") return contextSize(page, change.selected, values[0])
  if (change.kind !== "master") return
  const item = page.items.find((i) => i.config.id === change.item.config.id)
  if (
    item &&
    !item.blocked &&
    !item.headers &&
    !change.item.headers &&
    sameProviderIdentity(change.item.config, item.config)
  )
    return masterModel(page, item, values[0])
}

export function newProvider(page: ProviderPage, preset: unknown): Action {
  const choice = typeof preset === "string" ? providerPreset(preset) : undefined
  if (!choice && preset !== "manual" && preset !== "anthropic") throw new Error("Select a supported server.")
  const p = choice?.values
  const kind = p?.kind ?? (preset === "anthropic" ? "anthropic" : "openai-compatible")
  return {
    title: "Add " + (choice?.label ?? "provider"),
    command: "runtime_settings",
    provider: { page, kind: "add" },
    fields: [
      {
        name: "id",
        label: "Provider ID",
        initial: p?.id ?? "",
        help: "A new lowercase name, up to 48 characters. Use letters, digits, - or _.",
      },
      ...connectionFields({ kind, base_url: p?.base_url ?? "" }, choice?.advice[0]),
    ],
  }
}
function connectionFields(
  p: Pick<ProviderConfig, "base_url" | "kind"> & Partial<Pick<ProviderConfig, "default_model" | "credential">>,
  advice?: string,
): Field[] {
  const credential = p.base_url ? p.credential : undefined
  return [
    {
      name: "kind",
      label: "API",
      options: ["openai-compatible", "anthropic"],
      labels: ["OpenAI-compatible", "Anthropic"],
      initial: p.kind,
      help: "Choose the API exposed by your model server.",
    },
    {
      name: "base_url",
      label: "Base URL",
      initial: p.base_url,
      help: advice ?? "Enter an absolute URL. For a remote server with a credential, use HTTPS.",
    },
    {
      name: "default_model",
      label: "Default model",
      initial: p.default_model,
      optional: true,
      help: "Leave blank if you want to check the server's models after saving.",
    },
    {
      name: "source",
      label: "Credential",
      options: ["none", "env", "store"],
      labels: ["None", "Environment", "Stored name"],
      initial: credential?.source ?? "none",
      help: "Use a saved name or environment variable. Never enter the key itself.",
    },
    {
      name: "reference",
      label: "Reference name",
      initial: credential && credential.source !== "none" ? credential.name : "",
      optional: true,
      help: "Name only. Leave blank with None. Never enter a key or password.",
    },
  ]
}

/** Never silently carry a prefilled reference to a different kind of API,
 * address or source, even if the operator subsequently undoes the edit. */
export function unbindReference(fields: Field[], values: string[], changed: string) {
  if (!["kind", "base_url", "source"].includes(changed)) return false
  const source = fields.findIndex((f) => f.name === "source")
  const name = fields.findIndex((f) => f.name === "reference")
  if (source < 0 || name < 0) return false
  const reset = !!values[name] || (changed !== "source" && values[source] !== "none")
  if (changed !== "source") values[source] = "none"
  values[name] = ""
  return reset
}

export function providerReview(change: ProviderChange, v: Fields, invalid: (name: string, message: string) => never) {
  const { page } = change
  if (change.kind === "price") return reviewPrice(change, v, invalid)
  if (change.kind === "test") {
    const { item } = change
    const p = item.config
    if (item.blocked || !page.items.includes(item)) invalid("id", "Check the connection before contacting it.")
    return {
      args: { action: "test", provider_id: p.id, expected_revision: page.revision },
      review: [
        "Test connection · " + p.id,
        ...connectionSummary(p),
        ...(item.headers ? ["This request includes the saved custom headers."] : []),
        "",
        "Ask this server for its model list using the configured credential, if any.",
        "This check sends no chat or project files. It cannot change the master or start a runtime.",
        "The returned names are untrusted. Review a model ID before saving it.",
      ],
      word: "test",
    }
  }
  if (change.kind === "master") {
    const item = change.item,
      p = item.config
    if (item.blocked || !page.items.includes(item)) invalid("model", "Check the selected connection before using it.")
    const model = v.model
    if (typeof model !== "string" || !model || model !== model.trim() || model.length > 200 || !visibleValue(model))
      invalid("model", "Use an exact model ID of 1–200 visible characters.")
    if (page.master === p.id && page.model === model) invalid("model", "This is already the master model.")
    return {
      args: { master: { provider: p.id, model }, expected_revision: page.revision },
      word: "save",
      review: [
        "Master model · All projects",
        "Current provider · " + (page.master ?? "none"),
        "Current model · " + (page.model ?? "provider default"),
        "",
        "New provider · " + p.id,
        ...connectionSummary(p),
        ...(item.headers ? ["Custom headers will be sent. Check the server address."] : []),
        "New master model · " + model,
        "",
        "Future master requests can send project content to this server. Check the destination before saving.",
        "This leaves the provider default and master permissions unchanged.",
        "Changing the destination can cancel pending approvals and require a review of existing context.",
      ],
    }
  }
  if (change.kind === "context") {
    const count = v.context_window
    if (count === page.context) invalid("context_window", "This is already the fallback context size.")
    return {
      args: { defaults: { context_window: count }, expected_revision: page.revision },
      word: "save",
      review: [
        "Fallback context · All projects",
        "Current · " + page.context + " tokens",
        "New · " + String(count) + " tokens",
        "",
        "A context size reported by a model takes precedence. Set this to a size the server supports.",
        "Changing the fallback can affect which messages fit into a request.",
      ],
    }
  }
  if (change.kind === "remove") {
    const p = change.item.config
    if (page.master === p.id) invalid("id", "Choose another master provider before removing this one.")
    return {
      args: { remove_provider: p.id, expected_revision: page.revision },
      word: "delete",
      review: [
        "Remove connection · " + p.id,
        ...connectionSummary(p),
        "",
        "Remove this provider from user settings for all projects. Agents and templates that use it may stop working.",
        "This leaves the stored credential and the model server unchanged.",
      ],
    }
  }
  const old = change.kind === "edit" ? change.item : undefined
  const id = old?.config.id ?? v.id
  const { kind, base_url, source, reference, default_model } = v
  for (const [name, value] of Object.entries(v))
    if (typeof value === "string" && !visibleValue(value)) invalid(name, "Remove hidden text before continuing.")
  if (typeof id !== "string" || !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(id))
    invalid("id", "Use 1–48 lowercase letters, digits, - or _. Start with a letter or digit.")
  if (!old && page.items.some((item) => item.config.id === id)) invalid("id", "ID in use. Enter a different ID.")
  if (source === "none" && reference) invalid("reference", "Clear the name or choose its source.")
  if (source !== "none" && (typeof reference !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(reference)))
    invalid("reference", "Enter a reference name, never the key.")
  const error = providerAddress(String(base_url), source !== "none")
  if (typeof error === "string") invalid("base_url", error)
  if (typeof default_model === "string" && default_model.length > 200)
    invalid("default_model", "Model name is too long.")
  const provider = validProvider({
    id,
    kind,
    base_url,
    default_model,
    credential: source === "none" ? { source } : { source, name: reference },
  })
  if (old) {
    const same = sameProviderIdentity(old.config, provider)
    if (same && old.config.default_model === provider.default_model)
      invalid("default_model", "No provider changes to save.")
    const note = providerReplacementNote({ ...old.config, headers: old.headers, pricing: old.pricing }, provider, true)
    const replacement = !same
    return {
      args: {
        provider: { ...provider, default_model: provider.default_model ?? null },
        expected_revision: page.revision,
      },
      word: replacement ? "replace" : "save",
      review: [
        "User settings · All projects",
        "Current connection · " + provider.id,
        ...connectionSummary(old.config),
        "",
        "Proposed connection · " + provider.id,
        ...connectionSummary(provider),
        "",
        ...(note ? [note] : []),
        ...(page.master === id
          ? ["The master uses this provider. Existing projects may use this connection for future requests."]
          : []),
        replacement
          ? "Check the new API, address and credential reference independently before replacing the saved connection."
          : "The connection remains the same. Custom headers, pricing, timeout and retries are preserved.",
      ],
    }
  }
  const review = [
    "User settings · All projects",
    "New connection · " + provider.id,
    ...connectionSummary(provider),
    "",
    "Saving does not contact the provider, change the master or start a runtime.",
  ]
  return { args: { provider, expected_revision: page.revision }, review, word: "save" }
}

function connectionSummary(p: ProviderConfig) {
  return [
    "API · " + p.kind,
    "Base URL",
    p.base_url || "Address hidden",
    "Default model · " + (p.default_model ?? "none"),
    "Credential · " + (p.credential.source === "none" ? "none" : p.credential.source + " · " + p.credential.name),
  ]
}

export type ProviderResult =
  | { saved: true; id: string; revision: string; message: string }
  | { saved: false; title: string; message: string; conflict?: true }
export async function saveProvider(call: Call, change: ProviderChange, args: Fields): Promise<ProviderResult> {
  const unclear: ProviderResult = {
    saved: false,
    title: "Save unconfirmed",
    message: "Check the saved settings before trying again. No request was repeated.",
  }
  try {
    if (
      change.kind === "preset" ||
      change.kind === "test" ||
      change.kind === "price-id" ||
      change.kind === "price-list" ||
      change.kind === "models" ||
      args.expected_revision !== change.page.revision
    )
      return { saved: false, title: "Review required", message: "Refresh settings and review the change again." }
    const target =
      change.kind === "remove"
        ? change.item.config
        : change.kind === "context" || change.kind === "master" || change.kind === "price"
          ? null
          : validProvider(args.provider)
    const reply = await call("runtime_settings", args)
    if (!reply.ok) {
      const data = reply.data as Fields | undefined
      if (reply.code === "execution_failed" && data?.settings_reason === "conflict")
        return {
          saved: false,
          title: "Settings changed",
          conflict: true,
          message:
            "Another client saved settings. Nothing was overwritten. Check the latest values before trying again.",
        }
      return unclear
    }
    const after = providerPage(reply.data)
    if (change.kind === "price") return savedPrice(change, after, args) ?? unclear
    const page = change.page
    if (change.kind === "master" || change.kind === "context") {
      const master = change.kind === "master"
      if (
        after.revision === page.revision ||
        JSON.stringify(after.items) !== JSON.stringify(page.items) ||
        after.context !== (master ? page.context : (args.defaults as Fields).context_window) ||
        after.master !== (master ? change.item.config.id : page.master) ||
        after.model !== (master ? (args.master as Fields).model : page.model)
      )
        return unclear
      return {
        saved: true,
        revision: after.revision,
        id: master ? change.item.config.id : (change.selected ?? page.master ?? page.items[0]?.config.id ?? ""),
        message: master ? "Master saved." : "Context saved.",
      }
    }
    if (!target) return unclear
    const found = after.items.find((item) => item.config.id === target.id)
    if (
      after.revision === change.page.revision ||
      after.master !== change.page.master ||
      after.model !== change.page.model
    )
      return unclear
    if (change.kind === "remove")
      return found ? unclear : { saved: true, id: target.id, revision: after.revision, message: "Provider removed." }
    const kept = change.kind === "edit" && sameProviderIdentity(change.item.config, target) ? change.item : undefined
    if (kept?.config.timeout_ms !== undefined) target.timeout_ms = kept.config.timeout_ms
    if (kept?.config.max_retries !== undefined) target.max_retries = kept.config.max_retries
    if (
      !found ||
      found.blocked ||
      found.headers !== !!kept?.headers ||
      found.pricing !== !!kept?.pricing ||
      JSON.stringify(found.config) !== JSON.stringify(target)
    )
      return unclear
    return { saved: true, id: target.id, revision: after.revision, message: "Provider saved. Enter for details." }
  } catch {
    return unclear
  }
}
