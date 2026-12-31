/** Records the native runtime persists and streams to interfaces. */
import type { ReasoningEffort } from "./providers/types.js"
import type { AgentLimits, CommunicationPolicy, ExecutionMode, PermissionProfile } from "./settings.js"

export type AgentStatus =
  | "created"
  | "initializing"
  | "idle"
  | "running"
  | "waiting_message"
  | "waiting_permission"
  | "paused"
  | "blocked"
  | "failed"
  | "completed"
  | "terminated"

export const ACTIVE_STATUSES: ReadonlySet<AgentStatus> = new Set(["running", "waiting_permission", "initializing"])

export interface AgentUsage {
  input_tokens: number
  output_tokens: number
  /** null when any priced call lacked a price. */
  cost: number | null
  /** True when at least one call had no reported usage and was estimated. */
  estimated: boolean
  tool_calls: number
  tool_failures: number
  runtime_ms: number
  turns: number
  model_calls: number
  last_context_tokens: number | null
}

/**
 * Why an agent's objective is what it is, when a task assignment wrote it (OC21-A41-S2B1-R2). Identity is the task id and the
 * assignment generation, never a title. `set` is the exact text the assignment wrote, kept only as a guard that the objective
 * is still that text. `prior` is the objective the agent had before any task set it (its deployment objective), or null.
 * Internal: never part of what a client or an event is shown.
 */
export interface ObjectiveSource {
  task: string
  generation: number
  set: string
  prior: string | null
}

export interface RuntimeAgent {
  id: string
  name: string
  role: string
  is_master: boolean
  template_id: string | null
  provider: string
  model: string
  reasoning_effort: ReasoningEffort | null
  instructions: string
  /** Tool names this agent may call. */
  tools: string[]
  /** True when `tools` is exactly the grant: no reporting baseline is added. Absent means the baseline applies. */
  tools_exact?: boolean
  mcp_servers: string[]
  permission_profile: PermissionProfile
  communication: CommunicationPolicy
  execution_mode: ExecutionMode
  limits: AgentLimits
  workspace: string
  /** Agent that deployed it, or null for the master and operator deployments. */
  parent: string | null
  depth: number
  status: AgentStatus
  status_detail: string | null
  /** A command may still be active. Only a deliberate operator resume clears this hold. */
  command_exit_unconfirmed?: true
  /** Internal intent saved before a slow Stop is acknowledged on a serial transport. */
  stop_requested?: true
  objective: string | null
  /** Set only while a task assignment wrote `objective`. Optional: absent on an agent an older version saved. */
  objective_from?: ObjectiveSource
  created_at: number
  updated_at: number
  restart_count: number
  usage: AgentUsage
  /** Budget thresholds already warned about, to warn once. */
  warned: string[]
}

export type Priority = "info" | "normal" | "important" | "urgent" | "blocking"
export const PRIORITIES: readonly Priority[] = ["info", "normal", "important", "urgent", "blocking"]
export const priorityRank = (p: Priority) => PRIORITIES.indexOf(p)
/** Priorities that interrupt a model call at the next safe point. */
export const INTERRUPTING: ReadonlySet<Priority> = new Set(["urgent", "blocking"])
/** Priorities the receiving agent must acknowledge. */
export const NEEDS_ACK: ReadonlySet<Priority> = new Set(["important", "urgent", "blocking"])

export type MessageStatus = "queued" | "delivered" | "acknowledged" | "dropped"

export interface AgentMessage {
  id: string
  /** Agent id, "user" or "runtime". */
  from: string
  to: string
  content: string
  priority: Priority
  created_at: number
  hops: number
  reply_to: string | null
  task_id: string | null
  requires_ack: boolean
  status: MessageStatus
  delivered_at: number | null
  acked_at: number | null
  drop_reason?: string
  /** Set on the one queue item an explicit retry of an interrupted turn creates: which interruption it answers. */
  interruption_id?: string
  /**
   * Set on the ONE row that dispatches an owner of a task, naming the task and the assignment generation. A row is a dispatch only
   * by this, never because it shares a task id or because of what it says. Absent on every row an older version wrote.
   */
  dispatch?: { task: string; generation: number }
}

