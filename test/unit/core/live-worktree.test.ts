import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, sep } from "node:path"
import { test, type TestContext } from "node:test"
import { createSessionAsOperator, joinChannel } from "../../../src/core/engine.js"
import { emptyState } from "../../../src/core/store.js"
import type { JoinInput, State } from "../../../src/core/types.js"
import { linkedRoutes } from "../../../src/hosts/opencode/delivery.js"

function fixture(t: TestContext) {
  const parent = mkdtempSync(join(tmpdir(), "oc-live-root-"))
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  const root = realpathSync.native(parent)
  const project = join(root, "ExampleProject")
  const sibling = join(root, "Sibling")
  mkdirSync(project)
  mkdirSync(sibling)
  return { project, sibling, alias: join(root, "exampleproject") }
}

function channel(state: State, worktree: string, name = "review") {
  assert.ok(createSessionAsOperator(state, { channel: name, worktree, project_id: "project" }).ok)
}

function member(worktree: string, channel = "review"): JoinInput {
  return {
    channel,
    worktree,
    project_id: "project",
    session_id: "writer",
    host_session_id: "fixture-thread",
    host: "codex",
    surface: "mcp",
    delivery_mode: "pull",
    role: "Engineer",
    role_prompt: "Review this fixture.",
  }
}

function linked(worktree: string) {
  const state = emptyState()
  channel(state, worktree)
  assert.ok(
    joinChannel(state, {
      ...member(worktree),
      host: "opencode",
      surface: "cli",
      delivery_mode: "push",
      host_session_id: "writer",
    }).ok,
  )
  return (live: string, projectId = "project") => linkedRoutes(state, "writer", { projectId, worktree: live }).length
}

function checkEquivalent(project: string, alias: string) {
  const state = emptyState()
  channel(state, alias)
  channel(state, project, "second")
  assert.ok(joinChannel(state, member(project)).ok)
  assert.equal(state.channels.review?.worktree, alias)
  const changed = joinChannel(state, { ...member(alias, "second"), host_session_id: "different" })
  assert.equal(changed.ok, false)
  assert.match(changed.message, /different endpoint/)
  assert.ok(joinChannel(state, member(project, "second")).ok)
  const routes = linked(project)
  assert.equal(routes(alias), 1)
  assert.equal(routes(alias, "different"), 0)
}

test("joining one or more channels and linked routing accept equivalent absolute separators", (t) => {
  const { project } = fixture(t)
  checkEquivalent(project, project + sep)
  if (process.platform === "win32") checkEquivalent(project, project.replaceAll("\\", "/"))
})

test("case changes require the same directory on a Windows volume", (t) => {
  const { project, alias } = fixture(t)
  const createdDistinct = mkdirSync(alias, { recursive: true }) !== undefined
  if (process.platform === "win32" && !createdDistinct) {
    checkEquivalent(project, alias)
    checkEquivalent(alias, project)
    mkdirSync(join(project, "Source"))
    checkEquivalent(join(project, "Source"), join(alias, "source"))
  } else {
    const state = emptyState()
    channel(state, project)
    assert.equal(joinChannel(state, member(alias)).ok, false)
    assert.equal(linked(project)(alias), 0)
  }
})

test("live routes still require the original project, worktree and endpoint", (t) => {
  const { project, sibling } = fixture(t)
  const state = emptyState()
  channel(state, project)
  channel(state, sibling, "second")
  const routes = linked(project)
  for (const path of [sibling, "ExampleProject", sibling + sep + ".." + sep + "ExampleProject"]) {
    assert.equal(joinChannel(state, member(path)).ok, false)
    assert.equal(routes(path), 0)
  }
  assert.equal(joinChannel(state, { ...member(project + sep), project_id: "other" }).ok, false)
  assert.ok(joinChannel(state, member(project)).ok)
  const before = JSON.stringify(state)
  assert.equal(joinChannel(state, member(sibling, "second")).ok, false)
  assert.equal(JSON.stringify(state), before)
  assert.equal(routes(project), 1)
})

test("a missing directory or regular file cannot establish a case alias for a saved worktree", (t) => {
  const { project, alias } = fixture(t)
  const state = emptyState()
  channel(state, project)
  const routes = linked(project)
  rmSync(project, { recursive: true })
  assert.equal(joinChannel(state, member(alias)).ok, false)
  assert.equal(routes(alias), 0)
  writeFileSync(project, "fixture")
  assert.equal(joinChannel(state, member(alias)).ok, false)
  assert.equal(routes(alias), 0)
})
