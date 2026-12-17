import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { createChannel, joinChannel, newChannelId } from "../../../src/core/engine.js"
import { StateStore } from "../../../src/core/store.js"
import type { State } from "../../../src/core/types.js"
import { openCoordinator } from "../../../src/tui/backend.js"
import { TuiController } from "../../../src/tui/controller.js"
import { render } from "../../../src/tui/screen.js"

const body = "  Check the selected project and report exact results  "

async function local(t: TestContext) {
  const temp = realpathSync.native(tmpdir())
  const root = mkdtempSync(join(temp, "oc-message-draft-"))
  const previous = process.env.OPENCOMMS_CONFIG_DIR
  process.env.OPENCOMMS_CONFIG_DIR = join(root, "config")
  const project = join(root, "Project")
  mkdirSync(project)
  const store = new StateStore(project)
  const member = (id: string) => ({
    project_id: "gui-local-project",
    worktree: project,
    channel: "team",
    role_prompt: "Synthetic membership",
    role: "Reviewer " + id,
    session_id: "member-" + id,
    host: "codex" as const,
    host_session_id: "endpoint-" + id,
    surface: "mcp" as const,
    delivery_mode: "pull" as const,
  })
  await store.update((state) => {
    assert.ok(createChannel(state, member("a")).ok)
    assert.ok(joinChannel(state, member("b")).ok)
  })
  const backend = await openCoordinator(project)
  t.after(async () => {
    await backend.close()
    if (previous === undefined) delete process.env.OPENCOMMS_CONFIG_DIR
    else process.env.OPENCOMMS_CONFIG_DIR = previous
    assert.equal(dirname(realpathSync.native(root)), temp)
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  })
  const model = new TuiController(backend)
  const keys = async (...items: string[]) => {
    for (const key of items) {
      if (key.startsWith("@")) await model.key({ character: key.slice(1) })
      else if (key.startsWith("^")) await model.key({ ctrl: true, name: key.slice(1) })
      else await model.key({ name: key, ...(key.length === 1 ? { character: key } : {}) })
    }
  }
  const screen = () => render(model, 120, 28, false).join("\n")
  const modal = () => model.modal
  const messages = () => Object.values(store.load().messages)
  const confirm = () => keys("@yes", "return")
  const compose = async (broadcast = false) => {
    await keys(...(broadcast ? ["b"] : ["m", "tab"]), "@" + body, "^s")
    assert.equal(modal()?.kind, "confirm", screen())
  }
  const rejected = async (broadcast = false) => {
    await compose(broadcast)
    await store.update((s) => {
      s.channels.team!.members[0]!.role_prompt = "Changed instructions"
    })
    await confirm()
    assert.match(screen(), /Message not queued/)
    assert.match(screen(), /roster changed/)
    assert.equal(messages().length, 0)
  }
  await keys("3")
  return { store, root, backend, model, keys, screen, modal, messages, confirm, compose, rejected, member }
}

test("a declined direct message keeps only its body and requires a fresh recipient, endpoint review and confirmation", async (t) => {
  const { store, model, rejected, keys, modal, screen, messages, confirm } = await local(t)
  await rejected()
  const info = modal()
  assert.ok(info?.kind === "info" && info.recover)
  assert.equal(info.recover.content, body)
  assert.doesNotMatch(JSON.stringify(info.recover), /member-a|endpoint-a|reply_to|expected_roster/)
  await model.key({ name: "e", character: "e", paste: true })
  assert.equal(modal(), info)
  await store.update((s) => {
    s.channels.team!.members[0]!.host_session_id = "updated-host-session"
  })
  await keys("e")
  const edit = modal()
  assert.ok(edit?.kind === "form")
  assert.deepEqual(edit.values, ["", body])
  await keys("^s")
  assert.match(screen(), /required/)
  await keys("right", "^s")
  assert.match(screen(), /updated-host-session/)
  assert.equal(messages().length, 0)
  await confirm()
  assert.equal(model.error, false, model.notice)
  assert.deepEqual(
    messages().map((m) => [m.recipient_session_id, m.content]),
    [["member-a", body]],
  )
  await keys("m")
  assert.doesNotMatch(screen(), new RegExp(body))
})

test("broadcasts require affirmative audience selection after refusal and reject another roster change", async (t) => {
  const { store, member, rejected, keys, screen, messages, confirm, modal } = await local(t)
  await rejected(true)
  await keys("e", "^s")
  assert.match(screen(), /Check audience is required/)
  await keys("right", "^s")
  await store.update((s) => {
    assert.ok(joinChannel(s, member("c")).ok)
  })
  await confirm()
  assert.equal(messages().length, 0)
  assert.match(screen(), /Message not queued/)
  await keys("e", "right", "^s")
  const selection = modal()
  assert.ok(selection?.kind === "confirm")
  assert.deepEqual(selection.args.expected_recipients, ["member-a", "member-b", "member-c"])
  assert.match(screen(), /endpoint-c/)
  await confirm()
  assert.equal(messages().length, 3)
  assert.ok(messages().every((m) => m.content === body))
})

