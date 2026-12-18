/** Offline deployment preflight. No listener, token handling or conversation control. */
import { prepareOwnedFiles } from "../../integrations/owned-files.js"

export interface ChatGptScaffoldReport {
  ok: boolean
  filesWritten: { path: string; purpose: string }[]
  warnings: string[]
  capabilities: Record<string, string>
}

export const CHATGPT_CAPABILITIES: Record<string, string> = {
  installation: "EXPERIMENTAL configuration preflight and checklist. No HTTP transport is installed.",
  delivery: "PULL ONLY after separate, authenticated deployment. No live connection verified.",
  sessionIdentity: "UNSUPPORTED",
  existingConversationPush: "UNSUPPORTED",
  roleInjection: "UNSUPPORTED",
  lifecycle: "UNSUPPORTED",
  memberIdentity: "Requires a server-side mapping for each authorized principal and project.",
  localBrokerExposure: "FORBIDDEN BY DESIGN",
  crossMachine: "UNSUPPORTED in this scaffold",
}

export const CHATGPT_SCAFFOLD_DIR = "opencomms-chatgpt"
const moduleFile = `${CHATGPT_SCAFFOLD_DIR}/mcp-streamable-server.mjs`
const readmeFile = `${CHATGPT_SCAFFOLD_DIR}/README.md`

const preflight = String.raw`// Local OpenComms deployment preflight. No HTTP server is started.
import { lstatSync, realpathSync } from "node:fs"
import { isIP } from "node:net"
import { isAbsolute, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

function publicUrl(value, variable) {
  let url
  try {
    url = new URL(value)
  } catch {
    throw new Error("Set " + variable + " to the canonical public HTTPS URL.")
  }
  const host = url.hostname.replace(/\.$/, "")
  if ((url.href !== value && url.origin !== value) || url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
    url.href.includes("?") || url.href.includes("#") || !host.includes(".") || host.length > 253 || url.port === "0" ||
    host.split(".").some(part => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part)) ||
    isIP(host) || host.endsWith(".localhost") || host.endsWith(".local")) {
    throw new Error(variable + " must use HTTPS with a public DNS name and no credentials, query or fragment.")
  }
  // OAuth issuer and resource identifiers must retain their exact configured value.
  return value
}

export function assertConfiguration(env = process.env) {
  if (![undefined, "", "0", "false"].includes(env.OPENCOMMS_ALLOW_UNAUTHENTICATED)) {
    throw new Error("Refusing to run unauthenticated.")
  }
  const supplied = env.OPENCOMMS_PROJECT_DIR
  if (!supplied || !isAbsolute(supplied)) throw new Error("Set OPENCOMMS_PROJECT_DIR to the absolute project root.")
  const here = realpathSync(fileURLToPath(new URL("../", import.meta.url)))
  const projectDir = resolve(supplied)
  if (projectDir !== here || !lstatSync(projectDir, {throwIfNoEntry: false})?.isDirectory() ||
    !lstatSync(join(projectDir, ".opencomms"), {throwIfNoEntry: false})?.isDirectory()) {
    throw new Error("Select only the local project containing this scaffold and its .opencomms directory.")
  }
  const resource = publicUrl(env.OPENCOMMS_MCP_RESOURCE, "OPENCOMMS_MCP_RESOURCE")
  const issuer = publicUrl(env.OPENCOMMS_OAUTH_ISSUER, "OPENCOMMS_OAUTH_ISSUER")
  return {
    projectDir,
    metadata: {
      resource,
      authorization_servers: [issuer],
      scopes_supported: ["opencomms:read", "opencomms:pull", "opencomms:send"]
    },
    transport: "not_installed",
    authentication: "unverified"
  }
}

// Use only after verifying the token and binding its subject to this project,
// channel and member. This allowlist performs no authentication.
export function permittedTools(verifiedScopes) {
  if (!Array.isArray(verifiedScopes)) throw new Error("Supply an array of validated scopes.")
  const tools = []
  if (verifiedScopes.includes("opencomms:read")) tools.push("opencomms_status", "opencomms_inbox", "opencomms_history")
  if (verifiedScopes.includes("opencomms:pull")) tools.push("opencomms_pull")
  if (verifiedScopes.includes("opencomms:send")) tools.push("opencomms_send")
  return tools
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    assertConfiguration()
    console.log("Local configuration checked. No server installed. Authentication and communication unverified.")
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
`