/**
 * An agent's turn that was taken from the queue and has not ended. It is written durably BEFORE the first effect of the turn
 * (the first provider request), so a crash before any later save can never leave the accepted input looking queued, and a
 * restart can say what was in flight. It carries ids only, never text.
 */
export interface TurnIntent {
  id: string
  agent_id: string
  /** The queue items this turn took (at most MAX_TURN_TRIGGERS). */
  triggers: string[]
  at: number
}

/** Why a turn ended unfinished. Independent of what is known about its effects. */
export type InterruptionCause = "stop" | "close" | "pause" | "budget" | "restart"

/**
 * What is KNOWN about the effects at the moment a turn was interrupted. `provider`:
 *  - not_sent: this process positively knows no request was dispatched;
 *  - in_flight: a request was dispatched and its answer was not completed (the outcome is unknown);
 *  - settled: every request dispatched had completed, none was outstanding;
 *  - unconfirmed: nobody was there to see (a restart): nothing is inferred, in particular never not_sent.
 */
export interface InterruptionEffect {
  provider: "not_sent" | "in_flight" | "settled" | "unconfirmed"
  /** Counts are only meaningful unless `provider` is "unconfirmed": a restart cannot count what it did not see. */
  /** Model steps whose answer was received in full. */
  steps: number
  /** Tool calls with a recorded result. */
  tools_resolved: number
  /** Calls the model asked for that this process knows were never started. */
  tools_not_started: number
  /** Calls whose outcome is unknown (started, or a restart left it unknowable). */
  tools_unknown: number
}

export interface Interruption {
  id: string
  agent_id: string
  turn_id: string
  triggers: string[]
  at: number
  cause: InterruptionCause
  effect: InterruptionEffect
  /** null until an operator decides. A decision is final: the same choice again is a replay, another choice is refused. */
  decision: null | { choice: "retry" | "decline"; at: number; item: string | null }
}

export const MAX_TURN_TRIGGERS = 256
/** Undecided interruptions one agent may hold before it starts nothing new (nothing is ever dropped to make room). */
export const MAX_UNDECIDED_PER_AGENT = 8
/** Interruption records kept in all: decided ones and those of terminated agents are dropped first, oldest first. */
export const MAX_INTERRUPTIONS = 128
/** What the document may hold at most (undecided records are never dropped, so this bounds agents times the per-agent cap). */
export const MAX_INTERRUPTIONS_STORED = 1024

export type TaskStatus = "queued" | "active" | "blocked" | "completed" | "failed" | "cancelled"
export type TaskPriority = "low" | "normal" | "high" | "urgent"
export type VerificationStatus = "not_requested" | "pending" | "passed" | "failed"

/**
 * Who a task was handed to and by which dispatch (OC21-A41-S2B1). Optional: a task an older version saved has none, and nothing is
 * inferred for it. `generation` counts the handovers of the task (the instruction revision is separate), `dispatch` is the id of
 * the one row that dispatched `owner`, or null when nothing was due (a prerequisite is still waiting, or the master owns it).
 */
export interface TaskAssignment {
  generation: number
  owner: string
  dispatch: string | null
  /** The whole note given with the assignment, up to 4,000 UTF-16 units. */
  note: string
  /**
   * The exact `updated_at` and history length the task had right after the writer that made this record. Every legacy writer that
   * touches a task moves both, so a task that still matches its seal was not touched since. Absent means no such evidence.
   */
  sealed?: { at: number; entries: number }
}

