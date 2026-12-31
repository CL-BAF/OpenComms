/**
 * Communication tools for every native agent and orchestration tools for the
 * master. They act through RuntimeOps, which enforces communication policy,
 * deployment limits and task rules. None of them can decide a permission,
 * change a policy or raise a limit: those operations do not exist here.
 */
import type { RuntimeTool, ToolContext, ToolResult } from "./tools.js"
import { ToolInputError } from "./tools.js"
import type { Priority, TaskPriority } from "./model.js"
import { PRIORITIES } from "./model.js"

export interface DeploySpec {
  name: string
  template: string
  role?: string
  instructions?: string
  objective?: string
  provider?: string
  model?: string
  permission_profile?: string
  tools?: string[]
  /** "listed" grants exactly `tools` with no reporting baseline; "standard" (the default for a list) adds the disclosed baseline. */
  tools_mode?: string
}

/** What the tools may ask of the runtime. Every method validates the actor. */
export interface RuntimeOps {
  sendMessage(
    from: string,
    to: string,
    content: string,
    priority: Priority,
    replyTo: string | null,
    taskId: string | null,
  ): string
  broadcast(from: string, content: string, priority: Priority): string[]
  /** Optional: what the send did, taken from the commit (queued, or recorded as a drop with its reason). A refusal throws. */
  sendMessageOutcome?(
    from: string,
    to: string,
    content: string,
    priority: Priority,
    replyTo: string | null,
    taskId: string | null,
  ): { id: string; status: "queued" | "dropped"; reason?: string }
  /** Optional: one result per recipient, all committed together or none. A refusal throws. */
  broadcastOutcome?(
    from: string,
    content: string,
    priority: Priority,
  ): Array<{ id: string; status: "queued" | "dropped"; reason?: string }>
  acknowledge(agentId: string, messageId: string): void
  reportTask(agentId: string, taskId: string, status: string, summary: string, evidence: string, ctx: ToolContext): void
  reportVerification(agentId: string, taskId: string, passed: boolean, notes: string, ctx: ToolContext): void
  listAgents(actor: string): string
  getAgent(actor: string, agentId: string): string
  /** The authorised, paged read of one task. `actor` is the tool context's agent and nothing else. */
  getTask(actor: string, taskId: string, read?: { revision?: number; cursor?: string }): string
  listTasks(actor: string): string
  remember(agentId: string, key: string, content: string, shared: boolean): void
  recall(agentId: string, query: string): string
  deployAgent(actor: string, spec: DeploySpec): string
  stopAgent(actor: string, agentId: string, reason: string): Promise<void>
  setPaused(actor: string, agentId: string, paused: boolean): void
  createTask(
    actor: string,
    task: {
      title: string
      description: string
      criteria: string[]
      priority: TaskPriority
      depends_on: string[]
      assign_to: string | null
    },
  ): string
  assignTask(
    actor: string,
    taskId: string,
    agentId: string,
    note: string,
    options?: { operation_id?: string; rework?: boolean },
  ): string
  updateTask(
    actor: string,
    taskId: string,
    change: { status?: string; priority?: string; note?: string },
    options?: { operation_id?: string },
  ): string
  requestVerification(actor: string, taskId: string, verifierId: string): void
  listTemplates(): string
  budget(actor: string): string
}

const str = (v: unknown) => (typeof v === "string" ? v : "")
const priority = (v: unknown): Priority => {
  if (v === undefined || v === null) return "normal"
  if (typeof v !== "string" || !(PRIORITIES as readonly string[]).includes(v))
    throw new ToolInputError(`priority must be one of ${PRIORITIES.join(", ")}.`)
  return v as Priority
}
const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [])

type Handler = (args: Record<string, unknown>, ctx: ToolContext, ops: RuntimeOps) => string | Promise<string>

function tool(
  name: string,
  description: string,
  category: RuntimeTool["category"],
  properties: Record<string, unknown>,
  required: string[],
  handler: Handler,
  scopeOf: (args: Record<string, unknown>) => string = () => "*",
): (ops: RuntimeOps) => RuntimeTool {
  return (ops) => ({
    name,
    description,
    category,
    parameters: { type: "object", properties, required, additionalProperties: false },
    describe: (args) => ({
      operation: name,
      resources: [scopeOf(args)],
      scope: scopeOf(args),
      summary: `${name} ${scopeOf(args)}`,
    }),
    async run(args, ctx): Promise<ToolResult> {
      try {
        return { content: await handler(args, ctx, ops) }
      } catch (error) {
        return { content: error instanceof Error ? error.message : "The operation failed.", is_error: true }
      }
    },
  })
}

