/** Operator browsing through the real in-process bridge. No provider processes. */
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { createChannel, sendOperatorMessage } from "../../../src/core/engine.js"
import { StateStore } from "../../../src/core/store.js"
import { integrationAction } from "../../../src/gui/integrations.js"
import { registerProjectMember } from "../../../src/integrations/member-registration.js"
import { updateIntegrationMarker } from "../../../src/integrations/versioning.js"
import { appendContext } from "../../../src/orchestrator/context.js"
import { OrchestratorStore } from "../../../src/orchestrator/state.js"
import { openCoordinator } from "../../../src/tui/backend.js"
import { TuiController } from "../../../src/tui/controller.js"
import { entries } from "../../../src/tui/data.js"
import { buildRows } from "../../../src/tui/rows.js"
import { render } from "../../../src/tui/screen.js"
import { VERSION } from "../../../src/version.js"

async function fixture(t: TestContext) {
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), "oc-insp-")))
  const old = process.env.OPENCOMMS_CONFIG_DIR
  process.env.OPENCOMMS_CONFIG_DIR = join(project, "prefs")
  const backend = await openCoordinator(project)
  t.after(async () => {
    await backend.close()
    if (old === undefined) delete process.env.OPENCOMMS_CONFIG_DIR
    else process.env.OPENCOMMS_CONFIG_DIR = old
    rmSync(project, { recursive: true, force: true, maxRetries: 4 })
  })
  const store = new StateStore(project)
  const model = new TuiController(backend)
  const press = async (...keys: string[]) => {
    for (const name of keys)
      await model.key(
        name.startsWith("@")
          ? { character: name.slice(1), paste: true }
          : { name, character: name.length === 1 ? name : undefined },
      )
  }
  const frame = () => render(model, 82, 24, false).join("\n")
  return { project, store, backend, model, press, frame }
}

function seedMessages(store: StateStore, count: number, body: string) {
  const state = store.load()
  const created = createChannel(state, {
    channel: "design",
    session_id: "reviewer",
    role: "Reviewer",
    role_prompt: "Fixture",
    host: "codex",
    surface: "mcp",
    delivery_mode: "pull",
    project_id: "fixture",
    worktree: store.projectDir,
    rate_limit: 1000,
  })
  assert.ok(created.ok, created.message)
  for (let i = 0; i < count; i++) {
    const sent = sendOperatorMessage(state, { channel: "design", to: "reviewer", content: body + i })
    assert.ok(sent.ok, sent.message)
  }
  store.save(state)
}

for (const archive of [false, true]) {
  test(`TUI pages through ${archive ? "archived" : "live"} history and starts a new search on the latest page`, async (t) => {
    const { store, backend, model, press, frame } = await fixture(t)
    seedMessages(store, 510, "entry-")
    if (archive) {
      const saved = await backend.call("session_save", { name: "design", summary: "Read only" })
      assert.ok(saved.ok, saved.message)
    }
    await press("3", "h")
    assert.equal(model.rows.length, 500)
    assert.equal(model.row?.value.content, "entry-509")
    assert.match(frame(), /510 matches/)
    const first = model.rows.map((r) => r.id)
    await press("[")
    assert.deepEqual(
      model.rows.map((r) => r.value.content),
      Array.from({ length: 10 }, (_, i) => "entry-" + (9 - i)),
    )
    assert.equal(new Set([...first, ...model.rows.map((r) => r.id)]).size, 510)
    assert.match(frame(), /page 2/)
    assert.equal(
      model.palette.some((action) => action.command === "message_send"),
      !archive,
    )
    await press("]")
    assert.deepEqual(
      model.rows.map((r) => r.id),
      first,
    )
    await press("[", "/", "@entry-509", "return")
    assert.equal(model.rows.length, 1)
    assert.equal(model.row?.value.content, "entry-509")
    assert.equal(
      model.palette.some((a) => a.key === "]"),
      false,
    )
    await press("escape", "[", "l")
    assert.deepEqual(
      model.rows.map((r) => r.id),
      first,
    )
  })
}

test("TUI can reach an older context page without guessing a search term", async (t) => {
  const { project, store, model, press, frame } = await fixture(t)
  const journal = new OrchestratorStore(project, store)
  const state = journal.load()
  for (let i = 0; i < 77; i++) {
    const saved = appendContext(state, {
      kind: "finding",
      status: "verified",
      title: "Note " + i,
      body: i === 76 ? "Generated release summary" : "Generated",
      // A search term can also occur in another field, including a generated
      // context ID. Make the overlap deterministic rather than relying on luck.
      references: [i === 0 ? "test/run-76" : "test"],
    })
    assert.ok(saved.ok, saved.message)
  }
  journal.save(state)
  await press("6")
  assert.equal(model.row?.title, "Note 76")
  assert.match(frame(), /77 matches/)
  await press("[", "end")
  assert.equal(model.row?.title, "Note 0")
  await press("/", "@Note 76", "return")
  assert.equal(model.rows[0]?.title, "Note 76")
  assert.equal(model.row?.title, "Note 0", "keep a matching selection when the new page includes it")
  await press("escape", "/", "@Note release summary", "return")
  assert.deepEqual(
    model.rows.map((row) => row.title),
    ["Note 76"],
  )
  assert.equal(model.row?.title, "Note 76")
  assert.equal(
    model.palette.some((a) => a.key === "]"),
    false,
  )
})

