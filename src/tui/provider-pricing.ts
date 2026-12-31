import { priceView, priceLabel, confirmedPrice, type PriceView } from "../runtime/pricing-view.js"
import { MODEL_PRICE_RANGE, validModelPrice, validModelId } from "../runtime/settings.js"
import type { Action } from "./actions.js"
import type { Fields } from "./backend.js"
import { type ProviderPage, type ProviderItem, visibleValue } from "./providers.js"

export type PriceChange = { item: ProviderItem } & (
  { kind: "price-list"; names: string[] } | { kind: "price-id" } | { kind: "price"; model: string; before: PriceView }
)
const priceOf = (item: ProviderItem, model: string) => priceView(item.rates, model, MODEL_PRICE_RANGE[1])

export function pricingAction(page: ProviderPage, item: ProviderItem): Action {
  const names = [
    ...new Set([
      page.master === item.config.id ? page.model : null,
      item.config.default_model,
      ...Object.keys(item.rates),
    ]),
  ]
    .filter((name): name is string => !!name && name !== "__proto__" && visibleValue(name))
    .slice(0, 200)
  if (!names.length) return { ...manualPrice(page, item), key: "p" }
  return {
    title: "Model pricing · " + item.config.id,
    key: "p",
    provider: { page, item, kind: "price-list", names },
    fields: [
      {
        name: "choice",
        label: "Model",
        initial: "0",
        options: [...names.map((_, i) => String(i)), "manual"],
        labels: [...names, "Other model ID"],
        hints: [
          ...names.map((n) => {
            const view = priceOf(item, n)!
            return view.present
              ? priceLabel(view) + " per million tokens. Enter to edit."
              : "No price set. Enter to add rates per million tokens."
          }),
          "Enter any exact model ID without contacting the server.",
        ],
      },
    ],
  }
}
function manualPrice(page: ProviderPage, item: ProviderItem): Action {
  return {
    title: "Model pricing · " + item.config.id,
    provider: { page, item, kind: "price-id" },
    fields: [
      {
        name: "model",
        label: "Model ID",
        help: "Enter the exact ID to inspect or change its price. This will not send a model request.",
      },
    ],
  }
}
export function editPrice(change: PriceChange & { page: ProviderPage }, values: Fields): Action {
  const { item, page } = change
  if (change.kind === "price-list" && values.choice === "manual") return manualPrice(page, item)
  const id = validModelId(change.kind === "price-list" ? change.names[Number(values.choice)] : values.model)
  const before = priceOf(item, id)
  if (id === "__proto__" || !before || !visibleValue(id)) throw new Error("Enter a visible model ID.")
  const help = "Rate per million tokens, in your budget currency. Enter 0 for a free side."
  return {
    title: "Price per million · " + id,
    command: "runtime_settings",
    provider: { page, item, kind: "price", model: id, before },
    fields: [
      {
        name: "input_per_mtok",
        label: "Input rate",
        numeric: MODEL_PRICE_RANGE,
        optional: before.present,
        initial: String(before.input_per_mtok ?? ""),
        help,
      },
      {
        name: "output_per_mtok",
        label: "Output rate",
        numeric: MODEL_PRICE_RANGE,
        optional: before.present,
        initial: String(before.output_per_mtok ?? ""),
        help,
      },
      ...(before.present
        ? [
            {
              name: "price_mode",
              label: "Change",
              initial: "set",
              options: ["set", "remove"],
              labels: ["Save rates", "Remove price"],
              help: "Remove leaves future cost unknown. Both rates are required to save.",
            },
          ]
        : []),
    ],
  }
}
export function reviewPrice(
  change: Extract<PriceChange, { kind: "price" }> & { page: ProviderPage },
  values: Fields,
  invalid: (name: string, message: string) => never,
) {
  const { page, item, model, before } = change
  const remove = values.price_mode === "remove"
  if (!remove) {
    for (const side of ["input_per_mtok", "output_per_mtok"]) {
      if (values[side] === undefined) invalid(side, "Both rates are required. Enter 0 for a free side.")
    }
    if (values.input_per_mtok === before.input_per_mtok && values.output_per_mtok === before.output_per_mtok)
      invalid("input_per_mtok", "No price changes to save.")
  }
  const patch = validModelPrice({
    provider: item.config.id,
    model,
    ...(remove ? { remove: true } : { input_per_mtok: values.input_per_mtok, output_per_mtok: values.output_per_mtok }),
  })
  const label = "remove" in patch ? "Remove price" : priceLabel({ present: true, ...patch })
  return {
    args: { model_pricing: patch, expected_revision: page.revision },
    word: remove ? "delete" : "save",
    review: [
      "Rates per million tokens · All projects",
      "Provider · " + item.config.id,
      "Model · " + model,
      "Current · " + priceLabel(before),
      "New · " + label,
      "",
      remove
        ? "Cost limits may block this model until both rates are set again."
        : "Check both rates in your budget currency. Zero means free.",
      "Past usage and other models remain unchanged.",
    ],
  }
}
export function savedPrice(
  change: Extract<PriceChange, { kind: "price" }> & { page: ProviderPage },
  after: ProviderPage,
  args: Fields,
) {
  const next = after.items.find((i) => i.config.id === change.item.config.id)
  const target = validModelPrice(args.model_pricing)
  if (
    !next ||
    target.model !== change.model ||
    target.provider !== next.config.id ||
    after.revision === change.page.revision ||
    after.master !== change.page.master ||
    after.model !== change.page.model ||
    after.context !== change.page.context ||
    JSON.stringify(change.item.config) !== JSON.stringify(next.config) ||
    !confirmedPrice(target, change.page.revision, after.revision, priceOf(next, change.model))
  )
    return null
  return {
    saved: true as const,
    id: next.config.id,
    revision: after.revision,
    message: "remove" in target ? "Price removed." : "Price saved.",
  }
}
