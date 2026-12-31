/** An operator explicitly checks a reviewed provider. A returned name is data.
 * Only an index can be chosen, and the editable draft requires a separate review. */
import type { Action } from "./actions.js"
import type { Call, Fields } from "./backend.js"
import { masterModel, type ProviderChange } from "./provider-actions.js"
import { visibleValue, type ProviderItem, type ProviderPage } from "./providers.js"

type Listed = { kind: "listed"; names: string[]; hidden: number; ms: number; limited: boolean }
type Result = Listed | { kind: "failed"; title: string; message: string } | { kind: "stale" }
const unknown: Result = {
  kind: "failed",
  title: "Check unconfirmed",
  message: "The reply could not be verified. Review the connection and test again if needed.",
}
export async function checkProvider(
  call: Call,
  change: Extract<ProviderChange, { kind: "test" }>,
  args: Fields,
): Promise<Result> {
  const id = change.item.config.id
  if (
    change.item.blocked ||
    args.provider_id !== id ||
    args.action !== "test" ||
    args.expected_revision !== change.page.revision
  )
    return { kind: "stale" }
  try {
    const reply = await call("runtime_provider", {
      provider_id: id,
      action: "test",
      expected_revision: change.page.revision,
    })
    const d = reply.data as Fields | undefined
    if (!reply.ok) {
      if (d?.settings_reason === "conflict") return { kind: "stale" }
      return unknown
    }
    if (d?.ok === false)
      return {
        kind: "failed",
        title: "Check failed",
        message:
          "Check the server is running, its API address includes the right prefix and the credential reference is available.",
      }
    if (
      d?.ok !== true ||
      d.error !== null ||
      typeof d.latency_ms !== "number" ||
      !Number.isFinite(d.latency_ms) ||
      d.latency_ms < 0 ||
      !Array.isArray(d.models) ||
      d.models.length > 200 ||
      !d.models.every((v) => typeof v === "string")
    )
      return unknown
    const names = [...new Set<string>(d.models)]
    const safe = names.filter((v) => v.length > 0 && v.length <= 200 && v === v.trim() && visibleValue(v))
    return {
      kind: "listed",
      names: safe,
      hidden: names.length - safe.length,
      ms: Math.round(d.latency_ms),
      limited: d.models.length === 200,
    }
  } catch {
    return unknown
  }
}

export function modelChoices(page: ProviderPage, item: ProviderItem, listing: Listed): Action {
  const { names, hidden, ms, limited } = listing
  const manual = "Enter a model ID manually"
  const summary = names.length + (names.length === 1 ? " model" : " models") + " · " + ms + " ms"
  return {
    title: summary + (hidden ? " · " + hidden + " hidden" : ""),
    provider: { kind: "models", page, item, names },
    fields: [
      {
        name: "choice",
        label: "Model",
        options: [...names.map((_, i) => String(i)), "manual"],
        labels: [...names, manual],
        initial: names.length ? "0" : "manual",
        help:
          "Server list · untrusted" +
          (limited ? " · first 200 only" : "") +
          ". Enter opens an editable master model draft. No changes yet.",
      },
    ],
  }
}

export function selectedModel(change: Extract<ProviderChange, { kind: "models" }>, value: unknown): Action {
  if (value === "manual") return masterModel(change.page, change.item, "")
  const model = typeof value === "string" && /^(0|[1-9]\d{0,2})$/.test(value) ? change.names[Number(value)] : undefined
  if (!model) throw new Error("Choose a listed model or enter an ID manually.")
  return masterModel(change.page, change.item, model)
}
