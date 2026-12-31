#!/usr/bin/env node
/** Guided setup of an existing session. The real console supplies the commands, and the real CLI runs exactly what was
 * copied in a disposable project with synthetic host identities. No host, provider or Codex queue is started.
 * Usage: node scripts/test-browser-session-setup.mjs [dist directory] [--invoke] */
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

const native = process.argv.includes("--invoke")
const dist = resolve(process.argv.slice(2).find((arg) => arg !== "--invoke") || join(import.meta.dirname, "../dist"))
const load = (name) => import(pathToFileURL(join(dist, name + ".js")).href)
const { chromium } = await (process.env.OPENCOMMS_PLAYWRIGHT_PATH
  ? import(pathToFileURL(process.env.OPENCOMMS_PLAYWRIGHT_PATH).href)
  : import("playwright"))
const scratch = resolve(import.meta.dirname, "../test/output")
const evidence = resolve(import.meta.dirname, "../.verification", native ? "invoke" : "")
mkdirSync(scratch, { recursive: true })
mkdirSync(evidence, { recursive: true })
const root = mkdtempSync(join(scratch, "oc-setup-"))
const project = join(root, "project with spaces")
mkdirSync(project)
process.env.OPENCOMMS_CONFIG_DIR = join(root, "config")

const clean = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !/^(CLAUDE|CODEX|GEMINI|OPENCOMMS_(?!CONFIG_DIR))/.test(key)),
)
const words = (command) => [...command.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2])
const cliArgs = (command) => {
  const [program, ...args] = words(command)
  assert.equal(program, "opencomms")
  return [join(dist, "cli/main.js"), ...args]
}
const run = (command, identity) => {
  const result = spawnSync(process.execPath, cliArgs(command), {
    cwd: project,
    env: { ...clean, ...identity },
    encoding: "utf8",
    windowsHide: true,
    timeout: 30_000,
  })
  assert.equal(result.status, 0, command + "\n" + result.stdout + result.stderr)
  return result.stdout
}

