/**
 * Provider diagnostics without a runtime (OC21-A22-P).
 *
 * Asking whether a provider answers, or which models it lists, authorizes that check and nothing else. With no
 * runtime open, it must not open one: that would take the project's lease and start its agents, handing an unrelated
 * stored backlog to a model. So the check runs here, on the stored settings and the credential store alone: no lease,
 * no project state, no agent, no queue, no inference.
 *
 * It follows the same rules as the runtime's own path. The provider and its credential are read fresh for each call,
 * the credential value stays protected while the call can still produce output, the same adapter construction is used,
 * and nothing the provider said reaches the caller without known credential values projected out of it. If the settings
 * change while the provider is being asked, the answer is dropped, because it no longer describes the configured target.
 */
import type { CredentialStore } from "./credentials.js"
import { Redactor } from "./redaction.js"
import { OpenAICompatibleAdapter } from "./providers/openai-compatible.js"
import type { ModelInfo, ProviderAdapter, ProviderConfig } from "./providers/types.js"
import { readSettings } from "./settings.js"

export class ProviderCheckError extends Error {
  constructor(
    message: string,
    readonly code: "not_configured" | "conflict",
  ) {
    super(message)
    this.name = "ProviderCheckError"
  }
}

/** The adapter a provider's settings describe. The same construction the runtime uses. */
export async function buildAdapter(
  config: ProviderConfig,
  secret: string | null,
  inject?: (config: ProviderConfig, secret: string | null) => ProviderAdapter,
): Promise<ProviderAdapter> {
  if (inject) return inject(config, secret)
  const options = {
    base_url: config.base_url,
    api_key: secret,
    ...(config.headers ? { headers: config.headers } : {}),
    ...(config.timeout_ms ? { idle_timeout_ms: config.timeout_ms } : {}),
  }
  if (config.kind === "openai-compatible") return new OpenAICompatibleAdapter(options)
  const { AnthropicAdapter } = await import("./providers/anthropic.js").catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException)?.code === "ERR_MODULE_NOT_FOUND")
      throw new ProviderCheckError(
        "The optional Anthropic adapter is unavailable. Reinstall OpenComms with optional dependencies to use this provider.",
        "not_configured",
      )
    throw error
  })
  return new AnthropicAdapter(options)
}

/**
 * What a request to a provider would reach: kind, endpoint, credential reference and headers. A change to any of
 * them is a different target; a change to anything else about the provider (pricing, timeouts) is not.
 */
export function providerTarget(config: ProviderConfig | undefined): string {
  if (!config) return "none"
  const headers = Object.entries(config.headers ?? {}).sort(([a], [b]) => (a < b ? -1 : 1))
  return JSON.stringify([config.id, config.kind, config.base_url, config.credential, headers])
}

/** What a model listing may show: its identifiers, with known credential values projected out. */
function projectModels(models: ModelInfo[], redactor: Redactor): ModelInfo[] {
  return models.map((model) => ({
    id: redactor.text(String(model.id)),
    context_length: typeof model.context_length === "number" ? model.context_length : null,
    ...(typeof model.owned_by === "string" ? { owned_by: redactor.text(model.owned_by) } : {}),
  }))
}

export interface ColdCheckDeps {
  credentials: CredentialStore
  signal?: AbortSignal
  /** A settings screen may bind a request to the revision the operator reviewed. */
  expectedRevision?: string
  adapterFor?: (config: ProviderConfig, secret: string | null) => ProviderAdapter
  /** Where to read the settings from (tests). Defaults to the user's stored settings. */
  settingsFile?: string
}

/** List a provider's models, as it is configured now. Errors carry no protected value. */
export async function coldModels(providerId: string, deps: ColdCheckDeps): Promise<ModelInfo[]> {
  const redactor = new Redactor(() => deps.credentials.knownSecrets())
  const first = readSettings(deps.settingsFile)
  const stale = () =>
    new ProviderCheckError("The provider settings changed. Refresh settings and check the provider again.", "conflict")
  const reviewed = (revision: string) => deps.expectedRevision === undefined || deps.expectedRevision === revision
  if (!reviewed(first.revision)) throw stale()
  const config = first.settings.providers.find((p) => p.id === providerId)
  if (!config) throw new ProviderCheckError(`Provider ${providerId} is not configured.`, "not_configured")
  const secret = await deps.credentials.resolve(config.credential)
  if (config.credential.source !== "none" && !secret)
    throw new ProviderCheckError(`The credential for provider ${providerId} is not set.`, "not_configured")
  const release = deps.credentials.hold(secret)
  try {
    const adapter = await buildAdapter(config, secret, deps.adapterFor)
    const target = providerTarget(config)
    let superseded = false
    const guard = () => {
      if (deps.signal?.aborted) return "interrupted"
      if (!superseded) {
        try {
          const latest = readSettings(deps.settingsFile)
          superseded =
            !reviewed(latest.revision) ||
            providerTarget(latest.settings.providers.find((p) => p.id === providerId)) !== target
        } catch {
          superseded = true
        }
      }
      return superseded ? "superseded" : null
    }
    // The exact target as it is NOW, after the credential was resolved and the adapter built, and before anything is sent.
    if (guard()) throw stale()
    let models: ModelInfo[]
    try {
      models = await adapter.listModels(deps.signal, guard)
    } catch (error) {
      if (guard()) throw stale()
      // Whatever the provider said, a protected value in it is projected out before anyone sees it.
      throw new Error(redactor.text(error instanceof Error ? error.message : "The provider check failed."))
    }
    // Fresh authority at completion: if the target or the settings moved while the provider was asked, this answer
    // belongs to something that is no longer configured, and is not returned.
    if (guard()) throw stale()
    return projectModels(models, redactor)
  } finally {
    release()
  }
}

/** Check a provider: list its models and time the call. Never throws for the provider's own failure. */
export async function coldTest(
  providerId: string,
  deps: ColdCheckDeps,
  now: () => number = Date.now,
): Promise<{ ok: boolean; latency_ms: number; models: string[]; error: string | null }> {
  const started = now()
  const redactor = new Redactor(() => deps.credentials.knownSecrets())
  try {
    const models = await coldModels(providerId, deps)
    return { ok: true, latency_ms: now() - started, models: models.map((m) => m.id).slice(0, 200), error: null }
  } catch (error) {
    const message = error instanceof Error ? error.message : "The provider check failed."
    return { ok: false, latency_ms: now() - started, models: [], error: redactor.text(message) }
  }
}
