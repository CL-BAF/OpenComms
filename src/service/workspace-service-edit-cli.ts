/**
 * `opencomms service workspace ...` (OC21-A13-T2): the operator's inspection and deliberate edits of the registry on a protected
 * owner that opted in with --registry and whose registry has been released by a reviewed recovery.
 *
 * Every invocation is one process with one new protected operator connection, so a list and the edit that follows it are separate
 * processes. The list is passive: it attaches nothing, commits nothing and cannot displace a pending recovery decision. An edit names the
 * exact registration, its generation, the reviewed revision and (for a directory) the physical identity that was reviewed; the CLI makes
 * the operation id, sends ONE request and never repeats it. A reply that is lost after the request was sent is an unknown outcome. No
 * credential is ever an argument or an output, and no client path is involved: operators see roots, clients never do.
 */
import { randomBytes } from "node:crypto"
import { ServiceError } from "./protocol.js"
import { bad, connect, refusal, type Deps, type Output } from "./workspace-service-cli.js"

const HEX32 = /^[0-9a-f]{32}$/
const CLIENT = /^c-[0-9a-f]{32}$/
const NUMBER = /^\d{1,9}$/
/** The audit view holds at most 100 entries a page; zero and anything above it are refused before a connection is made. */
const AUDIT_LIMIT = /^(?:[1-9]\d?|100)$/

interface Spec {
  /** Flags that take exactly one value, by name and pattern. */
  one: Record<string, RegExp>
  /** A flag that may repeat (distinct values, at most 64). */
  many?: { name: string; pattern: RegExp }
  /** Flags every invocation of the action must carry. */
  need: string[]
  /** The wire operation and the argument each flag becomes. */
  op: string
  args: Record<string, string>
  edit: boolean
}
const TEXT = (max: number) => new RegExp(`^[^\\u0000-\\u001f\\u007f-\\u009f]{1,${max}}$`)
const SPECS: Record<string, Spec> = {
  list: { one: {}, need: [], op: "workspace.list", args: {}, edit: false },
  clients: { one: {}, need: [], op: "workspace.clients", args: {}, edit: false },
  targets: { one: {}, need: [], op: "workspace.targets", args: {}, edit: false },
  assignments: { one: {}, need: [], op: "workspace.assignments", args: {}, edit: false },
  audit: {
    one: { "--limit": AUDIT_LIMIT },
    need: [],
    op: "workspace.audit",
    args: { "--limit": "limit" },
    edit: false,
  },
  resolve: {
    one: { "--root": TEXT(1024) },
    need: ["--root"],
    op: "workspace.resolve",
    args: { "--root": "root" },
    edit: false,
  },
  enroll: {
    one: { "--root": TEXT(1024), "--identity": /^[0-9:]{1,128}$/, "--name": TEXT(80), "--expected-revision": NUMBER },
    need: ["--root", "--identity", "--expected-revision"],
    op: "workspace.enroll",
    args: {
      "--root": "root",
      "--identity": "expected_identity",
      "--name": "name",
      "--expected-revision": "expected_revision",
    },
    edit: true,
  },
  reconcile: {
    one: {
      "--workspace": HEX32,
      "--mode": /^(moved|rebind)$/,
      "--root": TEXT(1024),
      "--identity": /^[0-9:]{1,128}$/,
      "--generation": NUMBER,
      "--expected-revision": NUMBER,
    },
    need: ["--workspace", "--mode", "--identity", "--generation", "--expected-revision"],
    op: "workspace.reconcile",
    args: {
      "--workspace": "workspace_id",
      "--mode": "mode",
      "--root": "root",
      "--identity": "expected_identity",
      "--generation": "expected_generation",
      "--expected-revision": "expected_revision",
    },
    edit: true,
  },
  remove: {
    one: { "--workspace": HEX32, "--generation": NUMBER, "--expected-revision": NUMBER },
    need: ["--workspace", "--generation", "--expected-revision"],
    op: "workspace.remove",
    args: {
      "--workspace": "workspace_id",
      "--generation": "expected_generation",
      "--expected-revision": "expected_revision",
    },
    edit: true,
  },
  grant: {
    one: { "--target": HEX32, "--workspace": HEX32, "--generation": NUMBER, "--expected-revision": NUMBER },
    need: ["--target", "--workspace", "--generation", "--expected-revision"],
    op: "workspace.grant",
    args: {
      "--target": "grant_id",
      "--workspace": "workspace_id",
      "--generation": "expected_generation",
      "--expected-revision": "expected_revision",
    },
    edit: true,
  },
  revoke: {
    one: {
      "--client": CLIENT,
      "--workspace": HEX32,
      "--generation": NUMBER,
      "--grant-generation": NUMBER,
      "--expected-revision": NUMBER,
    },
    need: ["--client", "--workspace", "--generation", "--grant-generation", "--expected-revision"],
    op: "workspace.revoke",
    args: {
      "--client": "client_id",
      "--workspace": "workspace_id",
      "--generation": "expected_generation",
      "--grant-generation": "expected_grant_generation",
      "--expected-revision": "expected_revision",
    },
    edit: true,
  },
  retire: {
    one: { "--expected-revision": NUMBER },
    many: { name: "--client", pattern: CLIENT },
    need: ["--client", "--expected-revision"],
    op: "workspace.retire",
    args: { "--expected-revision": "expected_revision" },
    edit: true,
  },
}
const NUMERIC_ARGS = new Set(["limit", "expected_generation", "expected_grant_generation", "expected_revision"])

