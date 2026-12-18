/**
 * Capped, cursor-addressed events. Each append uses the supplied locked mutation.
 */

import type { OrchestratorState, OrchestrationEventKind } from "./state.js"
import { pushEvent, MAX_ORCHESTRATOR_EVENTS } from "./state.js"
import { eventKinds, orchestrationCode } from "../core/diagnostic-events.js"
import { displayEvent } from "../core/display.js"

export type OrchestrationEventType =
  | "agent_created"
  | "agent_starting"
  | "agent_running"
  | "agent_idle"
  | "agent_stale"
  | "agent_stopped"
  | "agent_failed"
  | "agent_restarted"
  | "agent_status"
  | "node_added"
  | "node_approved"
  | "node_revoked"
  | "state_rejected"
  | "state_unreadable"
  | (string & {})

export interface EmitInput {
  type: OrchestrationEventType
  message: string
  agent_id?: string | null
  node_id?: string | null
  task_id?: string | null
  kind?: OrchestrationEventKind
}

export interface OrchestratorFeed {
  /** Append through the supplied locked mutation. */
  emit(event: EmitInput): void
}

export function createOrchestratorFeed(
  mutate: (fn: (state: OrchestratorState) => number) => Promise<number>,
  failed?: () => void,
): OrchestratorFeed {
  return {
    emit(event) {
      void (async () => {
        const kind: OrchestrationEventKind = event.kind ?? "orchestration"
        await mutate((state) => {
          pushEvent(state, {
            kind,
            type: event.type,
            message: event.message,
            agent_id: event.agent_id ?? null,
            node_id: event.node_id ?? null,
            task_id: event.task_id ?? null,
          })
          const last = state.events[state.events.length - 1]
          return last?.seq ?? 0
        })
      })().catch(() => {
        // Event persistence is ancillary. Do not terminate a coordinator or
        // replay a runtime action when the event journal is unavailable.
        try {
          failed?.()
        } catch {
          /* The fallback log can be unavailable too. */
        }
      })
    },
  }
}

/** A restored journal may have a smaller sequence and retention can pass
 * a slow reader. Report both cases explicitly. Project only known fields. */
export function listEvents(state: OrchestratorState, since: number, secrets: string[] = []) {
  const oldest = state.events[0]?.seq ?? 0
  const latest = state.events.at(-1)?.seq ?? 0
  const reset = !Number.isSafeInteger(since) || since < 0 || since > latest
  const after = reset ? 0 : since
  const hosts = new Map(state.agents.map((a) => [a.id, a.host]))
  const redact = [state.trust.owner_confirm_token, ...secrets]
  const reference = (v: unknown) => displayEvent(v, redact, 200) || null
  const events = state.events
    .filter((e) => e.seq > after)
    .slice(0, 100)
    .map((e) => {
      const code = orchestrationCode(e.type, e.task_id, hosts.get(e.agent_id ?? ""))
      const [category, level] = eventKinds[code]
      return {
        seq: e.seq,
        at: e.at,
        kind: e.kind,
        type: displayEvent(e.type, redact, 112),
        message: displayEvent(e.message, redact),
        agent_id: reference(e.agent_id),
        node_id: reference(e.node_id),
        task_id: reference(e.task_id),
        code,
        category,
        level,
      }
    })
  const cursor = events.at(-1)?.seq ?? after
  return {
    events,
    cursor,
    oldest,
    latest,
    reset,
    omitted: Math.max(0, oldest - after - 1),
    has_more: cursor < latest,
    retention: MAX_ORCHESTRATOR_EVENTS,
  }
}
