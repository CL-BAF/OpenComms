/** Observations come only from the current channel document. There are no
 * provider calls, timers, retries or writes on this path. */
import { MAX_PERSISTED_MESSAGES } from "./engine.js"
import type { MessageEnvelope, State } from "./types.js"

export function observedTime(value: unknown, until: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= until
}

export interface DeliveryObservation {
  attempts: number
  time_basis: "queued_at" | "attempt_started_at" | "delivery_recorded_at"
  delivery_method?: NonNullable<MessageEnvelope["delivery_method"]>
}

function measurements() {
  const values: number[] = []
  let truncated = false
  return {
    add(value: number) {
      if (values.length < MAX_PERSISTED_MESSAGES) values.push(value)
      else truncated = true
    },
    get truncated() {
      return truncated
    },
    summary() {
      values.sort((a, b) => a - b)
      const percentile = (p: number) => values[Math.ceil(values.length * p) - 1] ?? null
      return { samples: values.length, p50: percentile(0.5), p95: percentile(0.95) }
    },
  }
}

function transport(value: unknown): value is NonNullable<MessageEnvelope["delivery_method"]> {
  return value === "push" || value === "pull" || value === "spawn_push"
}

export function deliverySnapshot(
  messages: State["messages"] | undefined,
  available: boolean,
  now: number,
  record: (message: MessageEnvelope, at: number, details: DeliveryObservation, duration?: number) => void,
) {
  const queues = {
    available,
    retained: 0,
    pending: 0,
    in_flight: 0,
    delivered: 0,
    uncertain: 0,
    failed: 0,
    rejected: 0,
    stale: 0,
    attempted: 0,
    retried: 0,
    retry_pending: 0,
    oldest_pending_ms: null as number | null,
    oldest_in_flight_ms: null as number | null,
    oldest_uncertain_ms: null as number | null,
  }
  const wait = measurements()
  const handover = measurements()
  const delivery = measurements()
  let invalid_timestamps = 0
  let pendingTimes = 0,
    inFlightTimes = 0,
    uncertainTimes = 0
  // Retain bounded samples even for a legacy history over the current cap.
  // Count every validated envelope and visit the latest insertions first.
  for (const id of Object.keys(messages ?? {}).reverse()) {
    const m = messages![id]!
    const { delivery_status: status, attempts, timestamp: queued } = m
    queues.retained++
    queues[status]++
    if (attempts > 0) queues.attempted++
    if (attempts > 1) queues.retried++
    if (status === "pending" && attempts > 0) queues.retry_pending++

    const started = m.delivery_started_at
    const delivered = status === "delivered" ? (m.delivered_at ?? undefined) : undefined
    if (
      !observedTime(queued, now) ||
      (started !== undefined && (!observedTime(started, now) || started < queued)) ||
      (delivered !== undefined && (!observedTime(delivered, now) || delivered < (started ?? queued)))
    ) {
      invalid_timestamps++
      continue
    }
    if (status === "pending") {
      pendingTimes++
      queues.oldest_pending_ms = Math.max(queues.oldest_pending_ms ?? 0, now - queued)
    }
    const attemptStart = attempts > 0 && status !== "pending" ? started : undefined
    if (attemptStart !== undefined) {
      // Only the latest attempt survives. A retry cannot establish the first wait.
      if (attempts === 1) wait.add(attemptStart - queued)
      const age = now - attemptStart
      if (status === "in_flight") {
        inFlightTimes++
        queues.oldest_in_flight_ms = Math.max(queues.oldest_in_flight_ms ?? 0, age)
      }
      if (status === "uncertain") {
        uncertainTimes++
        queues.oldest_uncertain_ms = Math.max(queues.oldest_uncertain_ms ?? 0, age)
      }
    }
    const details: DeliveryObservation = {
      attempts,
      time_basis:
        delivered !== undefined
          ? "delivery_recorded_at"
          : attemptStart !== undefined
            ? "attempt_started_at"
            : "queued_at",
    }
    let duration: number | undefined
    // An operator may confirm a previously uncertain delivery much later.
    // The resolution time is never evidence of a transport interval.
    if (attempts > 0 && delivered !== undefined && transport(m.delivery_method)) {
      details.delivery_method = m.delivery_method
      delivery.add(delivered - queued)
      if (attemptStart !== undefined) {
        duration = delivered - attemptStart
        handover.add(duration)
      }
    }
    record(m, delivered ?? attemptStart ?? queued, details, duration)
  }
  // A missing start may belong to the oldest item in a group.
  if (pendingTimes !== queues.pending) queues.oldest_pending_ms = null
  if (inFlightTimes !== queues.in_flight) queues.oldest_in_flight_ms = null
  if (uncertainTimes !== queues.uncertain) queues.oldest_uncertain_ms = null
  return {
    queues,
    handover_ms: handover.summary(),
    delivery_ms: delivery.summary(),
    queue_wait_ms: wait.summary(),
    invalid_timestamps,
    timing_samples_truncated: wait.truncated || handover.truncated || delivery.truncated,
  }
}