interface Parsed {
  action: string
  spec: Spec
  values: Record<string, unknown>
  timeoutMs: number
}
/** One exact grammar per action. A refusal never says what was wrong or repeats what was typed. */
function parse(tokens: string[]): Parsed | Output {
  const invalid = bad(
    "That workspace command is not valid. Nothing was started or changed. See 'opencomms service help'.",
  )
  const [action, ...rest] = tokens
  const spec = action === undefined ? undefined : SPECS[action]
  if (!spec) return invalid
  const values: Record<string, unknown> = {}
  const many: string[] = []
  const seen = new Set<string>()
  let timeout: number | undefined
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!
    const value = rest[i + 1]
    if (token === "--timeout") {
      if (timeout !== undefined || !NUMBER.test(value ?? "")) return invalid
      timeout = Math.min(Math.max(Number(value), 500), 60_000)
      i++
      continue
    }
    if (spec.many && token === spec.many.name) {
      if (value === undefined || !spec.many.pattern.test(value) || many.includes(value) || many.length >= 64)
        return invalid
      many.push(value)
      i++
      continue
    }
    const pattern = spec.one[token]
    if (!pattern || seen.has(token) || value === undefined || !pattern.test(value)) return invalid
    seen.add(token)
    const key = spec.args[token]
    if (key) values[key] = NUMERIC_ARGS.has(key) ? Number(value) : value
    else values[token] = value
    i++
  }
  for (const need of spec.need) if (!seen.has(need) && !(spec.many?.name === need && many.length > 0)) return invalid
  if (spec.many) values["client_ids"] = many
  return { action: action!, spec, values, timeoutMs: timeout ?? 10_000 }
}

/** Workspace-related invocations are validated whole, before anything is stripped or opened (one --json at most, anywhere). */
export function validateWorkspaceInvocation(all: string[]): Output | null {
  const bare = all.filter((token) => token !== "--json")
  if (bare[0] !== "workspace") return null
  const invalid = bad(
    "That workspace command is not valid. Nothing was started or changed. See 'opencomms service help'.",
  )
  if (all.length - bare.length > 1) return invalid
  const parsed = parse(bare.slice(1))
  return "ok" in parsed ? invalid : null
}

export const WORKSPACE_USAGE = [
  "opencomms service workspace list|clients|targets|assignments   # passive operator views (--json), complete and paged internally; no size option",
  "opencomms service workspace audit [--limit 1-100]             # the newest audit entries; --limit belongs to audit only (default 50)",
  "opencomms service workspace resolve --root <path>             # the canonical root and physical identity to review before enrolling",
  "  A client's newest connection is its only current one (an older one ends at its next request); the operator has no such limit. An attach is explicit and never implied by a view.",
  "  targets: current principals that can be granted access (public grant id). saved_attachment is a stored record, not a live connection.",
  "  assignments: every grant by full id, registration, generation and grant generation, expired principals included (principal_current false).",
  "opencomms service workspace enroll --root <canonical-root> --identity <id> --expected-revision <n> [--name <text>]",
  "opencomms service workspace reconcile --workspace <id> --mode moved|rebind --identity <id> --generation <n> --expected-revision <n> [--root <canonical-root>]",
  "opencomms service workspace remove --workspace <id> --generation <n> --expected-revision <n>",
  "opencomms service workspace grant --target <grant_id> --workspace <id> --generation <n> --expected-revision <n>",
  "opencomms service workspace revoke --client <c-id> --workspace <id> --generation <n> --grant-generation <n> --expected-revision <n>",
  "opencomms service workspace retire --client <c-id> [--client <c-id> ...] --expected-revision <n>",
  "  Each edit is ONE request on a new operator connection with an operation id the CLI makes (printed); it is never repeated. Copy the",
  "  revision, ids, generations and identity from a list or resolve. A lost reply is outcome unknown (exit 19). Needs a released registry.",
].join("\n")

