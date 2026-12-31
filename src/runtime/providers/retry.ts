/** Bounded retries for provider calls. A stream is retried only before its
 * first event: once output has reached the caller, a retry could duplicate it. */
import { ProviderError, type InferenceRequest, type ProviderAdapter, type StreamEvent } from "./types.js"

export interface RetryPolicy {
  max_retries: number
  base_delay_ms: number
  max_delay_ms: number
}

export const DEFAULT_RETRY: RetryPolicy = { max_retries: 2, base_delay_ms: 1000, max_delay_ms: 30_000 }

export function retryDelay(policy: RetryPolicy, attempt: number, error: ProviderError, random = Math.random): number {
  if (error.retry_after_ms !== undefined) return Math.min(error.retry_after_ms, policy.max_delay_ms)
  const exponential = policy.base_delay_ms * 2 ** attempt
  return Math.min(policy.max_delay_ms, Math.round(exponential / 2 + random() * (exponential / 2)))
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new ProviderError("cancelled", "The request was cancelled."))
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new ProviderError("cancelled", "The request was cancelled."))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

export interface RetryObserver {
  onRetry?(attempt: number, delay_ms: number, error: ProviderError): void
}

export async function* streamWithRetry(
  adapter: ProviderAdapter,
  request: InferenceRequest,
  policy: RetryPolicy = DEFAULT_RETRY,
  observer: RetryObserver = {},
  sleep: (ms: number, signal?: AbortSignal) => Promise<void> = wait,
): AsyncGenerator<StreamEvent> {
  for (let attempt = 0; ; attempt++) {
    let delivered = false
    try {
      for await (const event of adapter.stream(request)) {
        delivered = true
        yield event
      }
      return
    } catch (error) {
      if (!(error instanceof ProviderError) || !error.retryable || delivered || attempt >= policy.max_retries)
        throw error
      const delay = retryDelay(policy, attempt, error)
      observer.onRetry?.(attempt + 1, delay, error)
      await sleep(delay, request.signal)
    }
  }
}