test("a pruned message cursor clears the stale page and still allows recovery to the latest page", async (t) => {
  const { store, model, press } = await fixture(t)
  // The byte budget is reached long before the item limit.
  seedMessages(store, 10, "x".repeat(95000))
  await press("3", "h")
  assert.ok(model.rows.length < 10)
  const cursor = model.rows.at(-1)!.id
  await press("[")
  assert.ok(model.rows.length)
  await store.withLock(() => {
    const latest = store.load()
    delete latest.messages[cursor]
    latest.queues.reviewer = latest.queues.reviewer!.filter((id) => id !== cursor)
    store.save(latest)
  })
  await press("r")
  assert.equal(model.rows.length, 0)
  assert.match(model.notice, /cursor/i)
  assert.equal(
    model.palette.some((a) => a.command === "message_send"),
    false,
  )
  await press("l")
  assert.equal(model.data.messages_list?.total, 9)
  assert.ok(model.rows.length)
  assert.equal(model.notice, "")
})

test("TUI includes managed and manual verification guides without project-file actions", async (t) => {
  const { model, press } = await fixture(t)
  await press("7")
  const connectors = entries(model.data.integrations_overview?.connectors)
  assert.ok(connectors.some((c) => c.mode === "profile"))
  assert.ok(connectors.some((c) => c.mode === "managed"))
  assert.deepEqual(new Set(model.rows.map((r) => r.id)), new Set(connectors.map((c) => c.id)))
  for (const connector of connectors) {
    model.index = model.rows.findIndex((row) => row.id === connector.id)
    const detail = model.details.join("\n")
    for (const label of [
      "Configuration detected",
      "Configuration validated",
      "Runtime",
      "Authentication",
      "Model round trip",
      "Operations verified",
      "Trust",
      "Supported",
      "Verified here",
    ]) {
      assert.ok(detail.includes(label), label + " missing from " + connector.id)
    }
    if (connector.mode === "managed" || connector.mode === "profile")
      assert.equal(
        model.palette.some((a) => a.command === "integration_action"),
        false,
      )
    if (connector.id === "codex-managed") assert.match(detail, /Runtime · unknown/)
    if (connector.id === "codex") assert.ok(model.palette.some((a) => a.title === "Install Codex"))
  }
})

test("TUI offers repair for a lost plugin and waits for confirmation before restoring it", async (t) => {
  const { project, model, press } = await fixture(t)
  const file = join(project, ".opencode", "plugins", "plugin.js")
  updateIntegrationMarker(project, "opencode", { version: VERSION })
  await press("7")
  model.index = model.rows.findIndex((row) => row.id === "opencode")
  const offered = (title: string) => model.palette.some((action) => action.title === title)
  assert.ok(offered("Repair OpenCode"))
  assert.equal(offered("Install OpenCode"), false)
  const repair = () => press("a", "@Repair OpenCode", "return")
  await repair()
  await press("escape")
  assert.equal(existsSync(file), false)
  await repair()
  assert.equal(existsSync(file), false)
  await press("@yes", "return")
  assert.equal(existsSync(file), false, "pasted text cannot confirm a project write")
  await press("y", "e", "s", "return")
  assert.ok(existsSync(file))
  assert.ok(offered("Verify OpenCode"))
  assert.equal(offered("Repair OpenCode"), false)
})

test("TUI explains binding a linked session and withdraws the command if project files need repair", async (t) => {
  const { project, model, press } = await fixture(t)
  const host = "codex"
  assert.ok((await integrationAction(project, host, "install")).ok)
  const guide = async () => {
    await press("7")
    model.index = model.rows.findIndex((row) => row.id === host)
    await press("return")
    return model.details.join("\n")
  }
  const pending = await guide()
  assert.equal(pending.match(/opencomms install-member --host codex/g)?.length, 1)
  assert.match(pending, /--bind-current/)
  assert.match(pending, /CODEX_THREAD_ID/)
  assert.doesNotMatch(pending, /CLAUDE_CODE_SESSION_ID|member env placeholder/)
  const pin = registerProjectMember(project, { host, memberId: "fixture" })
  assert.ok(pin.ok)
  assert.equal(pin.binding, "unbound")
  const registered = await guide()
  assert.match(registered, /same member ID and add --bind-current/)
  assert.match(registered, /Never guess an ID/)
  assert.match(registered, /Runtime · unknown/)
  assert.match(registered, /Authentication · unknown/)
  assert.equal(registered.includes(pin.pinFile), false)
  assert.ok((await integrationAction(project, "claude-code", "install")).ok)
  writeFileSync(join(project, ".opencomms", "opencomms-mcp.mjs"), "local change")
  await press("7")
  model.index = model.rows.findIndex((row) => row.id === "claude-code")
  const damaged = model.details.join("\n")
  assert.match(damaged, /opencomms doctor/)
  assert.doesNotMatch(damaged, /install-member|--bind-current/)
})

test("TUI separates independently reported runtime, authentication and model outcomes", async (t) => {
  const { model, project } = await fixture(t)
  const data = {
    issues: [],
    integrations_overview: {
      connectors: [
        {
          id: "fixture-managed",
          name: "Example",
          mode: "managed",
          stages: {
            runtime_reachable: true,
            authentication_verified: false,
            model_communication_verified: null,
            capabilities_verified: true,
          },
          supported_capabilities: ["list", "start"],
          verified_capabilities: ["list"],
        },
      ],
    },
  }
  const detail =
    buildRows({ view: "Integrations", search: "" }, data, model.prefs, project)[0]?.details({}).join("\n") ?? ""
  assert.match(detail, /Runtime · reachable/)
  assert.match(detail, /Authentication · failed/)
  assert.match(detail, /Model round trip · unknown/)
  assert.match(detail, /Supported · list, start/)
  assert.match(detail, /Verified here · list\n/)
})