export async function runWorkspace(
  tokens: string[],
  json: boolean,
  stream: NodeJS.WritableStream,
  deps: Deps,
): Promise<number> {
  const finish = (out: Output) => {
    deps.print(out, json, stream)
    return deps.exitFor(out)
  }
  const parsed = parse(tokens)
  if ("ok" in parsed) return finish(parsed)
  const { spec, values, timeoutMs, action } = parsed
  let session: Awaited<ReturnType<typeof connect>>
  try {
    session = await connect(timeoutMs)
  } catch (error) {
    return finish(deps.failure(error))
  }
  const { client, facts } = session
  try {
    if (facts.state === "held")
      return finish({
        ok: false,
        code: "held",
        message:
          "The registry is held. Approve its recovery first with 'opencomms service registry recover'. Nothing was changed.",
      })
    const operation = spec.edit ? "op-" + randomBytes(8).toString("hex") : null
    const args = { ...values, ...(operation ? { operation_id: operation } : {}) }
    const PAGED: Record<string, string> = {
      list: "workspaces",
      clients: "clients",
      targets: "targets",
      assignments: "assignments",
    }
    const rowsKey = PAGED[action]
    if (rowsKey) {
      // A passive, paged view: every page is of the same registry revision or the whole view is refused (never a mixed one).
      const size = action === "list" ? 16 : 64
      const rows: unknown[] = []
      let offset = 0
      let revision: unknown
      let total: unknown
      for (let page = 0; page < 80; page++) {
        const reply = (await client.call(
          spec.op,
          { ...args, limit: size, ...(offset > 0 ? { offset, revision } : {}) },
          timeoutMs,
        )) as Record<string, unknown>
        revision ??= reply["revision"]
        total = reply["total"]
        rows.push(...((reply[rowsKey] as unknown[]) ?? []))
        if (typeof reply["next"] !== "number")
          return finish({ ok: true, code: `workspace_${action}`, revision, total, [rowsKey]: rows })
        offset = reply["next"]
      }
      return finish(bad("The view is larger than this command reads. Nothing was changed."))
    }
    let reply: Record<string, unknown>
    try {
      reply = (await client.call(spec.op, args, timeoutMs)) as Record<string, unknown>
    } catch (error) {
      if (error instanceof ServiceError && error.code === "principal_refused") return finish(refusal(error, deps))
      if (!spec.edit) return finish(deps.failure(error))
      if (error instanceof ServiceError && error.detail["reason"] === "uncertain")
        return finish({
          ok: false,
          code: "unavailable",
          outcome: "unknown",
          operation_id: operation,
          message:
            "The owner reports that the write may or may not have taken effect. Run 'opencomms service workspace list' (and 'assignments') to see where it stands; nothing was repeated.",
        })
      // The request was sent and the answer never came: whether it was applied is not known, and it is not repeated.
      return finish({
        ok: false,
        code: "unavailable",
        outcome: "unknown",
        operation_id: operation,
        message:
          "The reply was lost after the request was sent. Whether it was applied is not known, and nothing was repeated. Run 'opencomms service workspace list' to see where it stands.",
      })
    }
    return finish({
      ok: true,
      code: `workspace_${action}`,
      ...(operation ? { operation_id: operation } : {}),
      ...reply,
    })
  } catch (error) {
    return finish(
      error instanceof ServiceError && error.code === "principal_refused" ? refusal(error, deps) : deps.failure(error),
    )
  } finally {
    client.close()
  }
}