const { startGuiServer } = await load("gui/server")
const server = await startGuiServer({ projectDir: project, hostname: "127.0.0.1", port: 0 })
const origin = "http://127.0.0.1:" + server.port
const browser = await chromium.launch({ channel: process.env.OPENCOMMS_BROWSER_CHANNEL || "chrome", headless: true })
const errors = []
let watch
try {
  for (const name of ["review", "other"]) {
    const created = await server.bridgeDeps().guiWrites.sessionCreate({ name })
    assert.equal(created.ok, true, created.message)
  }
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" })
  page.setDefaultTimeout(10_000)
  page.on("pageerror", (e) => errors.push(e.message))
  await page.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  )
  await page.addInitScript(() => {
    // Keep the real event stream. A test can hold later chunks so a second
    // server notification cannot accidentally repair a missed refresh.
    const request = window.fetch
    window.fetch = async (...args) => {
      const response = await request(...args)
      if (args[0] !== "/api/events" || !response.body) return response
      const stream = response.body.pipeThrough(
        new TransformStream({
          async transform(chunk, target) {
            if (window.eventGate) await window.eventGate
            target.enqueue(chunk)
          },
        }),
      )
      window.hasEventStream = true
      return new Response(stream, response)
    }
    window.copied = []
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async (text) => void window.copied.push(text) },
    })
  })
  if (native) {
    const { dispatchBridgeCommand } = await load("orchestrator/bridge")
    const { randomUUID } = await import("node:crypto")
    await page.exposeFunction("__invokeFixture", async (cmd, args) => {
      const id = randomUUID()
      const reply = await dispatchBridgeCommand(server.bridgeDeps(), { cmd, args, id })
      return { ...reply, id, request_id: id, operation: cmd }
    })
    await page.addInitScript(() => {
      window.__TAURI__ = {
        core: {
          invoke: (name, payload) =>
            window.__invokeFixture(name === "orchestrator_invoke" ? payload.cmd : name, payload?.args || {}),
        },
      }
    })
  }
  await page.goto(native ? origin : origin + "/#ticket=" + server.issueTicket())
  await page.locator('[data-nav="sessions"]').click()
  await page.locator('[data-open="review"]').click()
  const connectSession = async (width) => {
    await page.setViewportSize({ width, height: 750 })
    await page.locator("#connectSession").click()
    assert.ok(
      await page.locator("#hostSel").evaluate((el) => {
        const rect = el.getBoundingClientRect()
        return document.activeElement === el && rect.top > 44 && rect.bottom < innerHeight
      }),
      "host selection visible and focused at " + width,
    )
  }
  await connectSession(320)
  await connectSession(1280)

  const step = (id) => page.locator(`[data-join-step="${id}"]`)
  const copy = (id) => page.locator(`[data-join-copy="${id}"]`)
  const issue = page.locator("#joinIssue")
  const member = page.getByLabel("Member ID")
  const role = page.getByLabel("Role", { exact: true })
  const instructions = page.getByLabel("Role instructions")
  const steps = () => page.locator("[data-join-step]").evaluateAll((rows) => rows.map((row) => row.dataset.joinStep))
  const lastCopied = () => page.evaluate(() => window.copied.at(-1))
  const isOpen = (id) => step(id).evaluate((el) => el.querySelector("details")?.open ?? null)
  const copyCount = () => page.evaluate(() => window.copied.length)
  const clickCopy = async (button) => {
    const count = await copyCount()
    await button.click()
    await page.waitForFunction((n) => window.copied.length > n, count)
    assert.equal(await copyCount(), count + 1)
  }
  const copied = async (id) => {
    if ((await isOpen(id)) === false) await step(id).locator("summary").click()
    await clickCopy(copy(id))
    return await lastCopied()
  }
  const prompt = page.locator("#joinPrompt")
  const openSteps = () =>
    page
      .locator("[data-join-step]")
      .evaluateAll((rows) =>
        rows.filter((row) => row.querySelector("details")?.open).map((row) => row.dataset.joinStep),
      )
  const refresh = () => page.evaluate(() => refreshCurrent(true))

  // One step hosts keep their existing instruction, and an incomplete command cannot be copied.
  await page.locator("#joinCommand").filter({ hasText: "/OpenComms Join" }).waitFor()
  assert.deepEqual(await steps(), ["join"])
  assert.equal(await member.isVisible(), false)
  assert.equal(await copy("join").isDisabled(), true)
  assert.match(await step("join").innerText(), /Enter a role and instructions first/)
  assert.equal(await prompt.isVisible(), false, "A host with one step has no session prompt")
  await role.fill("Code Reviewer")
  await instructions.fill("Review changes")
  await page.locator("#joinCommand").filter({ hasText: 'As="Code Reviewer" RolePrompt="Review changes"' }).waitFor()
  assert.equal(await copied("join"), '/OpenComms Join Channel=review As="Code Reviewer" RolePrompt="Review changes"')

  // Claude Code: the full path, with nothing unsafe copyable.
  await page.locator("#hostSel").selectOption("claude-code")
  await step("receive").waitFor()
  assert.deepEqual(await steps(), ["register", "join", "receive", "confirm"])
  assert.deepEqual(await openSteps(), ["register"], "Only the next step is open")
  assert.equal(await copy("register").isDisabled(), true)
  assert.equal(await prompt.isDisabled(), true)
  assert.equal(await page.locator("#joinPromptNote").innerText(), "Enter a member ID first.")
  await role.fill("$(calc)")
  assert.equal(await copy("join").isDisabled(), true, "A command cannot be copied while its role is being checked")
  await issue.filter({ hasText: "Role: Use 1 to 32 letters" }).waitFor()
  assert.match(await page.locator("#joinCommand").textContent(), /--role "<role>"/)
  await instructions.fill('Run "$(calc)"')
  await issue.filter({ hasText: "safe to paste" }).waitFor()
  assert.doesNotMatch(await page.locator("#joinSteps").textContent(), /calc/)
  await member.fill("bad id")
  await issue.filter({ hasText: "Member ID: use letters" }).waitFor()
  for (const reserved of ["operator", "Operator-node_a", "constructor", "prototype"]) {
    await member.fill(reserved)
    assert.match(await issue.innerText(), /Reserved names such as operator are refused/, reserved)
    assert.equal(await copy("register").isDisabled(), true, reserved)
  }
  await member.fill("setup-claude")
  await instructions.fill("Review changes, and don't merge.")
  await role.fill("Reviewer")
  await page.locator('[data-join-copy="join"]:not([disabled])').waitFor({ state: "attached" })
  assert.equal(await issue.innerText(), "")

  const previousRefresh = await page.evaluate(() => {
    const old = prefs.refresh
    prefs.refresh = false
    return old
  })
  // Pasting overlong values must never silently select a valid prefix.
  for (const [input, max, normal] of [
    [member, 64, "setup-claude"],
    [role, 32, "Reviewer"],
    [instructions, 2000, "Review changes, and don't merge."],
  ]) {
    const paste = "x".repeat(max + 1)
    await input.fill(paste)
    assert.equal((await input.inputValue()).length, paste.length, "pasted length " + paste.length)
    assert.equal(await prompt.isDisabled(), true)
    await issue.filter({ hasText: /characters|limit/ }).waitFor()
    await input.fill(normal)
    await page.locator("#joinPrompt:enabled").waitFor()
  }
  // The operator can pause a channel in another window while this view stays open.
  const pause = async (paused) =>
    page.evaluate(async (paused) => {
      const endpoint = "/api/sessions/review"
      const state = (await api(endpoint + "/members?channel_id=" + selectedChannelId)).data
      return (
        await postJson(endpoint + (paused ? "/pause" : "/unpause"), {
          channel_id: state.id,
          expected_lifecycle: "active",
          expected_roster: state.roster_revision,
        })
      ).ok
    }, paused)
  const before = await copyCount()
  assert.ok(await pause(true))
  await prompt.click()
  await issue.filter({ hasText: /paused|changed/ }).waitFor()
  assert.equal(await copyCount(), before)
  assert.ok(await pause(false))
  await refresh()
  await page.locator("#joinPrompt:enabled").waitFor()
  // Delay just the roster read. Editing while it is pending must cancel the old copy.
  const holdRoster = () =>
    page.evaluate(() => {
      const real = api
      window.holding = false
      api = async (path, options) => {
        if (!path.startsWith("/api/sessions/review/members?channel_id=")) return real(path, options)
        api = real
        const result = await real(path, options)
        await new Promise((resolve) => {
          window.releaseRead = resolve
          window.holding = true
        })
        return result
      }
    })
  await holdRoster()
  await prompt.click()
  await page.waitForFunction(() => window.holding)
  await instructions.fill("A revised scope")
  await page.evaluate(() => window.releaseRead())
  await page.locator("#joinPrompt:enabled").waitFor()
  assert.equal(await copyCount(), before)
  await clickCopy(prompt)
  assert.match(await lastCopied(), /A revised scope/)

  // A timer firing while the operator copies must not discard a valid click.
  // The same roster check is still required for every copy in either order.
  const afterEdit = await lastCopied()
  const countAfterEdit = await copyCount()
  await holdRoster()
  await prompt.click()
  await page.waitForFunction(() => window.holding)
  await page.evaluate(async () => {
    prefs.refresh = true
    try {
      await refreshCurrent()
    } finally {
      prefs.refresh = false
      window.releaseRead()
    }
  })
  await page.waitForFunction((n) => window.copied.length > n, countAfterEdit)
  assert.equal(await copyCount(), countAfterEdit + 1)
  assert.equal(await lastCopied(), afterEdit)

  // Also overlap in the other direction. A visible command remains usable
  // while the automatic channel read awaits its answer.
  await holdRoster()
  await page.evaluate(() => {
    document.activeElement.blur()
    prefs.refresh = true
    window.channelRefresh = refreshCurrent()
    prefs.refresh = false
  })
  await page.waitForFunction(() => window.holding)
  try {
    await clickCopy(copy("register"))
    assert.ok(afterEdit.includes(await lastCopied()))
  } finally {
    await page.evaluate(() => {
      window.releaseRead()
      return window.channelRefresh
    })
  }
  // A redraw between pressing a button and releasing it would silently
  // swallow the click, even before its membership check starts.
  await prompt.scrollIntoViewIfNeeded()
  const bounds = await prompt.boundingBox()
  assert.ok(bounds)
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)
  const beforePress = await copyCount()
  await page.mouse.down()
  try {
    await page.evaluate(async () => {
      prefs.refresh = true
      try {
        await refreshCurrent()
      } finally {
        prefs.refresh = false
      }
    })
  } finally {
    await page.mouse.up()
  }
  await page.waitForFunction((n) => window.copied.length > n, beforePress)
  assert.equal(await copyCount(), beforePress + 1)
  assert.equal(await lastCopied(), afterEdit)

  // Channel updates are events over HTTP. No later poll will rescue a dropped update.
  // Disable the desktop timer as well so each transport must handle a single refresh.
  const setAuto = (on) =>
    page.evaluate((on) => {
      prefs.refresh = false
      consoleLink.configureRefresh()
      if (on) prefs.refresh = 1000
    }, on)
  const badge = page.locator(".detail-title .badge")
  const waitIdle = () => page.waitForFunction(() => !refreshQueued && !document.querySelector("#joinSteps[aria-busy]"))
  const resetPause = async () => {
    await waitIdle()
    await setAuto(false)
    await page.evaluate(() => {
      window.resumeEvents?.()
      delete window.eventGate
      delete window.resumeEvents
    })
    assert.ok(await pause(false))
    await refresh()
    await page.locator("#joinPrompt:enabled").waitFor()
    assert.equal(await badge.innerText(), "Active")
  }
  const changeDuringInteraction = async () => {
    await setAuto(true)
    await page.evaluate(() => {
      missedRefresh = false
    })
    assert.ok(await pause(true))
    // HTTP uses its real event stream. Deliver the same notification on the desktop bridge.
    if (native) await page.evaluate(() => refreshCurrent())
    await page.waitForFunction(() => missedRefresh && !refreshQueued)
    if (!native) {
      assert.ok(await page.evaluate(() => window.hasEventStream))
      await page.evaluate(() => {
        window.eventGate = new Promise((resolve) => {
          window.resumeEvents = resolve
        })
        consoleLink.configureRefresh()
      })
    }
    // Let any pending focusout timer finish while the control is still held.
    await page.waitForTimeout(400)
    assert.equal(await page.evaluate(() => missedRefresh && busy()), true)
    assert.equal(await badge.innerText(), "Active")
  }
  await waitIdle()
  const summary = step("join").locator("summary")
  await summary.scrollIntoViewIfNeeded()
  const rect = await summary.boundingBox()
  assert.ok(rect)
  await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2)
  await page.mouse.down()
  try {
    await changeDuringInteraction()
  } finally {
    await page.mouse.up()
  }
  await page.locator(".detail-title .badge.paused").waitFor({ timeout: 3000 })
  await resetPause()

  // Holding Space has to leave the native toggle intact when the pause arrives.
  const register = step("register")
  const wasOpen = await isOpen("register")
  await register.locator("summary").focus()
  await page.keyboard.down("Space")
  try {
    await changeDuringInteraction()
  } finally {
    await page.keyboard.up("Space")
  }
  await page.locator(".detail-title .badge.paused").waitFor({ timeout: 3000 })
  assert.equal(await isOpen("register"), !wasOpen)
  assert.equal(await page.evaluate(() => document.activeElement.id), "join-step-register")
  await resetPause()

  // If the clipboard is unavailable, text selected for manual copy must
  // survive an automatic update, including direction and a partial selection.
  const selected = () => page.evaluate(() => getSelection().toString())
  const poll = async () => {
    await setAuto(true)
    const changed = await page.evaluate(async () => {
      const before = viewToken
      await refreshCurrent()
      return viewToken !== before
    })
    await setAuto(false)
    assert.ok(changed, "A manual selection must not suppress channel updates")
  }
  if (!(await isOpen("register"))) await register.locator("summary").click()
  const initial = await copyCount()
  await page.evaluate(() => {
    const write = navigator.clipboard.writeText
    navigator.clipboard.writeText = async () => {
      navigator.clipboard.writeText = write
      throw new Error("Clipboard unavailable")
    }
  })
  await copy("register").click()
  await page
    .getByText(/Select and copy the text manually/)
    .first()
    .waitFor()
  await waitIdle()
  const command = register.locator(".command")
  await command.click()
  const manual = await command.innerText()
  assert.ok(manual.length > 0)
  assert.equal(await selected(), manual)
  await poll()
  assert.equal(await selected(), manual, "Selected command after a refresh")
  assert.equal(await copyCount(), initial)
  await page.locator("#joinPromptView summary").click()
  const preview = page.locator("#joinPromptText")
  await preview.evaluate((el) => getSelection().setBaseAndExtent(el.firstChild, 52, el.firstChild, 6))
  const partial = await selected()
  assert.equal(partial.length, 46)
  await poll()
  assert.equal(await selected(), partial)
  assert.deepEqual(await page.evaluate(() => [getSelection().anchorOffset, getSelection().focusOffset]), [52, 6])
  await preview.evaluate((el) => getSelection().selectAllChildren(el))
  await poll()
  assert.equal(await selected(), await preview.textContent())
  await page.locator("#joinPromptView summary").click()
  await command.click()
  assert.equal(await selected(), manual)
  assert.ok(await pause(true))
  await poll()
  assert.equal(await badge.innerText(), "Paused")
  assert.equal(await selected(), "", "Never restore a command that can no longer be copied")
  assert.equal(await copyCount(), initial)
  await resetPause()

  // A completed roster snapshot is delayed in transit. Finish this copy once,
  // then show the new pause and prevent any further copy from the stale view.
  const beforeSlow = await copyCount()
  await holdRoster()
  await prompt.click()
  await page.waitForFunction(() => window.holding)
  try {
    await changeDuringInteraction()
    assert.equal(await prompt.isDisabled(), true)
  } finally {
    await page.evaluate(() => window.releaseRead())
  }
  await page.locator(".detail-title .badge.paused").waitFor({ timeout: 3000 })
  await issue.filter({ hasText: /paused/ }).waitFor()
  assert.equal(await copyCount(), beforeSlow + 1)
  assert.equal(await lastCopied(), afterEdit)
  assert.equal(await prompt.isDisabled(), true)
  await resetPause()

  // Keyboard focus survives a temporary disable and a delayed refresh.
  await prompt.focus()
  await holdRoster()
  await page.keyboard.press("Enter")
  await page.waitForFunction(() => window.holding)
  const oldToken = await page.evaluate(async () => {
    prefs.refresh = 1000
    await refreshCurrent()
    const token = viewToken
    window.releaseRead()
    return token
  })
  await page.waitForFunction((token) => viewToken !== token && !refreshQueued, oldToken, { timeout: 3000 })
  await page.locator("#joinPrompt:enabled").waitFor()
  assert.equal(await prompt.evaluate((el) => document.activeElement === el), true)
  assert.equal(await copyCount(), beforeSlow + 2)
  await setAuto(false)

  // An interaction can also start *after* an automatic refresh begins. Delay
  // its first read, start the copy and let the first read return while busy.
  await setAuto(true)
  await page.evaluate(() => {
    const load = loadCapabilities
    loadCapabilities = async () => {
      loadCapabilities = load
      const result = await load()
      await new Promise((resolve) => {
        window.releaseCaps = resolve
      })
      return result
    }
    window.capabilityRefresh = refreshCurrent()
  })
  await page.waitForFunction(() => window.releaseCaps !== undefined)
  await holdRoster()
  await prompt.click()
  await page.waitForFunction(() => window.holding)
  const deferred = await page.evaluate(async () => {
    window.releaseCaps()
    await window.capabilityRefresh
    return { missed: missedRefresh, token: viewToken }
  })
  assert.equal(deferred.missed, true)
  // Turning automatic refresh off before the copy finishes must suppress the retry.
  await setAuto(false)
  await page.evaluate(() => window.releaseRead())
  await waitIdle()
  await page.waitForTimeout(300)
  assert.equal(await page.evaluate(() => viewToken), deferred.token)
  assert.equal(await copyCount(), beforeSlow + 3)

  // The operator can scroll while the channel read is in flight.
  await waitIdle()
  await setAuto(false)
  await page.evaluate(() => {
    document.activeElement.blur()
    window.scrollTo(0, 0)
  })
  await holdRoster()
  await page.evaluate(() => {
    prefs.refresh = true
    window.scrollRefresh = refreshCurrent()
    prefs.refresh = false
  })
  await page.waitForFunction(() => window.holding)
  const pageTop = await page.evaluate(async () => {
    window.scrollTo(0, 300)
    await new Promise(requestAnimationFrame)
    return window.scrollY
  })
  await page.evaluate(async () => {
    window.releaseRead()
    await window.scrollRefresh
  })
  assert.ok(pageTop > 0)
  assert.equal(await page.evaluate(() => window.scrollY), pageTop, "Keep the operator's most recent scroll position")
  await page.evaluate((value) => {
    prefs.refresh = value
    consoleLink.configureRefresh()
  }, previousRefresh)

  // Two edits in one turn: the second must not bring back a command built for the previous role or host.
  const readyWhileChecking = (edits) =>
    page.evaluate((edits) => {
      for (const [selector, value] of edits) {
        const el = document.querySelector(selector)
        el.value = value
        el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }))
      }
      return [...document.querySelectorAll("[data-join-copy]:enabled, #joinPrompt:enabled")].map((el) => el.id)
    }, edits)
  for (const second of [
    ["#join-instructions", "Review and test"],
    ["#join-member_id", "setup-other"],
  ])
    assert.deepEqual(await readyWhileChecking([["#join-role", "Review Lead"], second]), [], "Stale role: " + second[0])
  await page.locator("#joinCommand").filter({ hasText: '--role "Review Lead"' }).waitFor({ state: "attached" })
  assert.deepEqual(
    await readyWhileChecking([
      ["#hostSel", "codex"],
      ["#join-member_id", "setup-claude"],
    ]),
    [],
    "Stale host",
  )
  await step("receive_terminal").waitFor()
  await page.locator("#hostSel").selectOption("claude-code")
  await role.fill("Reviewer")
  await instructions.fill("Review changes, and don't merge.")
  await page.locator("#joinCommand").filter({ hasText: '--role "Reviewer"' }).waitFor({ state: "attached" })
  await page.locator('[data-join-copy="join"]:not([disabled])').waitFor({ state: "attached" })

  // Focusing the host must leave the copy action and its instructions in view.
  for (const [width, height] of [
    [320, 568],
    [360, 650],
    [820, 640],
    [1280, 720],
  ]) {
    await page.setViewportSize({ width, height })
    await page.locator("#connectSession").click()
    const clipped = await page.evaluate(() => {
      const bar = document.querySelector(".topbar").getBoundingClientRect().bottom
      return [".join-panel h3", "#hostSel", "#joinPrompt", "#joinPromptNote"].filter((selector) => {
        const el = document.querySelector(selector)
        const rect = el.getBoundingClientRect()
        const target = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
        return rect.top < bar || rect.bottom > innerHeight || !rect.width || !rect.height || !el.contains(target)
      })
    })
    assert.deepEqual(clipped, [], "Session setup controls at " + width + " × " + height)
    assert.equal(await page.evaluate(() => document.activeElement.id), "hostSel")
  }
  await page.setViewportSize({ width: 1280, height: 750 })

  const claude = { CLAUDE_CODE_SESSION_ID: "synthetic-claude-setup" }
  // One prompt carries the same commands as the separate steps, and nothing the operator has not typed or approved.
  await clickCopy(prompt)
  const session = await lastCopied()
  assert.equal(session, await page.locator("#joinPromptText").textContent())
  assert.match(session, /^Join the OpenComms channel "review" from this existing Claude Code session\./)
  assert.match(session, /Ask me before changing host settings, hooks, permissions or MCP configuration/)
  assert.match(session, /Use the same OpenComms build for every command/)
  assert.match(session, /using its Monitor tool/)
  assert.match(session, /another conversation owns this member ID/)
  assert.doesNotMatch(session, /<member-id>|<role>|<instructions>|role_prompt="\.\.\."|pairing/)
  const listed = session.split("\n").filter((line) => line.startsWith("   opencomms "))
  const single = []
  for (const id of await steps()) single.push("   " + (await copied(id)))
  assert.deepEqual(listed, single)

  run(await copied("register"), claude)
  run(await copied("join"), claude)
  await page.locator('#agentList [data-connection="pull"]').waitFor()
  await step("join").filter({ hasText: "Recorded" }).waitFor()
  assert.equal(await member.inputValue(), "setup-claude", "A refresh keeps what the operator typed")
  assert.equal(await role.inputValue(), "Reviewer")
  assert.equal(await step("receive").getByText("Configured", { exact: true }).count(), 0)

  watch = spawn(process.execPath, cliArgs(await copied("receive")), {
    cwd: project,
    env: { ...clean, ...claude },
    windowsHide: true,
  })
  await page.locator('#agentList [data-connection="push_unobserved"]').waitFor()
  await step("receive").getByText("Configured", { exact: true }).waitFor()
  assert.match(await page.locator("#agentList").innerText(), /has not been observed yet/)
  assert.match(run(await copied("confirm"), claude), /OpenComms check [a-f0-9]{24}/)
  // Finished steps fold away. A step the operator opened or closed stays that way through a refresh.
  await page.locator("#hostSel").selectOption("codex")
  await page.locator("#hostSel").selectOption("claude-code")
  // The old steps stay visible while the new host is checked. The prompt is disabled until the lookup finishes.
  await page.locator("#joinPrompt:enabled").waitFor()
  await step("receive").getByText("Configured", { exact: true }).waitFor()
  assert.deepEqual(await openSteps(), ["confirm"])
  await step("join").locator("summary").focus()
  await page.keyboard.press("Enter")
  await step("confirm").locator("summary").click()
  await refresh()
  await step("receive").getByText("Configured", { exact: true }).waitFor()
  assert.deepEqual(await openSteps(), ["join"])
  await page.screenshot({ path: join(evidence, "session-setup-claude.png"), fullPage: true })

  // Codex: pairing is reported, and its one-use code never reaches the console.
  await page.locator("#hostSel").selectOption("codex")
  await step("receive_terminal").waitFor()
  assert.deepEqual(await steps(), ["register", "join", "receive", "receive_terminal", "confirm"])
  assert.equal(await copy("receive_terminal").count(), 0)
  await issue.filter({ hasText: "belongs to a different host" }).waitFor()
  assert.equal(await prompt.isDisabled(), true, "A prompt that would be refused is not offered")
  assert.match(await issue.innerText(), /role Reviewer is already used/)
  await member.fill("setup-codex")
  await role.fill("Lead")
  await page.locator('[data-join-copy="join"]:not([disabled])').waitFor({ state: "attached" })
  assert.equal(await issue.innerText(), "")
  await clickCopy(prompt)
  assert.match(await lastCopied(), /4\. Turn on notifications \(my step\)\n {3}I will do this in my own terminal/)
  assert.match(await lastCopied(), /private and works once\. Show it only to me/)
  assert.match(await lastCopied(), /If pairing is pending/)
  assert.doesNotMatch(await lastCopied(), /codex-watch|OPENCOMMS_CODEX_QUEUE_BIN/)
  const codex = { CODEX_THREAD_ID: "019b4762-82f8-7121-935a-c0bb45705c57" }
  run(await copied("register"), codex)
  run(await copied("join"), codex)
  await refresh()
  await step("join").filter({ hasText: "Recorded" }).waitFor()
  const code = /--pair ([a-f0-9]{32})/.exec(run(await copied("receive"), codex))[1]
  await page.locator('#agentList [data-connection="pairing_pending"]').waitFor()
  await step("receive").getByText("Started", { exact: true }).waitFor()
  assert.equal(await step("receive_terminal").getByText("Configured", { exact: true }).count(), 0)
  assert.equal((await page.content()).includes(code), false)

  // A closed receiver leaves only its configuration behind. The page must not call that a live connection.
  watch.kill()
  await refresh()
  await page.locator('#agentList [data-connection="push_unobserved"]').waitFor()
  assert.doesNotMatch(await page.locator("#agentList").innerText(), /online|connected|listening/i)

  await page.locator("#joinPromptView summary").click()
  for (const width of [1280, 1024, 821, 360, 320]) {
    await page.setViewportSize({ width, height: 900 })
    const overflow = await page.evaluate(() => {
      const panel = document.querySelector(".join-panel")
      const wide = [...panel.querySelectorAll("*"), ...document.querySelectorAll(".member-connection")].filter(
        (el) => el.getBoundingClientRect().right > panel.getBoundingClientRect().right + 1,
      )
      return [document.documentElement.scrollWidth > innerWidth, wide.map((el) => el.className || el.tagName)]
    })
    assert.deepEqual(overflow, [false, []], "Setup panel at " + width + "px")
    await page.screenshot({ path: join(evidence, "session-setup-" + width + ".png"), fullPage: true })
  }
  await page.setViewportSize({ width: 1280, height: 900 })

  // An outstanding read belongs to the old channel. Leaving cancels the copy
  // and its deferred refresh, even if the old read finishes on another setup.
  await setAuto(false)
  await waitIdle()
  const leaving = await copyCount()
  await holdRoster()
  await prompt.click()
  await page.waitForFunction(() => window.holding)
  await setAuto(true)
  await page.evaluate(() => refreshCurrent())
  await page.locator("#backBtn").click()
  await page.locator('[data-open="other"]').click()
  await step("receive_terminal").waitFor()
  const next = await page.evaluate(() => {
    window.releaseRead()
    return viewToken
  })
  await page.waitForTimeout(300)
  assert.equal(await page.evaluate(() => viewToken), next)
  assert.equal(await copyCount(), leaving)
  await setAuto(false)
  assert.deepEqual([await member.inputValue(), await role.inputValue(), await instructions.inputValue()], ["", "", ""])
  await page.locator('[data-nav="team"]').click()
  await page.locator("#agentRows").filter({ hasText: "Pairing pending" }).waitFor({ state: "attached" })
  assert.deepEqual(errors, [])
  console.log(
    "Guided session setup passed for OpenCode, Claude Code and Codex at five widths · " +
      (native ? "desktop contract" : "HTTP"),
  )
} finally {
  watch?.kill()
  await browser.close()
  await server.close()
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
