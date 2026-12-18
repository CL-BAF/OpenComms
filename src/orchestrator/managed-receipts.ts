/** Record the result of a managed handover without retaining prompts or
 * calling a host twice. A failed disk write is not evidence of a failed send. */
import { deliveryLease, ownsAttempt, type DeliveryLease } from "../core/delivery-lease.js"
import { commitDelivery, handoverRecipient, markDeliveryUncertain, requeueFailedDelivery } from "../core/engine.js"
import { logDiagnostic } from "../core/diagnostics.js"
import type { MessageEnvelope, State } from "../core/types.js"
import type { StateStore } from "../core/store.js"

type Outcome = "delivered" | "failed" | "uncertain"
interface Receipt {
  agentId: string
  endpoint: string
  leases: DeliveryLease[]
  outcome: Outcome
  observedAt: number
  attempted: boolean
  failures: number
  retryAt: number
}

/** Do not requeue to a different join, even with an identical member ID. */
function previousDestination(state: State, lease: DeliveryLease) {
  const route = Object.values(state.channels).find((c) => c.id === lease.channel_id)
  const target = route?.members.find((m) => m.session_id === lease.recipient_session_id)
  return (
    !!target &&
    !!lease.delivery_recipient &&
    state.messages[lease.message_id]?.delivery_recipient === lease.delivery_recipient &&
    handoverRecipient(target) === lease.delivery_recipient
  )
}

function persist(store: StateStore, receipt: Receipt, now: () => number) {
  return store.withLock(() => {
    const state = store.load()
    if (state.recovery_required) throw new Error("Project recovery is required before recording delivery.")
    const { leases, outcome, endpoint, agentId } = receipt
    const owned = leases.filter((lease) => ownsAttempt(state.messages[lease.message_id], lease))
    if (!owned.length) return false // Already committed, removed, or superseded by a newer attempt.
    const ids = owned.map((lease) => lease.message_id)
    if (outcome === "delivered") commitDelivery(state, endpoint, ids, "push", receipt.observedAt)
    else if (outcome === "failed") {
      for (const lease of owned) {
        if (previousDestination(state, lease)) continue
        const msg = state.messages[lease.message_id]!
        msg.delivery_status = "rejected"
        msg.delivery_error = "Original managed membership changed. Check the roster before sending again."
        delete msg.delivery_owner_pid
        delete msg.delivery_started_at
      }
      requeueFailedDelivery(
        state,
        endpoint,
        ids,
        receipt.attempted ? { at: receipt.observedAt, retryBaseMs: 1000 } : undefined,
      )
    } else {
      const reason = "Managed prompt outcome uncertain. Inspect host messages before replay."
      markDeliveryUncertain(state, endpoint, ids, reason)
      state.errors.push({
        at: now(),
        message: (reason + " Managed agent " + agentId + ", messages " + ids.join(", ")).slice(0, 2000),
      })
      state.errors = state.errors.slice(-200)
    }
    store.save(state)
    return true
  })
}

export function managedReceipts(store: StateStore, now: () => number, changed: () => void) {
  // One slot per active worker, with the same bound as the delivery controller.
  const waiting = new Map<string, Receipt>()
  const saving = new Map<string, Promise<void>>()
  const attempt = (receipt: Receipt): Promise<void> => {
    const { agentId } = receipt
    const existing = saving.get(agentId)
    if (existing) return existing
    const save = async () => {
      let wrote = false
      try {
        try {
          wrote = await persist(store, receipt, now)
        } catch {
          // A temporary replace failure or a lost success acknowledgement can
          // both be retried safely because the lease is checked inside the lock.
          wrote = await persist(store, receipt, now)
        }
      } catch {
        receipt.retryAt = now() + 1000 * 2 ** Math.min(receipt.failures++, 5)
        logDiagnostic(store.projectDir, {
          component: "storage",
          level: "error",
          code: "storage_failed",
          agent_id: agentId,
          message_id: receipt.leases[0]?.message_id,
        })
        throw new Error(
          "Managed response could not be saved. Keep the coordinator running and check project storage. The prompt will not be replayed.",
        )
      }
      waiting.delete(agentId)
      if (wrote) changed()
    }
    const activity = save().finally(() => saving.delete(agentId))
    saving.set(agentId, activity)
    return activity
  }
  return {
    get size() {
      return waiting.size
    },
    has: (id: string) => waiting.has(id),
    async flush(force = false) {
      const due = [...waiting.values()].filter((receipt) => force || receipt.retryAt <= now())
      const results = await Promise.allSettled(due.map(attempt))
      const failed = results.find((r) => r.status === "rejected")
      if (failed) throw failed.reason
    },
    record(agentId: string, endpoint: string, messages: MessageEnvelope[], outcome: Outcome, attempted = true) {
      const receipt: Receipt = {
        agentId,
        endpoint,
        leases: messages.map(deliveryLease),
        outcome,
        observedAt: now(),
        attempted,
        failures: 0,
        retryAt: 0,
      }
      if (waiting.has(agentId)) throw new Error("A prior result for this agent is still pending.")
      waiting.set(agentId, receipt)
      return attempt(receipt)
    },
  }
}