test("a paused channel holds its refused body in memory until a fresh audience is available", async (t) => {
  const { store, compose, confirm, keys, modal, screen, messages } = await local(t)
  await compose()
  await store.update((state) => {
    state.channels.team!.paused = true
  })
  await confirm()
  assert.match(screen(), /Message not queued/)
  await keys("e")
  assert.match(screen(), /No current recipient/)
  assert.doesNotMatch(screen(), new RegExp(body.trim()))
  await store.update((state) => {
    state.channels.team!.paused = false
  })
  await keys("e")
  const edit = modal()
  assert.ok(edit?.kind === "form")
  assert.deepEqual(edit.values, ["", body])
  assert.equal(messages().length, 0)
})

test("redaction markers and credential-like text never reach confirmation or a recovery draft", async (t) => {
  const { model, keys, modal, screen, messages } = await local(t)
  await keys("m", "tab")
  for (const value of ["token=fixture-secret", "prefix [REDACTED] suffix"]) {
    await keys("@" + value, "^s")
    const edit = modal()
    assert.ok(edit?.kind === "form")
    assert.equal(edit.values[1], "")
    assert.match(model.notice, /Message cleared/)
    assert.equal(screen().includes(value), false)
    assert.equal(JSON.stringify(edit).includes(value), false)
  }
  assert.equal(messages().length, 0)
})

test("returning from confirmation clears reply routing and permits only an explicit fresh message", async (t) => {
  const { compose, keys, screen, confirm, messages, modal } = await local(t)
  await compose()
  await confirm()
  await keys("h", "y", "tab", "@A new question", "^s")
  assert.match(screen(), /Reply to/)
  await keys("^e")
  const draft = modal()
  assert.ok(draft?.kind === "form")
  assert.deepEqual(draft.values, ["", "A new question"])
  assert.match(screen(), /reply link was cleared/)
  await keys("right", "right", "tab", "@ for B", "^s")
  assert.equal(messages().length, 1)
  await confirm()
  const next = messages()[1]!
  assert.equal(next.recipient_session_id, "member-b")
  assert.equal(next.content, "A new question for B")
  assert.equal(next.reply_to, null)
})

test("closing a refusal or losing the project epoch or channel identity discards the body", async (t) => {
  for (const reason of ["close", "replace", "switch"] as const) {
    await t.test(reason, async (t) => {
      const { rejected, root, store, backend, keys, screen, modal, messages } = await local(t)
      await rejected()
      if (reason === "close") await keys("escape", "m")
      else {
        if (reason === "replace")
          await store.update((s) => {
            s.channels.team!.id = newChannelId()
          })
        else {
          const second = join(root, "Other")
          mkdirSync(second)
          assert.ok((await backend.call("workspace_select", { path: second })).ok)
        }
        await keys("e")
        assert.match(screen(), /Message discarded/)
      }
      assert.doesNotMatch(JSON.stringify(modal()), new RegExp(body))
      assert.equal(messages().length, 0)
    })
  }
})

test("a post-commit exception and an incomplete success receipt never produce an editable retry", async (t) => {
  for (const failure of ["exception", "receipt", "extra-recipient", "disconnection"]) {
    await t.test(failure, async (t) => {
      const { backend, compose, confirm, screen, keys, messages, modal } = await local(t)
      await compose()
      if (failure === "exception") {
        const save = StateStore.prototype.save
        t.mock.method(StateStore.prototype, "save", function (this: StateStore, state: State) {
          save.call(this, state)
          if (Object.keys(state.messages).length) throw new Error("Local fault after publication")
        })
      } else {
        const call = backend.call
        let disconnected = false
        backend.call = async (cmd, args) => {
          if (disconnected) throw new Error("Cannot refresh after losing the connection")
          const reply = await call(cmd, args)
          if (cmd !== "message_send") return reply
          assert.ok(reply.ok && reply.data && typeof reply.data === "object")
          if (failure === "disconnection") {
            disconnected = true
            throw new Error("Lost queue receipt")
          }
          const data = failure === "receipt" ? undefined : { ...reply.data, recipients: ["member-a", null] }
          return { ...reply, data }
        }
      }
      await confirm()
      assert.match(screen(), /Message outcome unknown/)
      assert.doesNotMatch(JSON.stringify(modal()), new RegExp(body))
      await keys("e", "^e", "escape", "m")
      assert.doesNotMatch(screen(), new RegExp(body))
      assert.equal(messages().length, 1)
    })
  }
})
