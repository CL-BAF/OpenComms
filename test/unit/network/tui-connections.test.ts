import assert from "node:assert/strict"
import { test } from "node:test"
import { isAbsolute } from "node:path"
import { spawnSync } from "node:child_process"
import { NETWORK_CLIENTS } from "../../../src/integrations/network-profiles.js"
import { networkProfilePreview } from "../../../src/gui/network-profile.js"
import { readAgentFile } from "../../../src/network/private.js"
import { clipboardProgram } from "../../../src/tui/network-clipboard.js"
import type { TuiController } from "../../../src/tui/controller.js"
import { display, fits, keyboard, press } from "./keyboard.js"

const picker = (model: TuiController) => {
  const modal = model.modal
  assert.equal(modal?.kind, "connections", display(model))
  return modal.picker
}

for (const scoped of [false, true])
  test(
    "operator previews and copies the exact settings for every client " +
      (scoped ? "from a project" : "without a project"),
    async (t) => {
      const { operator, open, project } = keyboard(t)
      const status = await operator.call("node.init", { name: "studio", confirm: true })
      const reg = await operator.call("agents.register", { agent: "review", confirm: true })
      const key = readAgentFile(String(reg.file)).key
      const copied: string[] = []
      const { model } = await open(scoped ? project : null, (b) => ({
        ...b,
        copyConnection: async (content) => {
          copied.push(content)
          return true
        },
      }))
      if (scoped) await press(model, "^n")
      await press(model, "1", "c")
      assert.equal(picker(model).choices.length, Object.keys(NETWORK_CLIENTS).length)
      assert.equal(copied.length, 0)
      const last = picker(model).choices.length - 1
      await press(model, "end")
      assert.equal(picker(model).index, last)
      await press(model, "up", "tab")
      assert.equal(picker(model).index, last - 1)
      await press(model, "home")
      assert.equal(picker(model).index, 0)
      fits(model)
      for (const [client, label] of Object.entries(NETWORK_CLIENTS)) {
        await press(model, "^u", "text:" + label, "return")
        const p = picker(model)
        assert.equal(p.profile?.client, client, display(model))
        assert.equal(p.profile?.agent, "review@" + status.node)
        assert.ok(!p.lines.join(" ").includes(key))
        assert.match(p.lines.join(" "), /Windows.*user profile/)
        assert.doesNotMatch(p.profile.content, /Windows.*user profile/)
        const actual = await operator.call("profiles.export", { client, agent: "review" })
        assert.equal(p.profile.content, actual.content)
        fits(model)
        await press(model, "end")
        assert.match(display(model), /opencomms network profiles\.export/)
        await press(model, "end")
        display(model, 60, 14)
        const scroll = p.scroll
        assert.ok(scroll > 0)
        const count: number = copied.length
        await press(model, { paste: true, character: "c" })
        assert.equal(copied.length, count)
        await press(model, "c")
        assert.match(model.notice, /copied/)
        assert.equal(p.scroll, scroll)
        assert.equal(copied.length, count + 1)
        assert.equal(copied.at(-1), actual.content)
        assert.ok(!copied.at(-1)?.includes(key))
        await press(model, "escape")
      }
      await press(model, "escape")
      assert.equal(model.heading, "Agents")
      assert.equal((await operator.call("node.status")).listening, false)
    },
  )

test("copy rechecks the agent and content and never uses an old profile after rotation", async (t) => {
  const { operator, open } = keyboard(t)
  await operator.call("node.init", { name: "home", confirm: true })
  await operator.call("agents.register", { agent: "alex", confirm: true })
  let attempts = 0,
    changed = false
  const { model } = await open(null, (b) => ({
    ...b,
    copyConnection: async () => {
      attempts++
      return false
    },
    call: async (cmd, args) => {
      const result = await b.call(cmd, args)
      if (!changed || cmd !== "network_profile" || !result.ok) return result
      const data = result.data as { destination: string }
      return { ...result, data: { ...data, destination: data.destination + " (new)" } }
    },
  }))
  await press(model, "1", "c", "text:codex", "return", "c")
  assert.match(model.notice, /Clipboard unavailable/)
  assert.match(display(model, 36, 10), /End.*(export|command)/)
  assert.equal(attempts, 1)
  changed = true
  await press(model, "c")
  assert.match(model.notice, /Settings changed/)
  assert.equal(attempts, 1)
  await operator.call("agents.rotate", { agent: "alex", confirm: true })
  await press(model, "c")
  assert.match(display(model, 36, 10), /Esc.*reopen/i)
  assert.equal(picker(model).profile, undefined)
  assert.equal(attempts, 1)
  await press(model, "escape", "c", "text:codex", "return")
  assert.equal(picker(model).profile?.client, "codex")
})

