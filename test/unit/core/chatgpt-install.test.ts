import { test } from "node:test"
import assert from "node:assert/strict"
import {
  scaffoldChatGptIntegration,
  CHATGPT_CAPABILITIES,
  detectChatGptDesktop,
} from "../../../src/adapters/chatgpt/install.js"
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { pathToFileURL } from "node:url"
import { tmpdir } from "node:os"
import { join } from "node:path"

test("chatgpt capability claims are honest (PULL-only, no push, no identity)", () => {
  assert.match(CHATGPT_CAPABILITIES["delivery"]!, /PULL/i)
  assert.match(CHATGPT_CAPABILITIES["existingConversationPush"]!, /UNSUPPORTED/i)
  assert.match(CHATGPT_CAPABILITIES["sessionIdentity"]!, /UNSUPPORTED/i)
  assert.match(CHATGPT_CAPABILITIES["roleInjection"]!, /UNSUPPORTED/i)
  assert.match(CHATGPT_CAPABILITIES["localBrokerExposure"]!, /FORBIDDEN/i)
})

test("offline preflight rejects a different project, insecure URLs and authentication bypass", async () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-gpt-"))
  try {
    scaffoldChatGptIntegration(dir)
    const serverPath = join(dir, "opencomms-chatgpt", "mcp-streamable-server.mjs")
    assert.ok(existsSync(serverPath), "scaffold file written")
    const src = readFileSync(serverPath, "utf8")
    assert.ok(src.includes("OPENCOMMS_ALLOW_UNAUTHENTICATED"), "unauth guard present")
    assert.ok(src.includes("Refusing to run unauthenticated"), "explicit refusal")
    const mod = await import(pathToFileURL(serverPath).href)
    const env = {
      OPENCOMMS_PROJECT_DIR: dir,
      OPENCOMMS_MCP_RESOURCE: "https://tools.example.org/mcp",
      OPENCOMMS_OAUTH_ISSUER: "https://auth.example.org/oauth",
    }
    const checked = mod.assertConfiguration(env)
    assert.equal(checked.metadata.resource, env.OPENCOMMS_MCP_RESOURCE)
    assert.deepEqual(checked.metadata.authorization_servers, [env.OPENCOMMS_OAUTH_ISSUER])
    const exact = mod.assertConfiguration({ ...env, OPENCOMMS_OAUTH_ISSUER: "https://auth.example.org" })
    assert.deepEqual(exact.metadata.authorization_servers, ["https://auth.example.org"])
    assert.equal(checked.authentication, "unverified")
    assert.equal(checked.transport, "not_installed")
    for (const option of ["1", "true", "yes"]) {
      assert.throws(
        () => mod.assertConfiguration({ ...env, OPENCOMMS_ALLOW_UNAUTHENTICATED: option }),
        /Refusing to run unauthenticated/,
      )
    }
    for (const root of [".", tmpdir()]) {
      assert.throws(() => mod.assertConfiguration({ ...env, OPENCOMMS_PROJECT_DIR: root }), /project/i)
    }
    for (const url of [
      "",
      "http://tools.example.org",
      "https://localhost",
      "https://127.0.0.1",
      "https://[::1]",
      "https://foo.local",
      "https://foo.localhost",
      "https://tools..example.org",
      "https://-tools.example.org",
      "https://tools.example.org:0",
      "https://user:fixture-secret@tools.example.org",
      "https://tools.example.org/mcp?key=fixture-secret",
      "https://tools.example.org/#fragment",
    ]) {
      for (const key of ["OPENCOMMS_MCP_RESOURCE", "OPENCOMMS_OAUTH_ISSUER"]) {
        assert.throws(() => mod.assertConfiguration({ ...env, [key]: url }), /HTTPS/)
      }
    }
    assert.deepEqual(mod.permittedTools([]), [])
    assert.deepEqual(mod.permittedTools(["opencomms:admin", "*"]), [])
    assert.throws(() => mod.permittedTools("opencomms:send"), /array/)
    assert.deepEqual(mod.permittedTools(["opencomms:read"]), [
      "opencomms_status",
      "opencomms_inbox",
      "opencomms_history",
    ])
    assert.deepEqual(mod.permittedTools(["opencomms:pull"]), ["opencomms_pull"])
    assert.deepEqual(mod.permittedTools(["opencomms:send"]), ["opencomms_send"])
    const ok = spawnSync(process.execPath, [serverPath], { env, encoding: "utf8", timeout: 5000 })
    assert.equal(ok.status, 0, ok.stderr)
    assert.match(ok.stdout, /No server installed.*unverified/)
    const invalid = spawnSync(process.execPath, [serverPath], {
      env: { ...env, OPENCOMMS_OAUTH_ISSUER: "https://auth.example.org/?key=fixture-secret" },
      encoding: "utf8",
      timeout: 5000,
    })
    assert.equal(invalid.status, 1)
    assert.match(invalid.stderr, /HTTPS/)
    assert.doesNotMatch(invalid.stderr, /fixture-secret/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("scaffold documents the supported path and the forbidden one", () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-gpt2-"))
  try {
    scaffoldChatGptIntegration(dir)
    const readme = readFileSync(join(dir, "opencomms-chatgpt", "README.md"), "utf8")
    assert.ok(readme.includes("PULL only"), "PULL documented")
    assert.ok(readme.includes("never port-forward"), "local exposure forbidden")
    assert.ok(readme.includes("OAuth 2.1 + PKCE"), "auth requirement documented")
    assert.ok(readme.includes("EXPERIMENTAL"), "honest labeling")
    assert.ok(readme.includes("developer mode"), "supported connection path documented")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("detectChatGptDesktop never scans private app data (returns not-detected)", () => {
  const result = detectChatGptDesktop()
  assert.equal(result.detected, false, "detection must not pretend (no documented API)")
})
