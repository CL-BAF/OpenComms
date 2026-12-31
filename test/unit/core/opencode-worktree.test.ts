import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { createChannel, sendMessage } from "../../../src/core/engine.js"
import { StateStore } from "../../../src/core/store.js"
import { OpenCommsPlugin } from "../../../src/plugin.js"

async function fixture(t: TestContext, projectId = "global", root = "/") {
  const dir = mkdtempSync(join(tmpdir(), "oc-native-worktree-"))
  const store = new StateStore(dir)
  const state = store.load()
  const lead = { session_id: "lead", role: "Lead", role_prompt: "fixture", project_id: "gui-local-project" }
  assert.ok(createChannel(state, { ...lead, channel: "team", worktree: dir }).ok)
  assert.ok(createChannel(state, { ...lead, session_id: "second", channel: "other", worktree: join(dir, "other") }).ok)
  store.save(state)
  const prompts: string[] = []
  const row = { projectID: projectId, directory: dir, parentID: undefined as string | undefined }
  const hooks = await OpenCommsPlugin({
    client: {
      session: {
        async get({ path }: { path: { id: string } }) {
          return { data: { id: path.id, ...row } }
        },
        async promptAsync({ path }: { path: { id: string } }) {
          prompts.push(path.id)
          return { response: { status: 204 } }
        },
      },
    },
    project: { id: projectId, worktree: root },
    worktree: root,
    directory: dir,
  } as never)
  const event = (type: string, properties: unknown) => hooks.event!({ event: { type, properties } } as never)
  t.after(async () => {
    await event("server.instance.disposed", { directory: dir })
    rmSync(dir, { recursive: true, force: true })
  })
  async function link(sessionID: string, channel = "team") {
    const result = await hooks.tool!.opencomms_join!.execute({ channel, role: sessionID, role_prompt: "fixture" }, {
      sessionID,
    } as never)
    return JSON.parse(String(result))
  }
  return { dir, store, prompts, hooks, row, event, link }
}

test("two non-Git OpenCode roots join a local channel and receive only targeted idle pushes", async (t) => {
  const { dir, store, prompts, link, event } = await fixture(t)
  const original = store.load().channels.team!
  for (const id of ["Qwen", "Local"]) {
    const result = await link(id)
    assert.equal(result.ok, true, result.message)
  }
  const team = store.load().channels.team!
  assert.equal(team.id, original.id)
  assert.equal(team.worktree, dir)
  assert.equal(team.project_id, "global")
  assert.deepEqual(
    team.members.slice(1).map((m) => [m.host_session_id, m.host, m.delivery_mode]),
    [
      ["Qwen", "opencode", "push"],
      ["Local", "opencode", "push"],
    ],
  )
  const send = (to: string) =>
    store.update((state) => {
      assert.ok(sendMessage(state, { channel: "team", to, content: "idle delivery" }, "lead").ok)
    })
  await event("session.status", { sessionID: "Qwen", status: { type: "busy" } })
  await event("session.idle", { sessionID: "Local" })
  await send("Qwen")
  await delay(650)
  assert.deepEqual(prompts, [])
  await event("session.idle", { sessionID: "Qwen" })
  assert.deepEqual(prompts, ["Qwen"])
  await send("Local")
  for (let i = 0; i < 50 && prompts.length < 2; i++) await delay(100)
  await event("session.idle", { sessionID: "Qwen" })
  assert.deepEqual(prompts, ["Qwen", "Local"])
})

test("non-Git slash channel creation records the verified directory", async (t) => {
  const { hooks, store, dir } = await fixture(t)
  await hooks["command.execute.before"]!(
    {
      command: "OpenComms",
      arguments: "Create Channel=native As=Builder RolePrompt=Hello",
      sessionID: "fresh",
    } as never,
    { parts: [] },
  )
  assert.equal(store.load().channels.native?.worktree, dir)
})

test("the OpenCode global placeholder does not allow another workspace, project or child", async (t) => {
  const { row, link, dir, store } = await fixture(t)
  assert.equal((await link("WrongTree", "other")).ok, false)
  row.directory = join(dir, "other")
  assert.equal((await link("Elsewhere")).ok, false)
  row.directory = dir
  row.projectID = "some-git-project"
  assert.equal((await link("OtherProject")).ok, false)
  row.projectID = "global"
  row.parentID = "parent"
  assert.equal((await link("Child")).ok, false)
  assert.equal(store.load().channels.team!.members.length, 1)
  assert.equal(store.load().channels.other!.members.length, 1)
})

test("OpenCode preserves explicit worktrees even if the session directory matches the channel", async (t) => {
  for (const [id, root] of [
    ["global", join(tmpdir(), "elsewhere")],
    ["git-project", "/"],
  ] as const) {
    const { link } = await fixture(t, id, root)
    assert.equal((await link("WrongTree")).ok, false)
  }
})

test("an ambiguous directory cannot become the scope of a global OpenCode session", async () => {
  await assert.rejects(
    () => OpenCommsPlugin({ project: { id: "global" }, worktree: "/", directory: "relative" } as never),
    /absolute OpenCode project directory/,
  )
})