const P = {
  text: (max: number, description?: string) => ({
    type: "string",
    maxLength: max,
    ...(description ? { description } : {}),
  }),
  priority: { type: "string", enum: [...PRIORITIES], description: "info, normal, important, urgent or blocking" },
  list: { type: "array", items: { type: "string" } },
}

export const COMMUNICATION_TOOL_NAMES = [
  "send_message",
  "acknowledge_message",
  "report_task",
  "report_verification",
  "list_agents",
  "get_task",
  "remember",
  "recall",
] as const

export const MASTER_TOOL_NAMES = [
  "deploy_agent",
  "stop_agent",
  "pause_agent",
  "resume_agent",
  "get_agent",
  "list_templates",
  "create_task",
  "assign_task",
  "update_task",
  "list_tasks",
  "request_verification",
  "broadcast",
  "check_budget",
] as const

const communication = [
  tool(
    "send_message",
    "Send a message to another agent by id ('master' for the master AI). Use priority important or higher only when the recipient must act now; those require an acknowledgement.",
    "communicate",
    {
      to: P.text(64),
      content: P.text(20_000),
      priority: P.priority,
      reply_to: P.text(64, "Message id you are answering."),
      task_id: P.text(64),
    },
    ["to", "content"],
    (a, ctx, ops) => {
      const args = [
        ctx.agentId,
        str(a.to),
        str(a.content),
        priority(a.priority),
        str(a.reply_to) || null,
        str(a.task_id) || null,
      ] as const
      // The result comes from the commit itself, so it holds for a message that was recorded as a drop or already evicted.
      if (ops.sendMessageOutcome) {
        const result = ops.sendMessageOutcome(...args)
        return result.status === "queued"
          ? `Message ${result.id} queued for ${str(a.to)}.`
          : `Message ${result.id} was NOT queued for ${str(a.to)}: ${result.reason ?? "it was recorded as dropped"}`
      }
      // Without an outcome the status of the message is not known, so it is never said to be queued.
      return `Message ${ops.sendMessage(...args)} was submitted for ${str(a.to)}. Its delivery status is not known.`
    },
    (a) => str(a.to),
  ),
  tool(
    "acknowledge_message",
    "Acknowledge an important, urgent or blocking message once you have read it and decided how to act.",
    "communicate",
    { message_id: P.text(64) },
    ["message_id"],
    (a, ctx, ops) => {
      ops.acknowledge(ctx.agentId, str(a.message_id))
      return "Acknowledged."
    },
  ),
  tool(
    "report_task",
    "Report on a task you picked up in this turn. Use in_progress, completed, failed or blocked. Include evidence for completed work.",
    "communicate",
    {
      task_id: P.text(64),
      status: { type: "string", enum: ["in_progress", "completed", "failed", "blocked"] },
      summary: P.text(20_000),
      evidence: P.text(20_000),
    },
    ["task_id", "status", "summary"],
    (a, ctx, ops) => {
      ops.reportTask(ctx.agentId, str(a.task_id), str(a.status), str(a.summary), str(a.evidence), ctx)
      return "Report recorded and sent to the master."
    },
    (a) => str(a.task_id),
  ),
  tool(
    "report_verification",
    "Report the result of a verification you were asked to perform.",
    "communicate",
    { task_id: P.text(64), passed: { type: "boolean" }, notes: P.text(20_000) },
    ["task_id", "passed", "notes"],
    (a, ctx, ops) => {
      ops.reportVerification(ctx.agentId, str(a.task_id), a.passed === true, str(a.notes), ctx)
      return "Verification recorded."
    },
    (a) => str(a.task_id),
  ),
  tool("list_agents", "List agents in the network with their role and status.", "communicate", {}, [], (_a, ctx, ops) =>
    ops.listAgents(ctx.agentId),
  ),
  tool(
    "get_task",
    "Show a task's exact instructions (title, description, every completion criterion), status and history. A long task is returned in pages: " +
      "each page is JSON with a chunk of the task text and a cursor. Call get_task again with that cursor until the cursor is null, then join the chunks in order. " +
      "Pass revision (from the dispatch) to be sure you read the revision you were sent.",
    "communicate",
    {
      task_id: P.text(64),
      revision: {
        type: "integer",
        minimum: 1,
        description: "The revision named in the dispatch. Refused if it is no longer current.",
      },
      cursor: P.text(1024, "The cursor of the previous page. Omit it to start from the first page."),
    },
    ["task_id"],
    (a, ctx, ops) => {
      if (a.revision !== undefined && (typeof a.revision !== "number" || !Number.isSafeInteger(a.revision)))
        throw new ToolInputError("revision must be a whole number.")
      if (a.cursor !== undefined && typeof a.cursor !== "string") throw new ToolInputError("cursor must be text.")
      return ops.getTask(ctx.agentId, str(a.task_id), {
        ...(a.revision !== undefined ? { revision: a.revision as number } : {}),
        ...(a.cursor !== undefined ? { cursor: a.cursor as string } : {}),
      })
    },
  ),
  tool(
    "remember",
    "Save a note. shared=true adds it to the project context every agent can recall; otherwise it is your private memory.",
    "communicate",
    { key: P.text(120), content: P.text(8000), shared: { type: "boolean" } },
    ["key", "content"],
    (a, ctx, ops) => {
      ops.remember(ctx.agentId, str(a.key), str(a.content), a.shared === true)
      return "Saved."
    },
  ),
  tool(
    "recall",
    "Search your memory and the shared project context.",
    "communicate",
    { query: P.text(200) },
    [],
    (a, ctx, ops) => ops.recall(ctx.agentId, str(a.query)),
  ),
]

