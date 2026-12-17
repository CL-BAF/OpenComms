import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, parse, relative, sep } from "node:path"
import { test, type TestContext } from "node:test"
import { hookFromInput } from "../../../src/adapters/claude-code/hooks.js"
import { currentShell } from "../../../src/cli/current-shell.js"
import { inspectProjectDocuments } from "../../../src/core/diagnostics.js"
import { createSessionAsOperator, joinChannel } from "../../../src/core/engine.js"
import { StateStore } from "../../../src/core/store.js"
import { authorizeMember, saveMemberPin } from "../../../src/mcp/identity.js"
import { registerProjectMember } from "../../../src/integrations/member-registration.js"
import { memberTaskAccess } from "../../../src/orchestrator/context.js"

function fixture(t: TestContext) {
  const before = process.cwd()
  const project = mkdtempSync(join(realpathSync.native(tmpdir()), "oc-root-"))
  const values = {
    CLAUDE_CODE_SESSION_ID: "fixture-native",
    CLAUDE_PROJECT_DIR: project,
    OPENCOMMS_MEMBER_ID: "tester",
    CODEX_THREAD_ID: undefined,
    CODEX_SESSION_ID: undefined,
    GEMINI_CLI: undefined,
  }
  for (const [key, value] of Object.entries(values)) {
    const prior = process.env[key]
    t.after(() => {
      if (prior === undefined) delete process.env[key]
      else process.env[key] = prior
    })
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  t.after(() => {
    process.chdir(before)
    rmSync(project, { recursive: true, force: true })
  })
  process.chdir(project)
  const store = new StateStore(project)
  const session_id = values.OPENCOMMS_MEMBER_ID
  const host_session_id = values.CLAUDE_CODE_SESSION_ID
  const state = store.load()
  const route = { worktree: project, project_id: project, channel: "local" }
  const host = "claude-code"
  assert.ok(createSessionAsOperator(state, route).ok)
  assert.ok(
    joinChannel(state, {
      ...route,
      session_id,
      host,
      host_session_id,
      surface: "mcp",
      delivery_mode: "pull",
      role: "Tester",
      role_prompt: "Test a local fixture",
    }).ok,
  )
  store.save(state)
  assert.ok(saveMemberPin(project, session_id, host))
  const channels = [{ id: state.channels.local!.id, name: "local" }]
  const scope = { session_id, host_session_id, channels }
  const roots = [".", ".." + sep + parse(project).base]
  if (process.platform === "win32") roots.push(project.slice(2), project.slice(0, 2) + ".")
  const end = (cwd = project) =>
    hookFromInput({ session_id: host_session_id, cwd, hook_event_name: "SessionEnd" }, host, project)
  return { store, state, scope, host, project, roots, end }
}

test("the caller's cwd and current drive cannot supply a missing channel root", async (t) => {
  const { store, state, scope, host, project, roots, end } = fixture(t)
  for (const worktree of roots) {
    assert.equal(relative(project, worktree), "")
    state.channels.local!.worktree = worktree
    store.save(state)
    const before = readFileSync(store.file)
    assert.equal(inspectProjectDocuments(project)?.state.status, "wrong_project", worktree)
    assert.equal(authorizeMember(state, process.env, host, project).ok, false, worktree)
    assert.equal(memberTaskAccess(scope, state, project).hasAccess, false, worktree)
    const pinFile = join(project, ".opencomms", "pins", scope.session_id + ".json")
    const pinBefore = readFileSync(pinFile)
    const registered = registerProjectMember(project, {
      host,
      memberId: scope.session_id,
      nativeSessionId: scope.host_session_id,
    })
    assert.equal(registered.ok, false)
    if (!registered.ok) assert.match(registered.reason, /worktree/)
    assert.deepEqual(readFileSync(pinFile), pinBefore)
    await end()
    assert.deepEqual(readFileSync(store.file), before)
  }
})

test("a relative host project or hook cwd cannot retire an active session even in that exact directory", async (t) => {
  const { store, project, roots, end, host } = fixture(t)
  const before = readFileSync(store.file)
  for (const supplied of roots) {
    process.env.CLAUDE_PROJECT_DIR = supplied
    assert.equal(currentShell(project, host), null, supplied)
    await end()
    assert.deepEqual(readFileSync(store.file), before)
    process.env.CLAUDE_PROJECT_DIR = project
    await end(supplied)
    assert.deepEqual(readFileSync(store.file), before)
  }
})

test("equivalent fully qualified project names remain valid across diagnostics, MCP, context and hooks", async (t) => {
  const { store, state, scope, host, project, end } = fixture(t)
  const spelling = process.platform === "win32" ? project.toUpperCase().replaceAll("\\", "/") + "/" : project + sep
  state.channels.local!.worktree = spelling
  store.save(state)
  assert.equal(inspectProjectDocuments(project)?.state.status, "ok")
  assert.equal(authorizeMember(state, process.env, host, project).ok, true)
  assert.equal(memberTaskAccess(scope, state, project).hasAccess, true)
  assert.equal(currentShell(project, host)?.native, scope.host_session_id)
  await end(project + sep)
  assert.equal(store.load().channels.local!.members[0]!.stale, true)
})