export interface RuntimeTask {
  id: string
  title: string
  description: string
  criteria: string[]
  priority: TaskPriority
  status: TaskStatus
  assignee: string | null
  created_by: string
  depends_on: string[]
  progress: string | null
  result: string | null
  verification: {
    status: VerificationStatus
    verifier: string | null
    notes: string | null
    /** Exact review input and the turn that consumed it. Legacy verdicts lack this evidence. */
    request_id?: string
    turn_id?: string
    /** A superseded attempt keeps its original verdict, control and claim. */
    replaced_by?: string
  }
  /** Earlier decisions retained when an operator requests another opinion. These can never release work. */
  prior_verifications?: Array<RuntimeTask["verification"]>
  rework_of?: string
  history: Array<{ at: number; actor: string; change: string }>
  created_at: number
  updated_at: number
  /** The revision of the instructions (title, description, criteria, priority). Optional: a task saved without one is revision 1. */
  revision?: number
  /** The current assignment. Optional: absent on a task saved by an older version. */
  assignment?: TaskAssignment
  /**
   * Annotations an operator or the master added (OC21-A41-S2B2-1A): append only, each exact up to 4,000 units, at most 32 per task.
   * A note changes no instruction, owner, generation or row, and carries no authority. `actor` is the caller's identity as the
   * runtime knew it, never anything the text says.
   */
  notes?: TaskNote[]
  /**
   * The decision of an operator or the master to cancel or fail this task (OC21-A41-S2B2-2W1, schema 5). It is authority and nothing
   * else: it never revives, is never undone by a report, and is kept next to the owner and generation the task last had.
   */
  control?: TaskControl
  /**
   * The exclusive claim of the task's current dispatch (OC21-A26-C1, schema 6): at most one, written only by the pickup that delivers
   * the dispatch row and opens (or extends) the turn, in the same document. It is evidence that this actor took this work at this
   * generation and revision in this turn, and nothing else: it never makes a turn that ended current again.
   */
  claim?: TaskClaim
}

/** The proof of one pickup of a task's dispatch. Every field is written once by the pickup and never edited. */
export interface TaskClaim {
  actor: string
  generation: number
  revision: number
  /** The id of the dispatch row that was delivered. */
  dispatch: string
  /** The id of the turn that this very pickup opened or extended. */
  turn: string
  /** The delivery time of that row, exactly. */
  at: number
}

/** What a control says about the work, in the words of the runtime, never of a worker. */
export interface TaskControl {
  kind: "cancelled" | "failed"
  at: number
  actor: "user" | "master"
  /** "none" only when the work was provably never started, otherwise "unconfirmed". An effect is never reported as undone. */
  effects: "none" | "unconfirmed"
  /** The notification debt, kept apart from the authority above: "pending" until the owner has been told. */
  notice: "pending" | "none"
  /** The owner and assignment generation the task last had, as history only. They are never a permission to act. */
  owner?: string
  generation?: number
  /** The keyed decision, private: the hash of the key, the hash of the intent and the exact reply. Never shown to anyone. */
  op?: { key: string; intent: string; reply: string }
}

export interface TaskNote {
  at: number
  actor: string
  text: string
}

export interface MemoryNote {
  id: string
  /** Owning agent, or null for shared project context. */
  agent_id: string | null
  key: string
  content: string
  author: string
  updated_at: number
}

export type RuntimeEventType =
  | "agent_status"
  | "agent_deployed"
  | "agent_removed"
  | "text_delta"
  | "reasoning_delta"
  | "turn_started"
  | "turn_completed"
  | "tool_call"
  | "tool_result"
  | "message"
  | "message_status"
  | "permission_requested"
  | "permission_decided"
  | "task_changed"
  | "usage"
  | "budget_warning"
  | "notification"
  | "provider_health"
  | "settings_changed"
  | "runtime_state"

export interface RuntimeEvent {
  seq: number
  at: number
  type: RuntimeEventType
  agent_id?: string
  data: Record<string, unknown>
}

export interface Notification {
  id: string
  at: number
  level: "info" | "success" | "warning" | "error"
  title: string
  detail: string
  agent_id?: string
  task_id?: string
  permission_id?: string
}

export function emptyUsage(): AgentUsage {
  return {
    input_tokens: 0,
    output_tokens: 0,
    cost: 0,
    estimated: false,
    tool_calls: 0,
    tool_failures: 0,
    runtime_ms: 0,
    turns: 0,
    model_calls: 0,
    last_context_tokens: null,
  }
}
