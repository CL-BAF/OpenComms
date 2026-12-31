/** Pure functions shared with the offline console. Never coerce an unknown price
 * into zero and never use an inherited property as a stored model. */
import type { ModelPricingChange } from "./settings.js"

export interface PriceView {
  present: boolean
  input_per_mtok: number | null
  output_per_mtok: number | null
}

/** A null view means the data is malformed. A missing model has present=false.
 * A stored legacy entry may still have either or both sides unknown. */
export function priceView(pricing: unknown, model: string, maximum: number): PriceView | null {
  const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)
  if (pricing !== undefined && !record(pricing)) return null
  if (!pricing || !Object.hasOwn(pricing, model)) return { present: false, input_per_mtok: null, output_per_mtok: null }
  const entry = pricing[model]
  if (!record(entry)) return null
  const side = (key: string) => {
    if (!Object.hasOwn(entry, key)) return null
    const n = entry[key]
    return typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= maximum ? n : undefined
  }
  const input_per_mtok = side("input_per_mtok"),
    output_per_mtok = side("output_per_mtok")
  return input_per_mtok === undefined || output_per_mtok === undefined
    ? null
    : { present: true, input_per_mtok, output_per_mtok }
}

export function priceLabel(price: PriceView): string {
  if (!price.present) return "No price set"
  const { input_per_mtok: i, output_per_mtok: o } = price
  return (
    "Input " +
    (i ?? "unknown") +
    " · Output " +
    (o ?? "unknown") +
    (i === 0 && o === 0 ? " · Free" : i === null || o === null ? " · Incomplete" : "")
  )
}

/** Preserve decimal fractions and scientific notation. Reject accidental zero
 * from an empty field, a non-decimal spelling or floating point underflow. */
export function priceInput(raw: string, maximum: number): number | null {
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(raw)) return null
  const n = Number(raw)
  if (!Number.isFinite(n) || n > maximum || (n === 0 && /[1-9]/.test(raw.split(/[eE]/, 1)[0]!))) return null
  return n
}

export function confirmedPrice(
  change: ModelPricingChange,
  prior: string,
  revision: unknown,
  price: PriceView | null,
): boolean {
  if (!price || typeof revision !== "string" || !/^sr1_[0-9a-f]{64}$/.test(revision)) return false
  return "remove" in change
    ? !price.present && revision !== prior
    : price.present &&
        price.input_per_mtok === change.input_per_mtok &&
        price.output_per_mtok === change.output_per_mtok
}
