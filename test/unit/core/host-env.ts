/** A contributor's own Claude Code, Codex or Gemini session exports identity
 * variables. Hook and MCP tests assert exact identities, so remove them from
 * the test process, and from every child it spawns, before any test runs.
 * Node's test runner gives each test file its own process. */
export const HOST_IDENTITY_ENV = [
  "CLAUDECODE",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_PROJECT_DIR",
  "CODEX_THREAD_ID",
  "CODEX_SESSION_ID",
  "GEMINI_CLI",
  "OPENCOMMS_MEMBER_ID",
] as const

export function scrubHostIdentityEnv(): void {
  for (const key of HOST_IDENTITY_ENV) delete process.env[key]
}
