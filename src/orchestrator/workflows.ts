/** Workflow stages are ordinary project tasks. The existing review gate applies to every dependency. */
import { randomBytes } from "node:crypto"
import type { TaskRecord } from "./tasks.js"

export const WORKFLOW_TEMPLATES = [
  { id: "implement", name: "Implementation and review", stages: ["Implement", "Review", "Fix", "Verify"] },
  { id: "research", name: "Research and validation", stages: ["Research", "Validate", "Summarise"] },
  { id: "audit", name: "Audit and remediation", stages: ["Audit", "Prioritise", "Remediate", "Retest"] },
  { id: "plan", name: "Development and documentation", stages: ["Plan", "Implement", "Test", "Document"] },
] as const

export const MAX_WORKFLOW_STAGES = 16
export type WorkflowTemplate = (typeof WORKFLOW_TEMPLATES)[number]["id"]
export interface WorkflowStage {
  workflow_id: string
  template: WorkflowTemplate
  index: number
  count: number
  name: string
}

export const stageName = (name: unknown): name is string =>
  typeof name === "string" &&
  name === name.trim() &&
  name.length > 0 &&
  name.length <= 100 &&
  !/[\u0000-\u001f\u007f]/.test(name)
export function validWorkflowStage(value: unknown): value is WorkflowStage {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const stage = value as Partial<WorkflowStage>
  return (
    typeof stage.workflow_id === "string" &&
    /^wf_[a-f0-9]{24}$/.test(stage.workflow_id) &&
    WORKFLOW_TEMPLATES.some((t) => t.id === stage.template) &&
    Number.isInteger(stage.index) &&
    Number(stage.index) >= 0 &&
    Number.isInteger(stage.count) &&
    Number(stage.count) > Number(stage.index) &&
    Number(stage.count) <= MAX_WORKFLOW_STAGES &&
    stageName(stage.name)
  )
}

export function workflowStages(template: unknown, stages: unknown): WorkflowStage[] | null {
  const selected = WORKFLOW_TEMPLATES.find((item) => item.id === template)
  if (!selected) return null
  const names = stages === undefined ? selected.stages : stages
  if (!Array.isArray(names) || !names.length || names.length > MAX_WORKFLOW_STAGES || !names.every(stageName))
    return null
  const workflow_id = "wf_" + randomBytes(12).toString("hex")
  return names.map((name, index) => ({ workflow_id, template: selected.id, index, count: names.length, name }))
}

/** Fail closed on a truncated or spliced sequence without introducing a second workflow store. */
export function validWorkflowGraph(tasks: readonly TaskRecord[]): boolean {
  const groups = groupStages(tasks)
  for (const group of groups.values()) {
    const first = group[0]!
    for (const [index, task] of group.entries()) {
      if (
        task.workflow!.index !== index ||
        task.workflow!.count !== group.length ||
        task.workflow!.template !== first.workflow!.template ||
        (index > 0 && !task.dependencies.includes(group[index - 1]!.task_id))
      )
        return false
    }
  }
  return true
}

function groupStages(tasks: readonly TaskRecord[]): Map<string, TaskRecord[]> {
  const groups = new Map<string, TaskRecord[]>()
  for (const task of tasks) {
    if (!task.workflow) continue
    const id = task.workflow.workflow_id
    const stages = groups.get(id) ?? []
    stages.push(task)
    groups.set(id, stages)
  }
  for (const group of groups.values()) group.sort((a, b) => a.workflow!.index - b.workflow!.index)
  return groups
}

export function workflowSummaries(tasks: readonly TaskRecord[]) {
  return [...groupStages(tasks)].map(([workflow_id, group]) => ({
    workflow_id,
    template: group[0]!.workflow!.template,
    channel: group[0]!.channel,
    description: group[0]!.body,
    stages: group.map((task) => ({
      task_id: task.task_id,
      index: task.workflow!.index,
      name: task.workflow!.name,
      ...(task.schedule?.required_role ? { required_role: task.schedule.required_role } : {}),
      execution_state: task.execution_state,
      owner: task.owner,
      dispatch_state: task.dispatch_state,
    })),
  }))
}

/** A worker's verification stage is independent from operator acceptance. */
export function independentStage(task: TaskRecord): boolean {
  return !!task.workflow && /^(review|verify|validate|retest)$/i.test(task.workflow.name)
}
