/**
 * Passive per registration slots and the stored summary of a project (OC21-A36 S1).
 *
 * A slot is NOT an owner. It holds no lease, no host, no runtime and no project data, and it exists only so that a view of one
 * registration can be told apart from a view of the same registration after a withdrawal, a new generation or a restart. It is bounded
 * by the registry itself (64 registrations), reclaimed from the registry's own facts for EVERY slot (never from what one caller
 * happened to look at, so a restricted observer cannot retire another observer's slot), and never chooses a later target: a stale slot
 * is replaced, never reused.
 *
 * The stored summary is read from the project's saved runtime state by the existing read only inspection, for ONE authorized
 * registration at a time, and is never cached. It is stored state, not live telemetry, and it says what it could not establish.
 */
import { randomBytes } from "node:crypto"
import { inspectRuntime, type Inspection } from "../runtime/passive.js"

/** The registry's own limit of registrations. A slot exists only for a registration that exists, so this is never exceeded. */
export const MAX_SLOTS = 64

export interface Slot {
  readonly workspace_id: string
  readonly generation: number
  /** Random, per slot lifetime. Part of every view token, so a replaced slot ends the views of the old one. */
  readonly epoch: string
}

/** What the registry says about a registration right now, from one read, for every slot at once. */
export interface SlotFact {
  generation: number
  inactive: boolean
}

export class ProjectOwners {
  private readonly slots = new Map<string, Slot>()
  private closed = false

  get size(): number {
    return this.slots.size
  }

  /**
   * Release every slot the registry no longer supports: a withdrawn registration, a new generation and a registration that is kept
   * only as history. `lookup` returns null when the registry cannot be read now: nothing is released and the answer is false, and the
   * caller refuses the request, so a failed read can never quietly continue.
   */
  reconcile(lookup: (ids: string[]) => Record<string, SlotFact | null> | null): boolean {
    if (this.slots.size === 0) return true
    const facts = lookup([...this.slots.keys()])
    if (facts === null) return false
    for (const [id, slot] of [...this.slots]) {
      const fact = facts[id]
      if (!fact || fact.inactive || fact.generation !== slot.generation) this.slots.delete(id)
    }
    return true
  }

  /** The slot of a registration at its current generation: the existing one, or a new one when there is none or it is stale. */
  ensure(workspaceId: string, generation: number): Slot | null {
    if (this.closed) return null
    const current = this.slots.get(workspaceId)
    if (current && current.generation === generation) return current
    if (!current && this.slots.size >= MAX_SLOTS) return null
    const slot: Slot = Object.freeze({
      workspace_id: workspaceId,
      generation,
      epoch: randomBytes(16).toString("hex"),
    })
    this.slots.set(workspaceId, slot)
    return slot
  }

  /** Nothing is kept, and nothing can be created again. */
  close(): void {
    this.closed = true
    this.slots.clear()
  }
}

/**
 * What the saved state of one project says, labelled as stored. Each unknown stays an unknown: an unreadable or absent file, agents
 * that were left out of the read, a queue that could not be counted and a damaged ledger are all different, and none of them is ever
 * turned into "idle", "healthy", "stopped" or "empty".
 */
export interface StoredSummary {
  /** Always "stored": this is the last saved state, never live telemetry. */
  source: "stored"
  activation: "inactive" | "owned_elsewhere" | "unreadable" | "not_inspected"
  /** Whether a saved state file was found and read: it can be absent, read, unreadable, or not looked at at all. */
  storage: "absent" | "read" | "unreadable" | "unknown" | "not_inspected"
  /**
   * What the lease says. "lease_present_unproven" means a lease exists and nothing proves who holds it or that it is alive: the
   * inspection uses the same answer for a real owner and for one it could not confirm. "none_seen" means no lease was seen.
   */
  runtime_holder: "none_seen" | "lease_present_unproven" | "unknown"
  /** The agents saved. `exact` is false whenever some were left out, and then the count is only what was read. */
  agents: { read: number; omitted: number; exact: boolean } | null
  /** Whether stored work is waiting, or "unknown": a count is never shown. */
  work_waiting: boolean | "unknown"
  /** Whether a runtime stop is recorded in the saved state. It says nothing about which agents were stopped or whether work is running. */
  stop_recorded: boolean | "unknown"
  /** The state of the saved attempt ledger. "none" means a state that never recorded attempts. */
  ledger: "none" | "ok" | "unreadable" | "unknown"
  /** Everything above that could not be established, by name. */
  unknown: string[]
}

const NOT_INSPECTED = (why: string): StoredSummary => ({
  source: "stored",
  activation: "not_inspected",
  storage: "not_inspected",
  runtime_holder: "unknown",
  agents: null,
  work_waiting: "unknown",
  stop_recorded: "unknown",
  ledger: "unknown",
  unknown: [why],
})

export const notInspected = NOT_INSPECTED

/** One read only look at one project's saved runtime state. It never opens, leases, wakes, recovers or consumes anything. */
export function storedSummary(root: string, inspect: (root: string) => Inspection = inspectRuntime): StoredSummary {
  let seen: Inspection
  try {
    seen = inspect(root)
  } catch {
    return {
      ...NOT_INSPECTED("storage"),
      activation: "unreadable",
      storage: "unreadable",
      unknown: ["storage", "agents", "work_waiting", "stop_recorded", "ledger", "runtime_holder"],
    }
  }
  const holder =
    seen.activation === "owned_elsewhere"
      ? "lease_present_unproven"
      : seen.activation === "inactive"
        ? "none_seen"
        : "unknown"
  const doc = seen.document
  if (!doc) {
    const unreadable = seen.activation === "unreadable"
    return {
      source: "stored",
      activation: seen.activation,
      storage: unreadable ? "unreadable" : seen.activation === "inactive" ? "absent" : "unknown",
      runtime_holder: holder,
      agents: null,
      work_waiting: seen.activation === "inactive" ? false : "unknown",
      stop_recorded: seen.activation === "inactive" ? false : "unknown",
      ledger: seen.activation === "inactive" ? "none" : "unknown",
      unknown:
        seen.activation === "inactive"
          ? []
          : [
              "agents",
              "work_waiting",
              "stop_recorded",
              "ledger",
              "storage",
              ...(seen.activation === "owned_elsewhere" ? ["runtime_holder"] : []),
            ],
    }
  }
  const omitted = doc.omitted.agents
  const unknown: string[] = []
  if (omitted > 0) unknown.push("agents")
  if (doc.queued_unknown) unknown.push("work_waiting")
  if (doc.ledger.state === "unreadable") unknown.push("ledger")
  if (seen.activation === "owned_elsewhere") unknown.push("runtime_holder")
  return {
    source: "stored",
    activation: seen.activation,
    storage: "read",
    runtime_holder: holder,
    agents: { read: doc.agents.length, omitted, exact: omitted === 0 },
    work_waiting: doc.queued_unknown ? "unknown" : doc.queued > 0,
    stop_recorded: doc.runtime_stop !== undefined,
    ledger: doc.ledger.state === "ok" ? "ok" : doc.ledger.state === "none" ? "none" : "unreadable",
    unknown,
  }
}