const master = [
  tool(
    "deploy_agent",
    "Deploy a worker agent from a template (see list_templates). Give it a short name and its objective. Workers start idle until you assign a task or message them.",
    "orchestrate",
    {
      name: P.text(48),
      template: P.text(48),
      role: P.text(80),
      objective: P.text(4000),
      instructions: P.text(8000, "Extra instructions added to the template's."),
      provider: P.text(48),
      model: P.text(200),
      permission_profile: { type: "string", enum: ["read_only", "supervised", "standard", "trusted"] },
      tools: P.list,
      tools_mode: { type: "string", enum: ["standard", "listed"] },
    },
    ["name", "template"],
    (a, ctx, ops) =>
      ops.deployAgent(ctx.agentId, {
        name: str(a.name),
        template: str(a.template),
        ...(a.role ? { role: str(a.role) } : {}),
        ...(a.objective ? { objective: str(a.objective) } : {}),
        ...(a.instructions ? { instructions: str(a.instructions) } : {}),
        ...(a.provider ? { provider: str(a.provider) } : {}),
        ...(a.model ? { model: str(a.model) } : {}),
        ...(a.permission_profile ? { permission_profile: str(a.permission_profile) } : {}),
        // Passed through unchanged: an explicit empty list is none, and null or a malformed value is refused by the
        // deployment, never read as "inherit" or coerced into a list.
        ...(Object.hasOwn(a, "tools") ? { tools: a.tools as string[] } : {}),
        ...(Object.hasOwn(a, "tools_mode") ? { tools_mode: a.tools_mode as string } : {}),
      }),
    (a) => str(a.template),
  ),
  tool(
    "stop_agent",
    "Stop and terminate a worker agent.",
    "orchestrate",
    { agent_id: P.text(64), reason: P.text(1000) },
    ["agent_id"],
    async (a, ctx, ops) => {
      await ops.stopAgent(ctx.agentId, str(a.agent_id), str(a.reason) || "Stopped by the master.")
      return "Stopped."
    },
    (a) => str(a.agent_id),
  ),
  tool(
    "pause_agent",
    "Pause a worker after its current step.",
    "orchestrate",
    { agent_id: P.text(64) },
    ["agent_id"],
    (a, ctx, ops) => {
      ops.setPaused(ctx.agentId, str(a.agent_id), true)
      return "Paused."
    },
    (a) => str(a.agent_id),
  ),
  tool(
    "resume_agent",
    "Resume a paused or blocked worker.",
    "orchestrate",
    { agent_id: P.text(64) },
    ["agent_id"],
    (a, ctx, ops) => {
      ops.setPaused(ctx.agentId, str(a.agent_id), false)
      return "Resumed."
    },
    (a) => str(a.agent_id),
  ),
  tool(
    "get_agent",
    "Inspect a worker: status, objective, usage, recent output and pending permission requests.",
    "orchestrate",
    { agent_id: P.text(64) },
    ["agent_id"],
    (a, ctx, ops) => ops.getAgent(ctx.agentId, str(a.agent_id)),
  ),
  tool("list_templates", "List the agent templates you can deploy.", "orchestrate", {}, [], (_a, _ctx, ops) =>
    ops.listTemplates(),
  ),
  tool(
    "create_task",
    "Create a task with completion criteria, priority and dependencies. Optionally assign it at once. Each dependency needs a passed independent review before dispatch.",
    "orchestrate",
    {
      title: P.text(200),
      description: P.text(20_000),
      criteria: P.list,
      priority: { type: "string", enum: ["low", "normal", "high", "urgent"] },
      depends_on: P.list,
      assign_to: P.text(64),
    },
    ["title", "description"],
    (a, ctx, ops) =>
      ops.createTask(ctx.agentId, {
        title: str(a.title),
        description: str(a.description),
        criteria: list(a.criteria),
        priority: (str(a.priority) || "normal") as TaskPriority,
        depends_on: list(a.depends_on),
        assign_to: str(a.assign_to) || null,
      }),
  ),
  tool(
    "assign_task",
    "Assign a task or retry a held assignment after review. For a rejected result or worker-reported failure, use rework=true and a corrective note to create a replacement. Only the operator may replace cancelled or explicitly stopped work.",
    "orchestrate",
    { task_id: P.text(64), agent_id: P.text(64), note: P.text(4000), rework: { type: "boolean" } },
    ["task_id", "agent_id"],
    (a, ctx, ops) => {
      return ops.assignTask(
        ctx.agentId,
        str(a.task_id),
        str(a.agent_id),
        str(a.note),
        a.rework === true ? { rework: true } : undefined,
      )
    },
    (a) => str(a.task_id),
  ),
  tool(
    "update_task",
    "Change a task's priority, cancel it, mark it failed or add a note.",
    "orchestrate",
    {
      task_id: P.text(64),
      status: { type: "string", enum: ["cancelled", "failed", "queued"] },
      priority: { type: "string", enum: ["low", "normal", "high", "urgent"] },
      note: P.text(4000),
    },
    ["task_id"],
    (a, ctx, ops) =>
      ops.updateTask(ctx.agentId, str(a.task_id), {
        ...(a.status ? { status: str(a.status) } : {}),
        ...(a.priority ? { priority: str(a.priority) } : {}),
        ...(a.note ? { note: str(a.note) } : {}),
      }),
    (a) => str(a.task_id),
  ),
  tool("list_tasks", "List all tasks with status, assignee and verification.", "orchestrate", {}, [], (_a, ctx, ops) =>
    ops.listTasks(ctx.agentId),
  ),
  tool(
    "request_verification",
    "Ask a different agent to verify a reported result independently against its criteria. A passed verification releases eligible dependent work.",
    "orchestrate",
    { task_id: P.text(64), verifier_id: P.text(64) },
    ["task_id", "verifier_id"],
    (a, ctx, ops) => {
      ops.requestVerification(ctx.agentId, str(a.task_id), str(a.verifier_id))
      return "Verification requested."
    },
    (a) => str(a.task_id),
  ),
  tool(
    "broadcast",
    "Send a message to every worker.",
    "orchestrate",
    { content: P.text(20_000), priority: P.priority },
    ["content"],
    (a, ctx, ops) => {
      if (ops.broadcastOutcome) {
        const results = ops.broadcastOutcome(ctx.agentId, str(a.content), priority(a.priority))
        const queued = results.filter((r) => r.status === "queued").length
        return queued === results.length
          ? `Sent to ${queued} agent(s).`
          : `Queued for ${queued} of ${results.length} agent(s). The rest were recorded as dropped.`
      }
      const ids = ops.broadcast(ctx.agentId, str(a.content), priority(a.priority))
      return `Submitted to ${ids.length} agent(s). Their delivery status is not known.`
    },
  ),
  tool(
    "check_budget",
    "Show token, cost, tool and time usage against limits for every agent.",
    "orchestrate",
    {},
    [],
    (_a, ctx, ops) => ops.budget(ctx.agentId),
  ),
]

export function communicationTools(ops: RuntimeOps): RuntimeTool[] {
  return communication.map((make) => make(ops))
}

export function masterTools(ops: RuntimeOps): RuntimeTool[] {
  return master.map((make) => make(ops))
}
