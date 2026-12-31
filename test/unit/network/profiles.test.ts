import assert from "node:assert/strict"
import { test } from "node:test"
import { spawnSync } from "node:child_process"
import { readFileSync, readdirSync } from "node:fs"
import { basename, isAbsolute, join } from "node:path"
import toml from "toml"
import { terminals } from "./process.js"
import { freePort } from "./fixtures.js"
import { literalArgument } from "../../../src/integrations/network-profiles.js"
import { OpenCommsClient } from "../../../src/api.js"

test("host expansion syntax is checked even on platforms that reject the path characters", () => {
  for (const client of ["opencode", "gemini-cli", "stdio"]) {
    for (const part of ["%NAME%", "${NAME}", "${NAME:-default}", "{{name}}", "$(name)", "\u2028", "\u0085"]) {
      assert.equal(literalArgument(client, "/home/local" + part + "/entry"), false)
    }
    assert.equal(literalArgument(client, "/home/Études and costs $12/opencomms"), true)
  }
  for (const part of ["{env:NAME}", "{file:~/example}"])
    assert.equal(literalArgument("opencode", "/home/" + part + "/client"), false)
  for (const part of ["$NAME", "$_user", "$other1"])
    assert.equal(literalArgument("gemini-cli", "/home/cost" + part + "/client"), false)
})

test("an unreadable connection file gives private client guidance without disclosing the path", (t) => {
  const { first, beta, env, run } = terminals(t)
  let file = join(beta, "unavailable-client.json")
  if (process.platform === "win32") {
    first("init", "--name", "network", "--confirm")
    file = first("agents.register", "--agent", "reviewer", "--confirm").file
    // Model a client whose Windows profile cannot use the operator's credential directory.
    env.USERPROFILE = beta
    env.HOME = beta
  }
  const result = run(beta, ["identity.get", "--credential", file], "", 1)
  assert.equal(result.code, "denied")
  assert.match(result.message, /owner and access permissions/)
  assert.ok(!JSON.stringify(result).includes(basename(file)))
  if (process.platform === "win32") assert.match(result.message, /Windows.*user profile/)
  else assert.doesNotMatch(result.message, /Windows/)
})

test("export refuses a client that would replace part of the credential path", (t) => {
  const { first, root, alpha, env, run } = terminals(t)
  env.OPENCOMMS_CONFIG_DIR = join(root, "cost$TEAM")
  first("init", "--name", "network", "--confirm")
  first("agents.register", "--agent", "tester", "--confirm")
  const profile = ["profiles.export", "--agent", "tester", "--client"]
  assert.equal(run(alpha, [...profile, "gemini-cli"], "", 2).code, "invalid")
  const generic = first(...profile, "stdio")
  assert.ok(generic.args.some((part: string) => part.includes("cost$TEAM")))
})

test(
  "exported host fragments actually launch the same credential-bound MCP process with separate arguments",
  { timeout: 90000 },
  async (t) => {
    const { alpha, beta, env, first, second, start, run } = terminals(t)
    first("init", "--name", "network", "--port", String(await freePort()), "--confirm")
    const member = first("agents.register", "--agent", "technical-writer", "--confirm")
    const agent = ["--agent", "technical-writer"]
    const target = ["profiles.export", ...agent, "--client"]
    const status = first("status")
    const secret = JSON.parse(readFileSync(member.file, "utf8")).key
    assert.deepEqual(Object.keys(status.clients).sort(), [
      "aider",
      "api",
      "claude-code",
      "claude-desktop",
      "cline",
      "codex",
      "cursor",
      "gemini-cli",
      "opencode",
      "roo",
      "stdio",
    ])
    assert.equal(run(beta, [...target, "unknown"], "", 2).code, "invalid")
    const node = start(alpha, ["serve", "--confirm", "--json"], "stop\n")
    await node.read()
    const input = [
      {
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "profile", version: "1" } },
      },
      { method: "notifications/initialized" },
      { id: 2, method: "tools/call", params: { name: "opencomms_v1_identity_get", arguments: {} } },
    ]
      .map((request) => JSON.stringify({ jsonrpc: "2.0", ...request }) + "\n")
      .join("")
    const launch = (command: string, args: string[]) => {
      assert.ok(isAbsolute(command))
      assert.ok(isAbsolute(args[0]!))
      assert.ok(args.includes(member.file))
      assert.ok(!args.includes("--project"))
      const child = spawnSync(command, args, {
        encoding: "utf8",
        input,
        cwd: beta,
        env,
        windowsHide: true,
        timeout: 15000,
      })
      assert.ifError(child.error)
      assert.equal(child.status, 0, child.stderr)
      assert.ok(!child.stdout.includes(secret))
      return child.stdout
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line))
    }
    for (const client of Object.keys(status.clients)) {
      const profile = second(...target, client)
      assert.equal(profile.agent, member.agent)
      assert.equal(profile.client, client)
      assert.ok(!JSON.stringify(profile).includes(secret))
      const { content, command, args } = profile
      if (client === "api") {
        assert.equal(command, undefined)
        assert.equal(args, undefined)
        const direct = new OpenCommsClient(JSON.parse(content))
        try {
          assert.equal((await direct.call("identity.get")).agent, member.agent)
        } finally {
          direct.close()
        }
        continue
      }
      if (client === "aider") {
        assert.equal(profile.format, process.platform === "win32" ? "powershell" : "sh")
        assert.ok(content.includes(member.file))
        assert.deepEqual(
          Array.from(String(content).matchAll(/'([^']+)'/g), (x) => x[1]),
          [command, ...args],
        )
        assert.ok(args.includes("messages.inbox"))
        assert.equal(launch(command, args)[0].ok, true)
        continue
      }
      const data = client === "codex" ? toml.parse(content) : JSON.parse(content)
      const entry =
        client === "stdio" ? data : (Object.values(data.mcp_servers ?? data.mcp ?? data.mcpServers)[0] as any)
      if (client === "cline") assert.deepEqual(entry.autoApprove, [])
      if (client === "roo") assert.deepEqual(entry.alwaysAllow, [])
      if (client === "gemini-cli") assert.equal(entry.trust, false)
      const parts = client === "opencode" ? entry.command : [entry.command, ...entry.args]
      assert.deepEqual(parts, [command, ...args])
      const replies = launch(parts[0], parts.slice(1))
      assert.equal(replies.length, 2)
      assert.equal(JSON.parse(replies[1].result.content[0].text).data.agent, member.agent)
    }
    await node.close()
    const changed = first("agents.rotate", ...agent, "--confirm")
    assert.equal(run(beta, [...target, "codex", "--policy", status.policy], "", 1).code, "conflict")
    const updated = second(...target, "codex")
    assert.ok(updated.args.includes(changed.file))
    assert.ok(!updated.args.includes(member.file))
    first("agents.revoke", ...agent, "--confirm")
    assert.equal(run(beta, [...target, "codex"], "", 1).code, "denied")
    assert.deepEqual(readdirSync(alpha), [])
    assert.deepEqual(readdirSync(beta), [])
  },
)
