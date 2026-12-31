/** Built-in agent templates. Operators can add, change, duplicate, import and
 * export their own in settings; built-ins are read-only but can be duplicated. */
import type { AgentTemplate } from "./settings.js"

const READ = ["read_file", "list_directory", "search_files", "git_status", "git_diff"]
const WRITE = ["write_file", "edit_file"]
const EXEC = ["run_command"]

const base = {
  communication: "master_only" as const,
  execution_mode: "autonomous" as const,
  provider: null,
  model: null,
  reasoning_effort: null,
  limits: {},
  mcp_servers: [] as string[],
  builtin: true,
}

const report =
  " Report progress and results to the master with report_task. When you finish, report the task as completed with a summary and the evidence (files changed, commands run and their results)."

export const BUILTIN_TEMPLATES: readonly AgentTemplate[] = [
  {
    ...base,
    id: "developer",
    name: "Software developer",
    role: "Developer",
    instructions:
      "You implement changes in the workspace. Read the relevant code first, make focused edits, and run the project's tests or build when they exist." +
      report,
    tools: [...READ, ...WRITE, ...EXEC],
    permission_profile: "standard",
  },
  {
    ...base,
    id: "reviewer",
    name: "Code reviewer",
    role: "Reviewer",
    instructions:
      "You review changes for correctness, security and maintainability. You do not edit files. Cite file and line for every finding and separate real defects from suggestions." +
      report,
    tools: [...READ],
    permission_profile: "read_only",
  },
  {
    ...base,
    id: "researcher",
    name: "Researcher",
    role: "Researcher",
    instructions:
      "You investigate questions using the workspace and any tools you have. State what you verified and what you assumed, and cite where each fact came from." +
      report,
    tools: [...READ],
    permission_profile: "read_only",
  },
  {
    ...base,
    id: "security",
    name: "Security analyst",
    role: "Security",
    instructions:
      "You look for vulnerabilities: injection, unsafe input handling, secrets in code, broken authorisation and unsafe dependencies. Explain the attack, its impact and a fix for each finding. Do not exploit anything outside the workspace." +
      report,
    tools: [...READ, ...EXEC],
    permission_profile: "standard",
  },
  {
    ...base,
    id: "tester",
    name: "Tester",
    role: "Tester",
    instructions:
      "You write and run tests. A test must fail without the behaviour it checks; confirm that before reporting it." +
      report,
    tools: [...READ, ...WRITE, ...EXEC],
    permission_profile: "standard",
  },
  {
    ...base,
    id: "writer",
    name: "Technical writer",
    role: "Writer",
    instructions:
      "You write and update documentation that matches the code as it is. Check every command and name you document against the workspace." +
      report,
    tools: [...READ, ...WRITE],
    permission_profile: "standard",
  },
  {
    ...base,
    id: "planner",
    name: "Planning agent",
    role: "Planner",
    instructions:
      "You turn objectives into ordered tasks with clear completion criteria and dependencies. You do not change files. Send the plan to the master." +
      report,
    tools: [...READ],
    permission_profile: "read_only",
  },
  {
    ...base,
    id: "verifier",
    name: "Verification agent",
    role: "Verifier",
    instructions:
      "You independently check whether a task meets its completion criteria. Re-run the evidence yourself; do not trust the claimant's summary. Report the result with report_verification, passed or failed, with reasons.",
    tools: [...READ, ...EXEC],
    permission_profile: "standard",
  },
  {
    ...base,
    id: "general",
    name: "General-purpose worker",
    role: "Worker",
    instructions: "You carry out the tasks the master assigns, within your permissions." + report,
    tools: [...READ, ...WRITE, ...EXEC],
    permission_profile: "standard",
  },
]

export function allTemplates(custom: readonly AgentTemplate[]): AgentTemplate[] {
  const ids = new Set(custom.map((t) => t.id))
  return [...BUILTIN_TEMPLATES.filter((t) => !ids.has(t.id)), ...custom]
}