const checklist = [
  "# OpenComms for ChatGPT (EXPERIMENTAL)",
  "",
  "This scaffold performs offline checks for a proposed public HTTPS deployment.",
  "It opens no port. You must implement the authenticated MCP service separately.",
  "Conversation delivery is PULL only. There is no access to arbitrary ChatGPT conversations.",
  "",
  "## Local checks",
  "",
  "Set OPENCOMMS_PROJECT_DIR to the absolute project containing this scaffold.",
  "Set OPENCOMMS_MCP_RESOURCE to the canonical HTTPS resource identifier, for example",
  "https://tools.example.org/mcp, and OPENCOMMS_OAUTH_ISSUER to the issuer's HTTPS URL.",
  "Keep credentials outside the project, URLs, and logs. Run `node mcp-streamable-server.mjs` in this directory.",
  "The preflight checks local paths and URL shape. DNS, TLS, credentials and the service remain unverified.",
  "",
  "## Deployment requirements",
  "",
  "1. Use a separate, authenticated Streamable HTTP MCP service. Never expose the local GUI or coordinator,",
  "   and never port-forward OpenComms. A private Secure MCP Tunnel is a separate option where supported.",
  "   This preflight covers public HTTPS only. Check workspace permissions for custom MCP servers and developer mode.",
  "2. Implement OAuth 2.1 + PKCE (S256). Publish protected-resource metadata and authorization server discovery.",
  "   Use the exact resource identifier throughout. Validate issuer, signature or introspection, expiry,",
  "   audience and scopes on every request. Return an OAuth challenge for missing or invalid credentials.",
  "3. Map each authenticated subject to a fixed project, member and allowed channels on the server.",
  "   Never trust identity or filesystem paths supplied by a tool call. Avoid process-wide identity changes.",
  "4. Default to no tools. Apply permittedTools only to scopes from a verified token, then enforce",
  "   the separate project and channel checks. Pull consumes messages. Require explicit permission",
  "   for pull and send. Disable admin tools and process launches. Preserve untrusted peer framing.",
  "5. Test expired tokens, cross-project requests, and missing permissions before connecting.",
  "   Check the discovered tools in ChatGPT and verify a targeted round trip with a distinct reply.",
  "",
  "See [OpenAI authentication](https://developers.openai.com/plugins/build/auth) and",
  "[connection testing](https://developers.openai.com/plugins/deploy/connect-chatgpt).",
  "",
].join("\n")

export function prepareChatGptScaffold(projectDir: string) {
  return prepareOwnedFiles(projectDir, "chatgpt", { [moduleFile]: preflight, [readmeFile]: checklist })
}

export function scaffoldChatGptIntegration(projectDir: string): ChatGptScaffoldReport {
  try {
    const changed = prepareChatGptScaffold(projectDir).install()
    return {
      ok: true,
      filesWritten: changed.map((path) => ({
        path,
        purpose: path === moduleFile ? "Offline deployment checks" : "Deployment checklist",
      })),
      warnings: [
        "Experimental scaffold only. No HTTPS service or OAuth provider is installed.",
        "Use a dedicated project and member mapping per authenticated principal. Never expose the local coordinator.",
      ],
      capabilities: CHATGPT_CAPABILITIES,
    }
  } catch (error) {
    return { ok: false, filesWritten: [], warnings: [(error as Error).message], capabilities: CHATGPT_CAPABILITIES }
  }
}

export function detectChatGptDesktop(): { detected: boolean; version: string | null } {
  return { detected: false, version: null }
}