test("an unverified profile closes the preview with a complete retry hint at 36 columns", async (t) => {
  const { operator, open } = keyboard(t)
  await operator.call("node.init", { name: "studio", confirm: true })
  await operator.call("agents.register", { agent: "lex", confirm: true })
  let malformed = false
  let copies = 0
  const { model } = await open(null, (backend) => ({
    ...backend,
    copyConnection: async () => {
      copies++
      return true
    },
    call: async (cmd, args) => {
      const result = await backend.call(cmd, args)
      return cmd === "network_profile" && malformed && result.ok ? { ...result, data: {} } : result
    },
  }))
  await press(model, "1", "c", "text:codex", "return")
  assert.equal(picker(model).profile?.client, "codex")
  malformed = true
  await press(model, "c")
  assert.equal(copies, 0)
  assert.equal(picker(model).profile, undefined)
  assert.match(display(model, 36, 10), /Unverified\. Esc then C to retry\./)
  malformed = false
  await press(model, "escape", "c", "text:codex", "return")
  assert.equal(picker(model).profile?.client, "codex")
})

test("the shared preview rejects malformed content, masked values, mismatched recipients and endpoints", async (t) => {
  const { open, operator } = keyboard(t)
  await operator.call("node.init", { name: "test", confirm: true })
  await operator.call("agents.register", { agent: "client", confirm: true })
  const { model } = await open()
  const s = model.data.network!.status
  assert.ok(s.initialized)
  const a = s.agents[0]!
  const profile = await operator.call("profiles.export", { agent: a.name, client: "api" })
  const check = new Function("return " + networkProfilePreview.toString())() as typeof networkProfilePreview
  const options = JSON.parse(String(profile.content))
  assert.ok(check(profile, s, a, "api"))
  for (const invalid of [
    { client: "other" },
    { agent: "second@" + s.node },
    { content: "[REDACTED]" },
    { content: "{}" },
    { format: "toml" },
    { content: JSON.stringify({ ...options, endpoint: { host: s.host, port: s.port + 1 } }) },
    { content: JSON.stringify({ ...options, credential: "other" }) },
    { content: JSON.stringify({ ...options, key: "not a setting" }) },
    { destination: "ok\x1b[31m" },
    { content: profile.content + "\x00" },
  ])
    assert.equal(check({ ...profile, ...invalid }, s, a, "api"), null)
})

test("clipboard helpers use a fixed local executable and only stdin for data", () => {
  assert.equal(clipboardProgram("linux", {}), null)
  assert.equal(clipboardProgram("linux", { DISPLAY: "elsewhere:0" }), null)
  for (const platform of ["win32", "darwin", "linux"] as const)
    assert.equal(clipboardProgram(platform, { DISPLAY: ":0", SSH_CONNECTION: "remote" }), null)
  assert.equal(
    clipboardProgram("linux", { XDG_RUNTIME_DIR: "/run/user/1000", WAYLAND_DISPLAY: "wayland-0" })?.command,
    "/usr/bin/wl-copy",
  )
  assert.equal(clipboardProgram("linux", { DISPLAY: ":0" })?.command, "/usr/bin/xclip")
  assert.equal(clipboardProgram("darwin", {})?.command, "/usr/bin/pbcopy")
  if (process.platform !== "win32") return
  const p = clipboardProgram(process.platform, process.env)
  if (!p) return
  assert.ok(isAbsolute(p.command))
  const sample = "α → 한글\n'x' \"Á\""
  // Exercise the production input path without touching the operator's clipboard.
  const script = p.args.at(-1)!
  const echo = script.replace(
    "[System.Windows.Forms.Clipboard]::SetText",
    "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);[Console]::Write",
  )
  assert.doesNotMatch(echo, /Clipboard/)
  const result = spawnSync(p.command, [...p.args.slice(0, -1), echo], {
    env: p.env,
    windowsHide: true,
    encoding: "utf8",
    input: sample,
    timeout: 15000,
  })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, sample)
})
