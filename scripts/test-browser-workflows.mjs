/** Real Chrome + real persisted backend. Native mode emulates Tauri transport, not a packaged WebView. */
import assert from "node:assert/strict"
import { reviewRounds } from "./browser-review-rounds.mjs"
import { retainedHistory } from "./browser-task-history.mjs"
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { startGuiServer } from "../dist/gui/server.js"
import { OrchestratorStore, newAgentId, pushEvent } from "../dist/orchestrator/state.js"
import { OrchestratorApi, newTaskId } from "../dist/orchestrator/api.js"
import { logDiagnostic } from "../dist/core/diagnostics.js"
import { StateStore } from "../dist/core/store.js"
import {
  newMessageId,
  newChannelId,
  newCorrelationId,
  createChannel,
  drainQueue,
  joinChannel,
  markDeliveryUncertain,
  removeMember,
  sendMessage,
} from "../dist/core/engine.js"
import { dispatchBridgeCommand } from "../dist/orchestrator/bridge.js"
import { registerProjectMember } from "../dist/integrations/member-registration.js"
import { updateIntegrationMarker } from "../dist/integrations/versioning.js"
import { VERSION } from "../dist/version.js"

const packagePath = process.env.OPENCOMMS_PLAYWRIGHT_PATH
const { chromium } = await (packagePath ? import(pathToFileURL(packagePath).href) : import("playwright")).catch(() => {
  throw new Error(
    "Playwright unavailable: install playwright or set OPENCOMMS_PLAYWRIGHT_PATH to its index.mjs. This gate is unverified, not passed.",
  )
})
const root = mkdtempSync(join(tmpdir(), "oc-browser-"))
const project = join(root, "project with spaces")
mkdirSync(project)
process.env.OPENCOMMS_CONFIG_DIR = join(root, "app-config")
const server = await startGuiServer({ projectDir: project, port: 0, hostname: "127.0.0.1" })
const base = `http://127.0.0.1:${server.port}`
const browser = await chromium.launch({ channel: process.env.OPENCOMMS_BROWSER_CHANNEL || "chrome", headless: true })
mkdirSync(".verification", { recursive: true })
const evidence = []
async function appendEvent(orchestrator, message) {
  await orchestrator.withLock(() => {
    const state = orchestrator.load()
    pushEvent(state, {
      type: "browser-check",
      kind: "orchestration",
      message,
      node_id: null,
      agent_id: null,
      task_id: null,
    })
    orchestrator.save(state)
  })
}

/** Persisted authority fixtures exercise the real UI/core; they never launch or impersonate a vendor runtime. */
async function seedWorker(store, orchestrator, channel, prefix) {
  const sessions = ["lead", "worker", "reviewer"].map((role) => `${prefix}-fixture-${role}`)
  await store.withLock(() => {
    const state = store.load()
    for (const [index, session_id] of sessions.entries()) {
      const result = joinChannel(state, {
        channel,
        role: ["Lead", "Worker", "Reviewer"][index],
        role_prompt: "Browser fixture only.",
        session_id,
        project_id: "gui-local-project",
        worktree: project,
        host: "opencode",
        surface: index === 1 ? "api" : "cli",
        host_session_id: "host_" + session_id,
        delivery_mode: "pull",
        stale_policy: { mode: "none", window_ms: null },
      })
      assert.equal(result.ok, true, result.message)
    }
    store.save(state)
  })
  const id = newAgentId()
  await orchestrator.withLock(() => {
    const state = orchestrator.load()
    state.agents.push({
      id,
      name: `${prefix} fixture worker`,
      host: "opencode",
      role: "Worker",
      role_prompt: "Browser fixture only.",
      runtime: "opencode",
      node_id: state.local_node_id,
      worktree: project,
      status: "idle",
      member_id: sessions[1],
      host_session_id: "host_" + sessions[1],
      spawn_cmd_redacted: "persisted test fixture; no host launched",
      designated: null,
      channel_ids: [channel],
      last_heartbeat: Date.now(),
      created_at: Date.now(),
      restart_count: 0,
      model: null,
    })
    orchestrator.save(state)
  })
  return { id, sessions }
}

async function refresh(page) {
  await page.evaluate(async () => {
    while (refreshQueued) await new Promise((resolve) => setTimeout(resolve, 20))
    await refreshCurrent()
  })
}

// Deliver the real response only after the operator has started interacting.
// Limit the delay to the first matching read, including on the native bridge.
async function holdRefresh(page, path) {
  await page.evaluate(async (path) => {
    while (refreshQueued) await new Promise((resolve) => setTimeout(resolve, 20))
    const read = api
    let resume
    const gate = new Promise((resolve) => (resume = resolve))
    api = async (...args) => {
      if (!String(args[0]).startsWith(path)) return read(...args)
      api = read
      const response = await read(...args)
      window.testRefreshWaiting = true
      await gate
      return response
    }
    const finished = refreshCurrent(true)
    window.resumeTestRefresh = async () => {
      resume()
      await finished
      delete window.testRefreshWaiting
      delete window.resumeTestRefresh
    }
  }, path)
  await page.waitForFunction(() => window.testRefreshWaiting)
  return () => page.evaluate(() => window.resumeTestRefresh())
}

// Exercise only our CLI against fixture files. Never execute content from the DOM,
// inherit a real native ID or start a provider.
async function bindingWorkflow(page, host, member, variable) {
  const choice = page.locator("#bindCurrent")
  const guide = page.locator("#memberBindingHelp")
  const args = ["install-member", "--host", host, "--id", member]
  await page.locator("#memberExample").fill(member)
  assert.equal(await choice.isChecked(), false)
  assert.equal(await page.locator("#preparedCommand").innerText(), "opencomms " + args.join(" "))
  assert.ok((await guide.innerText()).includes(variable))
  assert.match(await guide.innerText(), /stop and check the original session/i)
  await choice.check()
  args.push("--bind-current")
  await refresh(page)
  assert.ok(await choice.isChecked())
  assert.equal(await page.locator("#preparedCommand").innerText(), "opencomms " + args.join(" "))
  const run = (identity) =>
    spawnSync(process.execPath, [fileURLToPath(new URL("../dist/cli/main.js", import.meta.url)), ...args], {
      cwd: project,
      encoding: "utf8",
      windowsHide: true,
      timeout: 10000,
      env: {
        SystemRoot: process.env.SystemRoot,
        OPENCOMMS_CONFIG_DIR: process.env.OPENCOMMS_CONFIG_DIR,
        OPENCOMMS_NO_WIZARD: "1",
        OPENCOMMS_NO_SPAWN: "1",
        ...identity,
      },
    })
  const missing = run({})
  assert.ok(missing.status > 0)
  assert.match(missing.stdout, /inside the intended host session/)
  await choice.uncheck()
  assert.doesNotMatch(await page.locator("#preparedCommand").innerText(), /--bind-current/)
  return (pinFile) => {
    const syntheticId = "fixture-" + member
    const result = run({ [variable]: syntheticId })
    assert.equal(result.status, 0)
    assert.match(result.stdout, /Native session bound/)
    assert.equal(JSON.parse(readFileSync(pinFile, "utf8")).host_session_id, syntheticId)
  }
}

async function integrationWorkflow(page, prefix) {
  const config = join(project, ".codex", "config.toml")
  const existing = '# operator preference\nmodel = "fixture-only"\n'
  mkdirSync(join(project, ".codex"), { recursive: true })
  writeFileSync(config, existing)
  const file = () => readFileSync(config, "utf8")
  const member = prefix + "-operator-fixture"
  const choose = async (id) => page.locator('[data-connector="' + id + '"]').click()
  const action = async (id) => page.locator('[data-iact="' + id + '"]').click()
  const apply = async () => page.locator('#modalForm [type="submit"]').click()
  const close = async () => page.locator("#modalForm").waitFor({ state: "detached" })
  // A lost plugin with a surviving version record requires an explicit repair.
  const plugin = join(project, ".opencode", "plugins", "plugin.js")
  updateIntegrationMarker(project, "opencode", { version: VERSION })
  await choose("opencode")
  await page.locator("#recheckIntegrations").click()
  await action("repair")
  assert.equal(await page.locator('[data-iact="install"]').count(), 0)
  await page.locator("#modalCancel").click()
  assert.equal(existsSync(plugin), false)
  await action("repair")
  await apply()
  await close()
  await page.locator('[data-iact="verify"]').waitFor()
  assert.ok(existsSync(plugin))
  await action("uninstall")
  await apply()
  await close()
  await page.locator('[data-iact="install"]').waitFor()
  assert.equal(existsSync(plugin), false)
  await choose("claude-code")
  assert.match(await page.locator("#setupGuide").innerText(), /SessionStart/)
  await action("install")
  await apply()
  await close()
  const reader = prefix + "-reader-fixture"
  const bindReader = await bindingWorkflow(page, "claude-code", reader, "CLAUDE_CODE_SESSION_ID")
  await page.setViewportSize({ width: 375, height: 800 })
  await noPageOverflow(page, "mobile session binding")
  await page.setViewportSize({ width: 1400, height: 900 })
  const readerPin = registerProjectMember(project, { host: "claude-code", memberId: reader })
  assert.equal(readerPin.binding, "unbound")
  await page.locator("#recheckIntegrations").click()
  await page.locator('[data-iact="verify"]').waitFor()
  assert.match(await page.locator("#memberBindingHelp").innerText(), /same member ID and add --bind-current/)
  bindReader(readerPin.pinFile)
  await action("uninstall")
  await apply()
  await close()
  await page.locator('[data-iact="install"]').waitFor()
  await choose("codex")
  assert.equal(await page.locator(".setup-evidence dd").count(), 6)
  await action("install")
  assert.ok((await page.locator("#modalForm").innerText()).includes(project))
  await page.locator("#modalCancel").click()
  assert.equal(file(), existing)
  await action("install")
  await apply()
  await close()
  await page.locator("#memberExample").waitFor()
  assert.match(file(), /mcp_servers\.opencomms/)
  assert.ok(file().includes(existing.trim()))
  await page.locator("#memberExample").fill("operator")
  assert.ok(await page.locator("#copySetup").isDisabled())
  const bindWorker = await bindingWorkflow(page, "codex", member, "CODEX_THREAD_ID")
  await page.screenshot({ path: ".verification/" + prefix + "-integration-pin.png" })
  // Simulate another legitimate project operator registering the member while removal is being reviewed.
  await action("uninstall")
  const registered = registerProjectMember(project, { host: "codex", memberId: member })
  assert.ok(registered.ok, registered.reason)
  assert.equal(registered.binding, "unbound")
  await apply()
  await page
    .locator("#modalForm .form-error")
    .filter({ hasText: /integration changed/i })
    .waitFor()
  assert.ok(file().includes(member))
  await page.locator("#modalCancel").click()
  await page.locator("#recheckIntegrations").click()
  await page.locator('[data-iact="verify"]').waitFor()
  assert.equal(await page.locator('[data-iact="verify"]').innerText(), "Check configuration")
  await action("verify")
  await apply()
  await close()
  await page.locator("#setupChange").filter({ hasText: "checks passed" }).waitFor()
  assert.match(await page.locator("#memberBindingHelp").innerText(), /same member ID and add --bind-current/)
  assert.deepEqual(await page.locator(".setup-evidence dd").allInnerTexts(), [
    "Detected",
    "Passed",
    "Unknown",
    "Unknown",
    "Unknown",
    "Unknown",
  ])
  await page.screenshot({ path: ".verification/" + prefix + "-integration-checked.png" })
  bindWorker(registered.pinFile)
  await action("uninstall")
  assert.ok(await page.locator("#modalCancel").evaluate((el) => document.activeElement === el))
  await apply()
  await close()
  await page.locator('[data-iact="install"]').waitFor()
  assert.doesNotMatch(file(), /mcp_servers\.opencomms/)
  assert.ok(file().includes(existing.trim()))
  assert.ok(existsSync(registered.pinFile))
  await page.locator('[data-setup-mode="managed"]').click()
  await choose("codex-managed")
  assert.equal(await page.locator("[data-iact]").count(), 0)
  assert.equal(await page.locator("#bindCurrent, #memberBindingHelp").count(), 0)
  assert.match(await page.locator("#setupGuide").innerText(), /App Server/i)
  await page.locator('[data-setup-mode="profile"]').click()
  await choose("cursor")
  assert.equal(await page.locator("#bindCurrent, #memberBindingHelp").count(), 0)
  const resumeRefresh = await holdRefresh(page, "/api/integrations")
  await page.locator("#memberExample").focus()
  await resumeRefresh()
  await page.keyboard.type("reviewer")
  const profile = await page.locator("#preparedCommand").innerText()
  assert.match(profile, /install-member --host cursor --id reviewer --with-mcp/)
  assert.match(profile, /mcp-profile cursor --id reviewer/)
  assert.equal(await page.locator("[data-iact]").count(), 0)
  await page.setViewportSize({ width: 375, height: 800 })
  await choose("cursor")
  await noPageOverflow(page, "mobile setup")
  assert.ok(
    await page.locator("#pick-cursor").evaluate((el) => {
      const rect = el.getBoundingClientRect()
      return rect.left >= 0 && rect.right <= innerWidth
    }),
  )
  assert.equal(await page.locator("#memberExample").inputValue(), "reviewer")
  await page.screenshot({ path: ".verification/" + prefix + "-profile.png" })
  const manualHost = prefix === "browser" ? "cline" : "continue"
  const manualId = prefix + "-manual"
  await choose(manualHost)
  const local = page.locator("#projectPreparation")
  const client = page.locator("#setupGuide .setup-evidence dd")
  assert.equal(await local.locator("dd").nth(1).innerText(), "absent")
  const prepare = () => registerProjectMember(project, { host: manualHost, memberId: manualId, withMcp: true })
  const verifyPreparation = async (expected) => {
    await page.waitForFunction(() => !refreshQueued)
    assert.deepEqual(await local.locator("dd").allInnerTexts(), expected)
    assert.deepEqual(await client.allInnerTexts(), Array(6).fill("Unknown"))
    assert.equal(await page.locator("[data-iact]").count(), 0)
  }
  const recheck = page.locator("#recheckIntegrations")
  const inspect = async (expected) => {
    await page.waitForFunction(() => !refreshQueued)
    await recheck.click()
    await verifyPreparation(expected)
  }
  const ready = ["ready", "registered", "staged"]
  // Hold a real pre-registration response. A manual check must still read the
  // new registration when the operator has disabled automatic refresh.
  const previousInterval = await page.evaluate(() => {
    const saved = prefs.refresh
    prefs.refresh = 0
    return saved
  })
  try {
    const release = await holdRefresh(page, "/api/integrations")
    const first = await page.evaluate(() => viewToken)
    try {
      assert.equal(prepare().ok, true)
      await recheck.click()
      await recheck.click()
    } finally {
      await release()
    }
    await verifyPreparation(ready)
    assert.equal(await page.evaluate(() => viewToken), first + 1, "two clicks coalesce into one fresh read")
    assert.ok(await recheck.evaluate((el) => el === document.activeElement))

    const editing = await holdRefresh(page, "/api/integrations")
    const beforeEdit = await page.evaluate(() => viewToken)
    const example = page.locator("#memberExample")
    try {
      await recheck.click()
      await example.fill("work-in-progress")
    } finally {
      await editing()
    }
    assert.equal(await page.evaluate(() => viewToken), beforeEdit)
    assert.ok(await example.evaluate((el) => el === document.activeElement))
    assert.equal(await example.inputValue(), "work-in-progress")

    // A selection invalidates both local generations before it loads the new project.
    const switching = await holdRefresh(page, "/api/integrations")
    let afterSwitch
    try {
      await recheck.click()
      afterSwitch = await page.evaluate(() => {
        ++projectEpoch
        return ++viewToken
      })
    } finally {
      await switching()
    }
    assert.equal(await page.evaluate(() => viewToken), afterSwitch, "no check transfers to a new project")
  } finally {
    await page.evaluate((saved) => (prefs.refresh = saved), previousInterval)
  }
  await page.locator("#memberExample").fill(manualId)
  assert.equal(
    await page.locator("#preparedCommand").innerText(),
    "opencomms mcp-profile " + manualHost + " --id " + manualId,
  )
  await noPageOverflow(page, "prepared mobile profile")
  await page.setViewportSize({ width: 1400, height: 900 })
  await page.locator("#setupGuide").scrollIntoViewIfNeeded()
  await page.screenshot({ path: ".verification/" + prefix + "-profile-ready.png" })
  // Keep the client stages unknown while exercising files in this disposable project.
  const filePath = join(project, ".opencomms", "profiles", "opencomms-mcp.mjs")
  const bundle = readFileSync(filePath)
  const modified = Buffer.concat([bundle, Buffer.from("\n// preserved local change\n")])
  writeFileSync(filePath, modified)
  await inspect(["review required", "registered", "modified"])
  assert.match(await page.locator("#profileReview").innerText(), /opencomms doctor/)
  assert.equal(await page.locator("#copySetup, #preparedCommand").count(), 0)
  assert.deepEqual(readFileSync(filePath), modified)
  rmSync(filePath)
  await inspect(["repair required", "registered", "missing"])
  await page.locator("#memberExample").fill(manualId)
  assert.match(await page.locator("#preparedCommand").innerText(), /--with-mcp/)
  assert.equal(prepare().ok, true)
  assert.deepEqual(readFileSync(filePath), bundle)
  await inspect(ready)
  await page.locator('[data-setup-mode="files"]').click()
}

async function noPageOverflow(page, label) {
  const report = await page.evaluate(() => ({
    document: document.documentElement.scrollWidth,
    viewport: window.innerWidth,
  }))
  assert.ok(report.document <= report.viewport + 1, label + " overflow " + JSON.stringify(report))
}
async function messageReceipts(page, store, channel, sessions, prefix) {
  const open = async () => {
    await page.locator('[data-nav="sessions"]').click()
    await page.locator('[data-open="' + channel + '"]').click()
  }
  const body = page.locator("#messageBody")
  const to = page.locator("#messageTarget")
  const review = page.locator("#sendReview")
  for (const mode of ["lost", "mismatch"]) {
    const content = prefix + " receipt fixture " + mode
    const messages = () => Object.values(store.load().messages).filter((m) => m.content === content)
    // Let the real channel writer persist this request. Change only the
    // response on its way back to the HTTP or native-contract client.
    await page.evaluate((mode) => {
      const native = invokeNative
      const http = consoleLink.request
      const inject = async (receipt) => {
        if (!receipt.ok) return receipt
        if (mode === "lost") {
          await new Promise((finish) => {
            window.releaseSend = finish
          })
          throw new Error("Lost the response after the queue committed")
        }
        const original = api
        api = async (path, options) =>
          path.includes("/messages?") ? { ok: false, message: "Fixture history unavailable" } : original(path, options)
        // Keep the fault installed through any automatic refresh. The
        // operator's real click restores the reader before its handler runs.
        const release = (event) => {
          if (!event.target.closest("#sendReload")) return
          document.removeEventListener("click", release, true)
          api = original
        }
        document.addEventListener("click", release, true)
        return {
          ...receipt,
          data: { ...receipt.data, recipients: receipt.data.recipients.map((r, i) => (i ? r : "wrong-member")) },
        }
      }
      if (native) {
        invokeNative = async (cmd, args) => {
          if (cmd !== "message_send") return native(cmd, args)
          invokeNative = native
          return inject(await native(cmd, args))
        }
      } else {
        consoleLink.request = async (path, opts) => {
          if (opts?.method !== "POST" || !path.endsWith("/messages")) return http(path, opts)
          consoleLink.request = http
          const response = await http(path, opts)
          return new Response(JSON.stringify(await inject(await response.json())), {
            status: response.status,
            headers: response.headers,
          })
        }
      }
    }, mode)
    await to.selectOption(mode === "lost" ? "member:" + sessions[2] : "broadcast")
    await body.fill(content)
    await body.press("Control+Enter")
    if (mode === "lost") {
      await page.waitForFunction(() => !!window.releaseSend)
      assert.equal(messages().length, 1)
      await open()
      await page.locator("#sendState").filter({ hasText: "Waiting for a queue receipt" }).waitFor()
      assert.equal(await body.isVisible(), false)
      await page.evaluate(() => {
        // A submit event from the re-opened view cannot send this body twice.
        document.querySelector("#compose").requestSubmit()
        window.releaseSend()
        delete window.releaseSend
      })
    } else {
      await page.locator("#modalForm").getByRole("button", { name: "Broadcast", exact: true }).click()
      await page.locator("#modalForm").waitFor({ state: "detached" })
    }
    await page.locator("#sendState").filter({ hasText: "Message outcome unknown" }).waitFor()
    if (mode === "mismatch") {
      await page.locator("#historyRows").filter({ hasText: "Fixture history unavailable" }).waitFor()
      assert.equal(await review.isVisible(), false)
      await page.locator("#sendReload").click()
      await review.waitFor()
      // An earlier successful read must not license a decision against an
      // unavailable or filtered timeline after a new render.
      await page.evaluate(async () => {
        while (refreshQueued) await new Promise((resolve) => setTimeout(resolve, 20))
        const original = api
        api = async (path, options) =>
          path.includes("/messages?") ? { ok: false, message: "History interrupted again" } : original(path, options)
        window.restoreHistory = () => {
          api = original
        }
        await refreshCurrent(true)
      })
      await page.locator("#historyRows").filter({ hasText: "History interrupted again" }).waitFor()
      assert.equal(await review.isVisible(), false, "Only current unfiltered history allows review")
      assert.equal(await page.locator("#sendReload").isVisible(), true)
      await page.evaluate(async () => {
        window.restoreHistory()
        delete window.restoreHistory
        while (refreshQueued) await new Promise((resolve) => setTimeout(resolve, 20))
        await refreshCurrent(true)
      })
      await review.waitFor()
      await page.locator("#messageQuery").fill("fixture no such correlation")
      await page.locator("#messageQuery").press("Enter")
      await page.locator("#clearSearch").waitFor()
      assert.equal(await review.isVisible(), false, "Filtered messages do not prove the current unfiltered history")
      await page.locator("#sendReload").click()
      await review.waitFor()
      assert.equal(await page.locator("#messageQuery").inputValue(), "")
    }
    await open()
    await review.waitFor()
    assert.equal(await body.inputValue(), "")
    assert.equal(await body.isVisible(), false)
    assert.equal(await to.inputValue(), "")
    assert.equal(await page.locator("#historyRows [data-reply]:enabled").count(), 0)
    assert.equal(await page.locator("article.message").filter({ hasText: content }).count(), mode === "lost" ? 1 : 3)
    await page.setViewportSize({ width: 382, height: 800 })
    await noPageOverflow(page, "uncertain message receipt")
    if (mode === "lost")
      await page.screenshot({ path: ".verification/" + prefix + "-uncertain-send-mobile.png", animations: "disabled" })
    assert.equal(
      await review.evaluate((button) => {
        const rect = button.getBoundingClientRect()
        return (
          rect.y >= 0 &&
          rect.bottom <=
            Math.min(window.innerHeight, document.querySelector("#conversation").getBoundingClientRect().bottom + 1)
        )
      }),
      true,
    )
    await review.click()
    const clear = page.getByRole("button", { name: "Clear warning" })
    await clear.click()
    assert.equal(await clear.isVisible(), true, "Review must be acknowledged first")
    await page.locator("#modalCancel").click()
    await review.click()
    await page.locator('#modalForm [name="reviewed"]').check()
    await clear.click()
    await body.waitFor()
    assert.equal(await body.inputValue(), "")
    assert.equal(await to.inputValue(), "")
    assert.equal(await page.locator("#replyState").isVisible(), false)
    assert.deepEqual(
      messages()
        .map((m) => m.recipient_session_id)
        .sort(),
      mode === "lost" ? [sessions[2]] : sessions.slice().sort(),
    )
    await page.setViewportSize({ width: 1400, height: 900 })
  }
}
async function channelWorkflow(page, store, channel, fixture, prefix) {
  const { sessions } = fixture
  const peerText = "Peer fixture <strong>Check the build</strong> & preserve the summary"
  await store.update((s) => {
    const sent = sendMessage(s, { channel, to: sessions[2], content: peerText }, sessions[0])
    assert.ok(sent.ok, sent.message)
  })
  await page.locator('[data-nav="sessions"]').click()
  await page.locator('[data-open="' + channel + '"]').click()
  await page.getByText(peerText, { exact: true }).waitFor()
  const row = page.locator("article.message").filter({ hasText: peerText })
  assert.equal(await row.locator(".message-body strong").count(), 0)
  assert.match(await row.innerText(), /Untrusted peer/i)
  await page.locator("#channelLimits").click()
  await page.locator('#modalForm [name="max_hops"]').fill("12")
  await page.getByRole("button", { name: "Update limits", exact: true }).click()
  await page.locator("#modalForm").waitFor({ state: "detached" })
  assert.equal(store.load().channels[channel].max_hops, 12)
  await page.locator('[data-role-index="0"]').click()
  await page.locator("#roleName").fill("Release lead")
  await page.getByRole("button", { name: "Save role", exact: true }).click()
  await page.locator("#modalForm").waitFor({ state: "detached" })
  assert.equal(store.load().channels[channel].members[0].role, "Release lead")
  await page.evaluate(() => {
    const original = postJson
    postJson = async (...args) => {
      postJson = original
      const result = await original(...args)
      await new Promise((finish) => {
        window.releasePause = finish
      })
      return result
    }
  })
  await page.locator("#pauseBtn").click()
  await page.waitForFunction(() => !!window.releasePause)
  await page.locator("#backBtn").click()
  await page.locator("#newBtnInline").waitFor()
  await page.evaluate(async () => {
    window.releasePause()
    delete window.releasePause
    await new Promise(requestAnimationFrame)
  })
  assert.equal(await page.evaluate(() => app.detail), null, "A late pause cannot navigate back into the old channel")
  await page.locator('[data-open="' + channel + '"]').click()
  await page.getByRole("button", { name: "Resume", exact: true }).waitFor()
  assert.equal(await page.locator("#sendMessage").count(), 0)
  await page.locator("#pauseBtn").click()
  await page.locator("#messageBody").waitFor()
  const replyContent = "I will verify the build outputs for " + prefix
  await row.getByRole("button", { name: "Reply", exact: true }).click()
  assert.equal(await page.locator("#messageTarget").inputValue(), "member:" + sessions[0])
  await page.locator("#messageBody").fill(replyContent)
  await page.locator("#refreshBtn").click()
  await page.waitForFunction(() => !refreshQueued)
  assert.equal(await page.locator("#messageBody").inputValue(), replyContent)
  await page.locator("#sendMessage").click()
  await page.getByText(replyContent, { exact: true }).waitFor()
  const current = Object.values(store.load().messages).filter((m) => m.channel_id === store.load().channels[channel].id)
  const received = current.find((m) => m.content === replyContent),
    parent = current.find((m) => m.content === peerText)
  assert.equal(received.operator_origin, true)
  assert.equal(received.reply_to, parent.message_id)
  assert.equal(received.correlation_id, parent.correlation_id)
  assert.equal(received.recipient_session_id, sessions[0])
  assert.equal(received.delivery_status, "pending")
  const broadcast = "Review the release checklist for " + prefix
  await page.locator("#messageTarget").selectOption("broadcast")
  await page.locator("#messageBody").fill(broadcast)
  await page.locator("#sendMessage").click()
  await page.locator("#modalForm .target-list").waitFor()
  assert.equal(Object.values(store.load().messages).filter((m) => m.content === broadcast).length, 0)
  const broadcastButton = page.locator("#modalForm").getByRole("button", { name: "Broadcast", exact: true })
  // A concurrent operator can edit a role without changing the member IDs.
  await store.update((s) => {
    s.channels[channel].members[2].role = "Verification"
  })
  await broadcastButton.click()
  await page.locator("#modalForm .form-error").filter({ hasText: "roster changed" }).waitFor()
  assert.equal(Object.values(store.load().messages).filter((m) => m.content === broadcast).length, 0)
  await page.locator("#modalCancel").click()
  await page.locator("#refreshBtn").click()
  await page.waitForFunction(() => !refreshQueued && document.querySelector("#messageTarget")?.value === "")
  assert.equal(await page.locator("#messageBody").inputValue(), broadcast)
  await page.locator("#messageTarget").selectOption("broadcast")
  await page.locator("#sendMessage").click()
  await page.locator("#modalForm .target-list").filter({ hasText: "Verification" }).waitFor()
  await broadcastButton.click()
  await page.locator("#modalForm").waitFor({ state: "detached" })
  await page.getByText(broadcast, { exact: true }).nth(2).waitFor()
  const copies = Object.values(store.load().messages).filter((m) => m.content === broadcast)
  assert.equal(copies.length, 3)
  assert.deepEqual(copies.map((m) => m.recipient_session_id).sort(), sessions.slice().sort())
  assert.equal(new Set(copies.map((m) => m.correlation_id)).size, 1)
  await page.locator("#messageQuery").fill(parent.correlation_id)
  await page.locator("#messageQuery").press("Enter")
  await page.locator("#clearSearch").waitFor()
  assert.equal(await page.locator("article.message").count(), 2)
  await page.locator("article.message").first().locator("summary").click()
  await noPageOverflow(page, "channel")
  await page.screenshot({ path: ".verification/" + prefix + "-timeline.png", fullPage: true })
  await page.setViewportSize({ width: 382, height: 800 })
  await noPageOverflow(page, "mobile channel")
  await page.screenshot({ path: ".verification/" + prefix + "-mobile-channel.png", fullPage: true })
  await page.locator("#navToggle").click()
  await page.locator("#projectBtn").waitFor()
  await page.keyboard.press("Escape")
  assert.equal(await page.locator("#navToggle").getAttribute("aria-expanded"), "false")
  await page.setViewportSize({ width: 1400, height: 900 })

  // A change to the delivery route can occur after a retry preview, without
  // changing the message ID, attempt count or current roster.
  const outbound = page.locator("article.message").filter({ hasText: replyContent })
  const resolve = outbound.getByRole("button", { name: "Resolve delivery" })
  await store.update((s) => {
    const batch = drainQueue(s, sessions[0], { channel, limit: 1 })
    assert.equal(batch[0]?.message_id, received.message_id)
    markDeliveryUncertain(s, sessions[0], [received.message_id], "Fixture lost transport response")
  })
  await page.locator("#refreshBtn").click()
  await resolve.waitFor()
  await outbound.locator("[data-reply]").click()
  assert.equal(await page.locator("#messageTarget").inputValue(), "member:" + sessions[0])
  const draft = "Preserve this draft after retirement"
  await page.locator("#messageBody").fill(draft)
  await resolve.click()
  const modal = page.locator("#modalForm")
  const decide = modal.getByRole("button", { name: "Record decision" })
  await page.locator("#decision").selectOption("retry")
  await modal.getByRole("checkbox").check()
  await store.update((s) => {
    s.messages[received.message_id].delivery_retired = true
  })
  await decide.click()
  await modal.locator(".form-error").filter({ hasText: "route is retired" }).waitFor()
  assert.equal(store.load().messages[received.message_id].delivery_status, "uncertain")
  await page.locator("#modalCancel").click()
  await page.locator("#refreshBtn").click()
  await page.locator("#sendError").filter({ hasText: "reply is no longer available" }).waitFor()
  assert.equal(await page.locator("#messageTarget").inputValue(), "")
  assert.equal(await page.locator("#messageBody").inputValue(), draft)
  assert.equal(await outbound.locator("[data-reply]").count(), 0)
  await resolve.click()
  assert.equal(await modal.locator('option[value="retry"]').count(), 0)
  assert.match(await modal.innerText(), /route is retired/)
  await page.locator("#decision").selectOption("reject")
  await decide.click()
  assert.equal(store.load().messages[received.message_id].delivery_status, "uncertain")
  await modal.getByRole("checkbox").check()
  await decide.click()
  await modal.waitFor({ state: "detached" })
  await page.waitForFunction((draft) => document.querySelector("#messageBody")?.value === draft, draft)
  assert.equal(store.load().messages[received.message_id].delivery_status, "rejected")
  assert.ok(!store.load().queues[sessions[0]].includes(received.message_id))
  await page.locator("#messageBody").fill("")
  await messageReceipts(page, store, channel, sessions, prefix)
  await page.keyboard.press("Control+k")
  await page.locator("#commandSearch").fill("Channels")
  await page.locator("#commandSearch").press("Enter")
  await page.locator("#newBtnInline").waitFor()
}
async function orphanWorkflow(page, store, prefix) {
  // A pre-upgrade last disconnect could strand an outstanding envelope.
  // Model its persisted shape without involving a worker or touching live mail.
  const id = newChannelId()
  const fresh = (i) => ({
    message_id: newMessageId(),
    channel_id: id,
    timestamp: Date.now() + i,
    delivery_started_at: Date.now() + i,
    attempts: 1,
    delivery_status: "uncertain",
    message_type: "manual",
    correlation_id: newCorrelationId(),
    reply_to: null,
    hop_count: 0,
    sender_session_id: "private_sender",
    recipient_session_id: "private_receiver",
    sender_role: "Builder",
    recipient_role: "Reviewer",
    content: "private_orphan_text",
    delivery_error: "private_orphan_error",
  })
  const legacy = { ...fresh(5), message_id: "private_legacy_" + prefix }
  const owner = { ...fresh(10), delivery_status: "in_flight", delivery_owner_pid: process.pid }
  const lost = { ...fresh(15), delivery_status: "in_flight" }
  const review = { ...fresh(20), delivery_retired: true }
  const older = Array.from({ length: 25 }, (_, i) => fresh(-100 - i))
  const held = [legacy, owner, lost, review]
  const insert = async (values) =>
    store.update((s) => {
      for (const m of values) s.messages[m.message_id] = m
    })
  const row = (m) => page.locator(".held-row").filter({ hasText: m.message_id })
  const button = (m) => page.locator('[data-hold="' + m.message_id + '"]')
  const modal = page.locator("#modalForm")
  const submit = modal.getByRole("button", { name: "Record decision" })
  // Hold one real read after it crossed the active transport, so the same
  // pending state and focus transitions are checked on HTTP and the bridge.
  const delayRead = async () =>
    page.evaluate(() => {
      const original = readHolds
      readHolds = async (...args) => {
        readHolds = original
        const result = await original(...args)
        await new Promise((resume) => {
          window.releaseHoldRead = resume
        })
        return result
      }
    })
  const awaitRead = async () => page.waitForFunction(() => typeof window.releaseHoldRead === "function")
  const resumeRead = async () =>
    page.evaluate(async () => {
      window.releaseHoldRead()
      delete window.releaseHoldRead
      await new Promise(requestAnimationFrame)
    })
  const focusId = async () => page.evaluate(() => document.activeElement?.id)
  const refreshHeld = async () => {
    await page.locator("#refreshBtn").click()
    await page.waitForFunction(() => !refreshQueued)
    await page.locator("#holdsTitle").waitFor()
  }
  await insert(held)
  // Drive concurrent changes explicitly while this operator uses manual refresh.
  const savedRefresh = await page.evaluate(() => {
    const interval = prefs.refresh
    prefs.refresh = 0
    return interval
  })
  try {
    await page.locator('[data-nav="overview"]').click()
    const total = Object.values(store.load().messages).filter((m) =>
      ["uncertain", "in_flight"].includes(m.delivery_status),
    ).length
    await page.locator("#inspectHolds").waitFor()
    assert.match(await page.locator("#inspectHolds").innerText(), new RegExp("\\(" + total + "\\)"))
    await page.locator("#inspectHolds").click()
    await page.locator("#holdsTitle").waitFor()
    assert.equal(await page.locator('[data-stab="unresolved"]').getAttribute("aria-pressed"), "true")
    assert.equal(await button(owner).count(), 0)
    assert.match(await row(owner).innerText(), /Waiting/)
    assert.equal(await button(legacy).count(), 0)
    assert.match(await page.locator(".held").innerText(), /Message ID withheld/)
    assert.doesNotMatch(
      await page.locator(".held").innerHTML(),
      /private_orphan|private_sender|private_receiver|private_legacy/,
    )
    assert.equal(await button(lost).count(), 1)
    await row(review).locator("summary").click()
    assert.match(await row(review).innerText(), /original channel is missing/)
    await noPageOverflow(page, "delivery recovery")
    await page.screenshot({ path: ".verification/" + prefix + "-unresolved.png", fullPage: true })
    await page.setViewportSize({ width: 360, height: 800 })
    await noPageOverflow(page, "mobile delivery recovery")
    await page.screenshot({ path: ".verification/" + prefix + "-unresolved-mobile.png", fullPage: true })
    await button(review).click()
    await noPageOverflow(page, "mobile delivery decision")
    assert.equal(await modal.locator("option[value=retry]").count(), 0)
    assert.ok((await modal.innerText()).includes(review.correlation_id))
    await page.locator("#decision").selectOption("accepted")
    await submit.click()
    assert.equal(store.load().messages[review.message_id].delivery_status, "uncertain")
    await modal.getByRole("checkbox").check()
    await store.update((s) => {
      s.messages[review.message_id].attempts++
    })
    await delayRead()
    await submit.click()
    await awaitRead()
    assert.equal(await page.locator("#decision").isDisabled(), true, "Pending decision stays locked")
    assert.equal(await modal.getByRole("checkbox").isDisabled(), true, "Verification stays locked")
    await resumeRead()
    await modal.locator(".form-error").filter({ hasText: "changed" }).waitFor()
    assert.equal(await submit.isDisabled(), true, "A stale review requires refreshing first")
    assert.equal(await page.locator("#modalCancel").isEnabled(), true)
    assert.equal(store.load().messages[review.message_id].delivery_status, "uncertain")
    await page.locator("#modalCancel").click()
    await page.setViewportSize({ width: 1400, height: 900 })
    await refreshHeld()
    await row(review).filter({ hasText: "2 attempts" }).waitFor()
    await button(review).click()
    await page.locator("#decision").selectOption("accepted")
    await modal.getByRole("checkbox").check()
    await submit.click()
    await modal.waitFor({ state: "detached" })
    assert.equal(store.load().messages[review.message_id].delivery_status, "delivered")
    await button(lost).click()
    await page.locator("#decision").selectOption("reject")
    await modal.getByRole("checkbox").check()
    await submit.click()
    await modal.waitFor({ state: "detached" })
    const after = store.load()
    assert.equal(after.messages[lost.message_id].delivery_status, "rejected")
    assert.equal(after.messages[owner.message_id].delivery_status, "in_flight")
    assert.equal(after.messages[legacy.message_id].delivery_status, "uncertain")
    assert.equal(after.coordination_stopped, true)
    assert.ok(!after.queues.private_receiver?.length)
    await insert(older)
    await refreshHeld()
    const activeTab = page.locator('[data-stab="live"]')
    const holdTab = page.locator('[data-stab="unresolved"]')
    await page.locator("#holdsOlder").waitFor()
    await delayRead()
    await page.locator("#holdsOlder").press("Enter")
    await awaitRead()
    await activeTab.press("Enter")
    await resumeRead()
    assert.equal(
      await activeTab.evaluate((el) => el === document.activeElement),
      true,
      "A stale page cannot move focus",
    )
    await holdTab.press("Enter")
    await page.locator("#holdsOlder").waitFor()
    const extra = fresh(98)
    held.push(extra)
    await insert([extra])
    await page.locator("#holdsOlder").click()
    await row(older.at(-1)).waitFor()
    assert.equal(await focusId(), "holdsTitle")
    assert.equal(await holdTab.innerText(), "Unresolved (" + (total - 2 + older.length + 1) + ")")
    assert.equal(await row(owner).count(), 0)
    await page.locator("#holdsNewer").click()
    await row(owner).waitFor()
    const last = await page.locator(".held-row .held-id").last().textContent()
    assert.ok(older.some((m) => m.message_id === last))
    await store.update((state) => {
      state.messages[last].delivery_status = "rejected"
    })
    await page.locator("#holdsOlder").press("Enter")
    const retry = page.locator("#stabBody [data-retry]")
    await retry.waitFor()
    assert.equal(await retry.evaluate((el) => el === document.activeElement), true)
    await retry.press("Enter")
    await row(owner).waitFor()
    assert.equal(await focusId(), "holdsTitle")
    const visible = await page.locator(".held-row .held-id").allTextContents()
    await store.update((state) => {
      for (const message of older) {
        if (!visible.includes(message.message_id)) state.messages[message.message_id].delivery_status = "rejected"
      }
    })
    await page.locator("#holdsOlder").press("Enter")
    await page.getByText("No older deliveries remain on hold").waitFor()
    await page.locator("#holdsNewer").press("Enter")
    await row(owner).waitFor()
    await activeTab.click()
    await page.keyboard.press("Control+k")
    await page.locator("#commandSearch").fill("Unresolved deliveries")
    await page.locator("#commandSearch").press("Enter")
    await row(owner).waitFor()
  } finally {
    await page.evaluate((interval) => {
      prefs.refresh = interval
    }, savedRefresh)
    await store.update((s) => {
      for (const m of [...held, ...older]) {
        delete s.messages[m.message_id]
        delete s.delivered_to[m.message_id]
      }
    })
  }
}

async function rosterWorkflow(page, fixture, prefix, orchestrator) {
  await page.locator('[data-nav="overview"]').click()
  await page.locator("#teamStrip").waitFor()
  const worker = page.locator('[data-agent-ref="' + fixture.id + '"]')
  await worker.waitFor()
  const verified = orchestrator.load().tasks.filter((t) => t.execution_state === "verified_complete").length
  assert.ok(verified > 0)
  assert.equal(await page.locator('[data-total="verified_complete"] strong').innerText(), String(verified))
  assert.match(await page.locator("#teamStrip").innerText(), /Presence unknown/i)
  // The saved OpenCode worker has an idle journal row but no owned runtime.
  const availability = await worker
    .locator("xpath=ancestor::div[contains(@class,'digest-row')][1]")
    .locator(".digest-end")
    .innerText()
  assert.match(availability, /Dispatch (unavailable|unknown|busy)/i)
  assert.doesNotMatch(availability, /Dispatch idle/i)
  assert.match(await page.locator(".health-lines").last().innerText(), /Token usage\s*Unknown/i)
  await noPageOverflow(page, "overview")
  await page.screenshot({ path: ".verification/" + prefix + "-overview.png", fullPage: true })
  await page.setViewportSize({ width: 382, height: 800 })
  await noPageOverflow(page, "overview mobile")
  await page.screenshot({ path: ".verification/" + prefix + "-mobile-overview.png", fullPage: true })
  await worker.click()
  const selected = page.locator('details[data-agent="' + fixture.id + '"][open]')
  await selected.waitFor()
  assert.ok((await selected.innerText()).includes(fixture.sessions[1]))
  assert.ok((await selected.innerText()).includes("host_" + fixture.sessions[1]))
  assert.match(await selected.innerText(), /Recorded status\s*idle/i)
  assert.match(await selected.innerText(), /Dispatch availability\s*(unavailable|unknown|busy)/i)
  await noPageOverflow(page, "agent mobile")
  await page.setViewportSize({ width: 1400, height: 900 })
  await noPageOverflow(page, "agent")
  await page.screenshot({ path: ".verification/" + prefix + "-agent.png", fullPage: true })
  await selected.locator("[data-restart]").click()
  await page.locator("#modalForm").waitFor()
  assert.ok((await page.locator("#modalForm").innerText()).includes("host_" + fixture.sessions[1]))
  await page.locator("#modalCancel").click()
  await page.locator('[data-agent-mode="linked"]').click()
  await page.locator("#agentSearch").fill(fixture.sessions[0])
  assert.equal(await page.locator("details[data-agent]").count(), 1)
  await page.locator("details[data-agent] > summary").click()
  assert.equal(await page.locator("[data-stop], [data-restart]").count(), 0)
  await page.locator("#agentSearch").fill("")
  await page.locator('[data-agent-mode="all"]').click()
  await page.locator("#connectLinked").click()
  await page.getByRole("button", { name: "View join instructions", exact: true }).click()
  await page.locator("#hostSel").waitFor()
}
/**
 * A request parked BEFORE it is sent, released by the test when the page has reached a state it names (never a sleep).
 * It wraps the page's own api(), so the regular HTTP form and the native-contract form are held identically.
 */
async function installHolds(page) {
  await page.evaluate(() => {
    if (window.__holds) return
    const original = api
    window.__holds = new Map()
    // Only the refreshes this test starts may run: the page's own timed and event-driven ones are switched off meanwhile.
    const automatic = prefs.refresh
    prefs.refresh = 0
    window.__unhold = () => {
      api = original
      prefs.refresh = automatic
      delete window.__holds
      delete window.__unhold
    }
    api = async (path, options) => {
      for (const hold of window.__holds.values())
        if (!hold.reached && String(path).startsWith(hold.path) && (options?.method || "GET") === "GET") {
          hold.reached = true
          await new Promise((resolve) => (hold.release = resolve))
          break
        }
      return original(path, options)
    }
  })
  // Disabling polling stops new reads. A refresh already in flight may still
  // request the roster, so let it finish before intercepting the team's load.
  await page.waitForFunction(() => !refreshQueued)
}
const holdNext = (page, name, path) =>
  page.evaluate(([n, p]) => window.__holds.set(n, { path: p, reached: false, release: null }), [name, path])
const reached = (page, name) => page.waitForFunction((n) => window.__holds.get(n)?.reached === true, name)
const release = (page, name) => page.evaluate((n) => window.__holds.get(n).release(), name)

/**
 * Overlapping loads of the Team roster. The operator's target (selected card, focus, open state) is kept by identity
 * through an initial load and a refresh that finish in either order, and only a newer operator action, a deletion, a
 * filter or a project reset changes it. The overlap is made deterministic by parking the page's own reads.
 */
async function rosterRaceWorkflow(page, fixture, prefix, orchestrator) {
  const id = fixture.id
  const target = () => page.locator('details[data-agent="' + id + '"]')
  const openIds = () =>
    page.evaluate(() =>
      [...document.querySelectorAll("details[data-agent][open]")].map((el) => el.dataset.agent).sort(),
    )
  const summaryFocused = (agent) =>
    page.evaluate(
      (a) => document.activeElement === document.querySelector('details[data-agent="' + a + '"] > summary'),
      agent,
    )
  const start = async () => {
    await page.evaluate(() => renderRoute("overview")) // the navigation menu is hidden on a narrow screen
    await page.waitForFunction(() => document.body.dataset.viewReady === "overview")
    await page.locator('[data-agent-ref="' + id + '"]').waitFor()
    await installHolds(page)
  }
  /** Click the agent from Overview while its initial agent read is parked, start a refresh that parks its capabilities read, then let the initial load finish and show the target. */
  const overlap = async () => {
    await start()
    await holdNext(page, "initial", "/api/orchestrator/agents")
    await page.locator('[data-agent-ref="' + id + '"]').click()
    await reached(page, "initial")
    await holdNext(page, "refresh", "/api/capabilities")
    await page.waitForFunction(() => !refreshQueued)
    await page.evaluate(() => {
      window.__refresh = refreshCurrent(true)
    })
    await reached(page, "refresh")
    await release(page, "initial")
    await page.locator('details[data-agent="' + id + '"][open]').waitFor()
    assert.equal(await summaryFocused(id), true, "the target is open and focused when its own load finishes")
  }
  const settle = async () => {
    await release(page, "refresh")
    await page.evaluate(() => window.__refresh)
    await page.waitForFunction(() => !refreshQueued)
  }
  const finish = async () => {
    await page.evaluate(() => window.__unhold?.())
  }
  for (const [label, width, height] of [
    ["wide", 1400, 900],
    ["mobile", 382, 800],
  ]) {
    await page.setViewportSize({ width, height })
    // 1. The observed race: the refresh was started during the initial load and replaces the list after the target opened.
    await overlap()
    const opened = await openIds()
    assert.ok(opened.includes(id))
    await settle()
    assert.equal(await target().evaluate((el) => el.open), true, label + ": the selected details stay open")
    assert.equal(await summaryFocused(id), true, label + ": focus stays on the selected agent")
    assert.deepEqual(await openIds(), opened, label + ": exactly what was open before the refresh is open after it")
    await noPageOverflow(page, "roster race " + label)
    await finish()

    // 2. A deliberate close made before the refresh lands stays closed, even when the refresh is released at once, before the
    //    browser has delivered the close's own (asynchronous) toggle event. Repeated, because that is a race.
    for (let attempt = 0; attempt < 6; attempt++) {
      await overlap()
      await target().locator("> summary").press("Enter")
      await settle() // no wait for the toggle event in between
      assert.equal(
        await target().evaluate((el) => el.open),
        false,
        label + ": a deliberate close is final (" + attempt + ")",
      )
      await finish()
    }

    // 2b. The agent is already open and nothing is loading; a refresh is then started and parked on its capabilities read, the
    //     operator closes the card with the keyboard, and the refresh is released: the close stands (the refresh began with the
    //     card open, and its earlier snapshot of the open details must not win over what the operator did since).
    for (let attempt = 0; attempt < 3; attempt++) {
      await start()
      await page.locator('[data-agent-ref="' + id + '"]').click()
      await page.locator('details[data-agent="' + id + '"][open]').waitFor()
      await page.waitForFunction(() => !refreshQueued)
      await holdNext(page, "refresh", "/api/capabilities")
      await page.evaluate(() => {
        window.__refresh = refreshCurrent(true)
      })
      await reached(page, "refresh")
      assert.equal(await target().evaluate((el) => el.open), true, label + ": open when the refresh began")
      await target().locator("> summary").press("Enter")
      assert.equal(await target().evaluate((el) => el.open), false)
      await settle()
      assert.equal(
        await target().evaluate((el) => el.open),
        false,
        label + ": the close made during the refresh stands (" + attempt + ")",
      )
      await finish()
    }

    // 3. A newer choice of another agent is never overridden by the older target.
    await overlap()
    // Another agent whose card is CLOSED now (an open one would be closed by the click, which is a different case).
    const otherId = await page.evaluate(
      (mine) =>
        [...document.querySelectorAll("details[data-agent]")].find((el) => el.dataset.agent !== mine && !el.open)
          ?.dataset.agent,
      id,
    )
    assert.ok(otherId, "there is another, closed agent to choose")
    await page.locator('details[data-agent="' + otherId + '"] > summary').click()
    assert.equal(await summaryFocused(otherId), true)
    await settle()
    assert.equal(
      await page.locator('details[data-agent="' + otherId + '"]').evaluate((el) => el.open),
      true,
      label + ": the newer choice stays open",
    )
    assert.equal(await summaryFocused(otherId), true, label + ": and keeps the focus")
    await finish()

    // 4. The operator's own filter decides what is shown: the older target is not forced back, and focus is not taken.
    await overlap()
    await page.locator("#agentSearch").fill("no-agent-has-this-text")
    await page.locator("#agentSearch").focus()
    await settle()
    assert.equal(await page.locator("details[data-agent]").count(), 0, label + ": the filter still applies")
    assert.equal(
      await page.evaluate(() => document.activeElement?.id),
      "agentSearch",
      label + ": focus stays where the operator put it",
    )
    await page.locator("#agentSearch").fill("")
    await finish()

    // 5. A project reset between the loads restores nothing of the previous project's selection.
    await overlap()
    await page.evaluate(() => {
      ++projectEpoch
      ++viewToken
      projectResets.forEach((reset) => reset())
    })
    await settle()
    assert.equal(await page.evaluate(() => agentOpen.size), 0, label + ": the previous project's selection is gone")
    // The new project's own render (the refresh above was dropped as obsolete, as it should be) restores nothing.
    await page.evaluate(() => renderRoute("team"))
    await page.waitForFunction(() => document.body.dataset.viewReady === "team")
    assert.equal(
      await page.locator("details[data-agent][open]").count(),
      0,
      label + ": nothing is restored in the new project",
    )
    await finish()
  }

  // 6. A deleted agent is not brought back, and its disappearance is not an error.
  await page.setViewportSize({ width: 1400, height: 900 })
  const record = orchestrator.load().agents.find((a) => a.id === id)
  assert.ok(record)
  try {
    await overlap()
    await orchestrator.update((s) => {
      s.agents = s.agents.filter((a) => a.id !== id)
    })
    await settle()
    assert.equal(await page.locator('details[data-agent="' + id + '"]').count(), 0)
    assert.equal(
      await page.evaluate((a) => [...agentOpen].some((key) => key.includes(encodeURIComponent(a))), id),
      false,
      "the deleted agent is forgotten",
    )
    await finish()
  } finally {
    if (!orchestrator.load().agents.some((a) => a.id === id)) await orchestrator.update((s) => s.agents.unshift(record))
    await page.evaluate(() => window.__unhold?.())
  }
  await page.evaluate(() => renderRoute("overview")) // the navigation menu is hidden on a narrow screen
  await page.waitForFunction(() => document.body.dataset.viewReady === "overview")
  await page.locator('[data-agent-ref="' + id + '"]').waitFor()
}
/**
 * Two different entries that share an identifier: a managed worker and a linked participant whose session id is the
 * worker's id. Each is selected, focused and kept open on its own, from Overview and by a direct visit, across a refresh.
 */
async function sameIdWorkflow(page, store, fixture, prefix) {
  const channelName = prefix + "-same-id"
  await store.withLock(() => {
    const state = store.load()
    const result = createChannel(state, {
      channel: channelName,
      role: "Linked twin",
      role_prompt: "Browser fixture only.",
      session_id: fixture.id,
      project_id: "gui-local-project",
      worktree: project,
      host: "claude-code",
      surface: "cli",
      host_session_id: "host_twin_" + prefix,
      delivery_mode: "pull",
      stale_policy: { mode: "none", window_ms: null },
    })
    assert.equal(result.ok, true, result.message)
    // A queued message makes the twin sort to the top of Overview's short list, so both entries are always shown there.
    const sender = joinChannel(state, {
      channel: channelName,
      role: "Twin sender",
      role_prompt: "Browser fixture only.",
      session_id: prefix + "-twin-sender",
      project_id: "gui-local-project",
      worktree: project,
      host: "opencode",
      surface: "cli",
      host_session_id: "host_" + prefix + "-twin-sender",
      delivery_mode: "pull",
      stale_policy: { mode: "none", window_ms: null },
    })
    assert.equal(sender.ok, true, sender.message)
    for (let i = 0; i < 3; i++) {
      const sent = sendMessage(
        state,
        { channel: channelName, to: fixture.id, content: "twin fixture " + i },
        prefix + "-twin-sender",
      )
      assert.ok(sent.ok, sent.message)
    }
    store.save(state)
  })
  try {
    const entry = (kind) => '[data-agent-ref="' + fixture.id + '"][data-agent-card^="' + kind + '-"]'
    const cards = () =>
      page.evaluate(
        (id) =>
          [...document.querySelectorAll('details[data-agent="' + id + '"]')].map((el) => [
            el.id.split("-")[0],
            el.open,
            document.activeElement === el.querySelector("summary"),
          ]),
        fixture.id,
      )
    for (const [width, height] of [
      [1400, 900],
      [382, 800],
    ]) {
      await page.setViewportSize({ width, height })
      for (const kind of ["managed", "linked"]) {
        const other = kind === "managed" ? "linked" : "managed"
        for (const how of ["overview", "visit"]) {
          await page.evaluate(() => {
            agentOpen = new Set()
          })
          await page.evaluate(() => renderRoute("overview"))
          await page.locator("#teamStrip").waitFor()
          assert.equal(
            await page.locator('[data-agent-ref="' + fixture.id + '"]').count(),
            2,
            "both entries are shown on Overview",
          )
          if (how === "overview") await page.locator(entry(kind)).click()
          else {
            const key = await page.locator(entry(kind)).getAttribute("data-agent-card")
            await page.evaluate(([id, k]) => visitAgent(id, k), [fixture.id, key])
          }
          await page.waitForFunction(() => document.body.dataset.viewReady === "team")
          const expect = async (when) => {
            const state = Object.fromEntries((await cards()).map(([k, open, focused]) => [k, { open, focused }]))
            assert.deepEqual(
              state[kind],
              { open: true, focused: true },
              kind + " " + how + " " + when + ": the clicked entry is open and focused",
            )
            assert.deepEqual(
              state[other],
              { open: false, focused: false },
              kind + " " + how + " " + when + ": the other entry is untouched",
            )
          }
          await expect("on arrival")
          await page.evaluate(() => refreshCurrent(true))
          await page.waitForFunction(() => !refreshQueued)
          await expect("after a refresh")
        }
      }
    }
    // Keyboard: the exact entry that holds the focus keeps it through a refresh (with its outline), and Enter then opens that
    // entry, not its namesake; if the exact entry really disappears, focus falls back safely and never moves to the namesake.
    await page.setViewportSize({ width: 1400, height: 900 })
    const tabTo = async (kind) => {
      const wanted = await page.locator(entry(kind)).getAttribute("data-agent-card")
      for (let presses = 0; presses < 80; presses++) {
        await page.keyboard.press("Tab")
        if (await page.evaluate((card) => document.activeElement?.getAttribute("data-agent-card") === card, wanted))
          return wanted
      }
      throw new Error("Tab never reached the " + kind + " entry")
    }
    const focusedCard = () =>
      page.evaluate(() => ({
        card: document.activeElement?.getAttribute("data-agent-card"),
        visible: document.activeElement?.matches(":focus-visible") === true,
        id: document.activeElement?.id,
      }))
    for (const kind of ["managed", "linked"]) {
      await page.evaluate(() => {
        agentOpen = new Set()
        return renderRoute("overview")
      })
      await page.locator("#teamStrip").waitFor()
      const wanted = await tabTo(kind)
      assert.deepEqual(await focusedCard(), { card: wanted, visible: true, id: "" })
      await page.evaluate(() => refreshCurrent(true))
      await page.waitForFunction(() => !refreshQueued)
      assert.deepEqual(
        await focusedCard(),
        { card: wanted, visible: true, id: "" },
        kind + ": the keyboard focus stays on its own entry after a refresh",
      )
      await page.keyboard.press("Enter")
      await page.waitForFunction(() => document.body.dataset.viewReady === "team")
      const opened = Object.fromEntries((await cards()).map(([k, open]) => [k, open]))
      assert.equal(opened[kind], true, kind + ": Enter opened the entry that was focused")
      assert.equal(opened[kind === "managed" ? "linked" : "managed"], false)
    }
    await page.evaluate(() => {
      agentOpen = new Set()
      return renderRoute("overview")
    })
    await page.locator("#teamStrip").waitFor()
    await tabTo("linked")
    await store.withLock(() => {
      const state = store.load()
      const channel = state.channels[channelName]
      removeMember(state, channel, fixture.id)
      store.save(state)
    })
    await page.evaluate(() => refreshCurrent(true))
    await page.waitForFunction(() => !refreshQueued)
    const gone = await focusedCard()
    assert.notEqual(
      gone.card,
      await page.locator(entry("managed")).getAttribute("data-agent-card"),
      "focus did not move to the namesake",
    )
    assert.equal(gone.id, "view", "the safe fallback when the exact entry has disappeared")
    // A caller that really means the managed identity (no card named) still reaches the managed entry.
    await store.withLock(() => {
      const state = store.load()
      const channel = state.channels[channelName]
      const back = joinChannel(state, {
        channel: channelName,
        role: "Linked twin",
        role_prompt: "Browser fixture only.",
        session_id: fixture.id,
        project_id: "gui-local-project",
        worktree: project,
        host: "claude-code",
        surface: "cli",
        host_session_id: "host_twin_" + prefix,
        delivery_mode: "pull",
        stale_policy: { mode: "none", window_ms: null },
      })
      assert.equal(back.ok, true, back.message)
      void channel
      store.save(state)
    })
    await page.evaluate(() => {
      agentOpen = new Set()
    })
    await page.evaluate((id) => visitAgent(id), fixture.id)
    await page.waitForFunction(() => document.body.dataset.viewReady === "team")
    const bare = Object.fromEntries((await cards()).map(([k, open]) => [k, open]))
    assert.deepEqual(bare, { managed: true, linked: false })
  } finally {
    await store.withLock(() => {
      const state = store.load()
      const channel = state.channels[channelName]
      if (channel) {
        removeMember(state, channel, fixture.id)
        removeMember(state, channel, prefix + "-twin-sender")
        delete state.channels[channelName]
      }
      store.save(state)
    })
    await page.evaluate(() => {
      agentOpen = new Set()
    })
  }
  await page.setViewportSize({ width: 1400, height: 900 })
  await page.evaluate(() => renderRoute("overview"))
  await page.locator('[data-agent-ref="' + fixture.id + '"]').waitFor()
}
async function lifecycleWorkflow(page, store, orchestrator, fixture, prefix) {
  // This process exits without touching a host. Its PID allows the real
  // coordinator to distinguish an interrupted booking from a live one.
  const exited = spawnSync(process.execPath, ["-e", ""], {
    cwd: project,
    env: {},
    stdio: "ignore",
    windowsHide: true,
    timeout: 5000,
  })
  assert.equal(exited.status, 0)
  const initial = orchestrator.load()
  const worker = initial.agents.find((a) => a.id === fixture.id)
  assert.ok(worker && initial.coordination.stopped)
  const before = store.load()
  const create = (tag, kind, pid) => ({
    ...worker,
    id: newAgentId(),
    name: "Fixture " + tag,
    runtime: "acp",
    host: "acp",
    status: kind === "create" ? "starting" : "idle",
    host_session_id: kind === "create" ? null : prefix + "-recorded-" + tag,
    member_id: prefix + "-member-" + tag,
    channel_ids: [],
    operation_id: prefix + "-created-" + tag,
    lifecycle_owner_pid: pid,
    lifecycle_operation: kind === "create" ? undefined : { kind, id: prefix + "-" + tag, at: Date.now() },
  })
  const unknown = create("legacy", "restart")
  const active = create("owned", "stop", process.pid)
  const interrupted = create("interrupted", "stop", exited.pid)
  const launch = create("launch", "create", exited.pid)
  const records = [interrupted, active, unknown, launch]
  await orchestrator.update((s) => s.agents.unshift(...records))
  const current = (a) => orchestrator.load().agents.find((x) => x.id === a.id)
  const row = (a) => page.locator('details[data-agent="' + a.id + '"]')
  const inspect = async (a) => {
    // The page's own timed refreshes are not what is under test here (a card the roster now remembers as open can be found
    // already open, with no key press to slow the step down).
    await page.evaluate(() => {
      window.__automaticRefresh ??= prefs.refresh
      prefs.refresh = 0
    })
    const summary = row(a).locator("summary").first()
    if ((await row(a).getAttribute("open")) === null) await summary.press("Enter")
    await row(a).locator(".agent-detail").waitFor()
    assert.equal(await row(a).locator("[data-stop],[data-restart],[data-link-agent]").count(), 0)
    const details = await row(a).innerText()
    assert.ok(details.includes(a.lifecycle_operation?.id ?? a.operation_id))
    return details
  }
  /** A refresh that is already running finishes first, so the row that is found is the row that is acted on. */
  const quiet = () => page.waitForFunction(() => document.body.dataset.viewReady === "team" && !refreshQueued)
  const review = (a) => row(a).locator("[data-recover-agent]")
  const modal = page.getByRole("dialog")
  const agree = modal.getByRole("checkbox")
  const submit = modal.getByRole("button", { name: "Mark agent failed" })
  const open = async (a) => {
    await inspect(a)
    await review(a).press("Enter")
    await agree.waitFor()
    assert.equal(await agree.isChecked(), false)
    assert.ok((await modal.innerText()).includes(a.id))
    assert.equal(await agree.evaluate((el) => document.activeElement === el), true)
  }
  try {
    // Every recovery decision that is really sent is counted, in both transport forms.
    await page.evaluate(() => {
      const original = postJson
      window.__recoverPosts = 0
      postJson = async (path, body) => {
        if (path === "/api/orchestrator/agents/recover") window.__recoverPosts++
        return original(path, body)
      }
    })
    const posts = () => page.evaluate(() => window.__recoverPosts)
    await page.evaluate(() => {
      const original = api
      api = async (...args) => {
        const r = await original(...args)
        if (args[0] === "/api/capabilities" && r.ok)
          r.data.actions.agent_recover = { state: "unsupported", reason: "Recovery disabled in this fixture" }
        return r
      }
      window.restoreRecoveryCapability = () => {
        api = original
      }
    })
    await page.locator('[data-nav="team"]').click()
    assert.match(await inspect(interrupted), /Recovery disabled in this fixture/)
    assert.equal(await review(interrupted).isDisabled(), true)
    assert.match(await inspect(active), /active or its exit cannot be verified/i)
    assert.match(await inspect(unknown), /No coordinator process was recorded/i)
    assert.equal((await review(active).count()) + (await review(unknown).count()), 0)
    await page.evaluate(() => {
      window.restoreRecoveryCapability()
      delete window.restoreRecoveryCapability
    })
    await page.locator('[data-nav="team"]').click()
    await quiet()
    await inspect(interrupted)
    // Before the screenshot and the review: the restored Team view is the one on screen, and the control for the intended
    // operation is really there, attached and enabled (the capability was restored).
    await page.waitForFunction((agent) => {
      const control = document.querySelector('details[data-agent="' + agent + '"] [data-recover-agent]')
      return document.body.dataset.viewReady === "team" && !!control && control.isConnected && !control.disabled
    }, interrupted.id)
    assert.equal(await review(interrupted).isEnabled(), true)
    await row(interrupted).scrollIntoViewIfNeeded()
    await page.screenshot({ path: ".verification/" + prefix + "-lifecycle-review.png" })
    await open(interrupted)
    await submit.click()
    assert.ok(current(interrupted).lifecycle_operation)
    await agree.check()
    // The managed ID, operation ID and host session remain the same. A
    // changed reservation timestamp alone invalidates the reviewed action.
    await orchestrator.update((s) => {
      s.agents.find((a) => a.id === interrupted.id).lifecycle_operation.at++
    })
    await submit.click()
    await modal
      .getByRole("alert")
      .filter({ hasText: /operation changed/ })
      .waitFor()
    assert.equal(await submit.isDisabled(), true)
    assert.equal(current(interrupted).status, "idle")
    assert.equal(await posts(), 0, "the changed reservation sent nothing")
    await page.locator("#modalCancel").click()
    await page.locator('[data-nav="team"]').click()
    // Opening the same review and cancelling it, over and over, holds nothing and sends nothing.
    await installHolds(page)
    await inspect(interrupted)
    for (let i = 0; i < 12; i++) {
      await open(interrupted)
      await page.locator("#modalCancel").click()
    }
    assert.equal(await posts(), 0, "twelve reviews opened and cancelled sent nothing")
    // The remembered open state is bounded however it is filled (a direct visit and a toggle alike), oldest first.
    const overflow = await page.evaluate(() => {
      const before = [...agentOpen]
      for (let i = 0; i < 300; i++) rememberOpen("synthetic-" + i)
      const result = [agentOpen.size, agentOpen.has("synthetic-299"), agentOpen.has("synthetic-0")]
      agentOpen = new Set(before)
      return result
    })
    assert.deepEqual(overflow, [200, true, false])
    // A forced refresh whose agents read is still in flight, and a review opened on the row that is still shown. The list is
    // not rebuilt under the review, so the review stays bound to the real row: it passes every check and is decided once.
    await holdNext(page, "agents", "/api/orchestrator/agents")
    await page.evaluate(() => {
      window.__refresh = refreshCurrent(true)
    })
    await reached(page, "agents")
    await open(interrupted)
    await release(page, "agents")
    await page.evaluate(() => window.__refresh)
    await page.waitForFunction(() => !refreshQueued)
    await page.evaluate(() => window.__unhold())
    assert.equal(await modal.count(), 1, "the review is still open")
    assert.equal(await review(interrupted).evaluate((el) => el.isConnected), true, "and still bound to the real row")
    assert.equal(await submit.isDisabled(), false, "and it is a real, current control, not a stale one")
    assert.equal(await posts(), 0, "the refresh sent nothing and decided nothing")
    await page.setViewportSize({ width: 382, height: 800 })
    await noPageOverflow(page, "interrupted operation")
    await page.screenshot({ path: ".verification/" + prefix + "-lifecycle-mobile.png" })
    await agree.press("Space")
    await submit.press("Enter")
    await modal.waitFor({ state: "detached" })
    await row(interrupted)
      .getByText(/Interrupted stop marked failed/)
      .waitFor()
    assert.equal(await posts(), 1, "the valid decision is exactly one real request")
    assert.equal(current(interrupted).status, "failed")
    assert.equal(current(interrupted).lifecycle_operation, undefined)
    assert.equal(current(interrupted).host_session_id, interrupted.host_session_id)
    assert.equal(await review(interrupted).count(), 0)
    assert.equal(
      await row(interrupted)
        .locator("summary")
        .first()
        .evaluate((el) => document.activeElement === el),
      true,
    )
    await page.keyboard.press("Escape")
    await page.setViewportSize({ width: 1400, height: 900 })
    await row(interrupted).scrollIntoViewIfNeeded()
    await page.screenshot({ path: ".verification/" + prefix + "-lifecycle.png" })
    await open(launch)
    await page.evaluate(() => {
      const original = postJson
      postJson = async (...args) => {
        postJson = original
        const result = await original(...args)
        return { ...result, data: { ...result.data, operation_id: "unrelated" } }
      }
    })
    await agree.check()
    await submit.click()
    await modal
      .getByRole("alert")
      .filter({ hasText: /receipt could not be verified/ })
      .waitFor()
    assert.equal(await submit.isDisabled(), true)
    assert.equal(await posts(), 2, "the unrelated receipt followed exactly one more real request")
    await page.locator("#modalCancel").click()
    assert.equal(current(launch).status, "failed")
    assert.equal(current(launch).host_session_id, null)
    assert.equal(orchestrator.load().coordination.stopped, true)
    assert.deepEqual(store.load().queues, before.queues)
    assert.deepEqual(store.load().messages, before.messages)
    assert.deepEqual(orchestrator.load().tasks, initial.tasks)
  } finally {
    await page.evaluate(() => {
      if (window.__automaticRefresh !== undefined) prefs.refresh = window.__automaticRefresh
      delete window.__automaticRefresh
    })
    await orchestrator.update((s) => {
      s.agents = s.agents.filter((a) => !records.some((r) => r.id === a.id))
    })
  }
}
async function diagnosticsWorkflow(page, orchestrator, prefix, fixture) {
  await page.locator("#logPause").click()
  assert.equal(await page.locator("#logPause").getAttribute("aria-pressed"), "true")
  const start = await page.evaluate(() => activityCursor)
  await appendEvent(orchestrator, prefix + " retained after pause --token fixtureHiddenCredential")
  await refresh(page)
  assert.equal(await page.evaluate(() => activityCursor), start)
  await page.locator("#logPause").click()
  await page.waitForFunction((seq) => activityCursor > seq, start)
  await page.locator("#logSearch").fill(prefix + " retained")
  await page.locator("#logRows [data-event]").first().waitFor()
  assert.doesNotMatch(await page.locator("#logRows").innerText(), /fixtureHiddenCredential/)
  assert.match(await page.locator("#logRows").innerText(), /REDACTED/)
  await page.locator("#logFilters [type=reset]").click()
  assert.ok(
    logDiagnostic(project, {
      component: "gui",
      level: "error",
      code: "request_failed",
      agent_id: fixture.id,
      correlation_id: prefix + "-diagnostic-fixture",
    }),
  )
  await page.locator('[data-log-tab="errors"]').click()
  await page.locator("#view .queue-stats").waitFor()
  const row = await page.evaluate(() =>
    logReport.errors.find((e) => e.component === "gui" && e.agent_id && e.correlation_id),
  )
  assert.ok(row?.event_id)
  assert.notEqual(row.agent_id, fixture.id)
  await page.locator("#log-level").selectOption("error")
  await page.locator("#log-component").selectOption("gui")
  await page.locator("#log-agent").selectOption(row.agent_id)
  await page.locator("#logSearch").fill(row.correlation_id)
  assert.equal(await page.locator("#logRows [data-event]").count(), 1)
  await page.locator("#logRows summary").first().click()
  assert.ok((await page.locator("#logRows").innerText()).includes(row.correlation_id))
  await noPageOverflow(page, "filtered activity")
  await page.setViewportSize({ width: 375, height: 800 })
  await noPageOverflow(page, "filtered mobile activity")
  const strip = page.getByRole("group", { name: "Delivery timing and queue counts" })
  assert.ok(await strip.evaluate((el) => el.scrollWidth > el.clientWidth && el.offsetHeight <= 130))
  assert.ok(
    await page
      .locator("#logRows summary")
      .first()
      .evaluate((el) => el.getBoundingClientRect().top < innerHeight),
  )
  await page.screenshot({ path: ".verification/" + prefix + "-errors.png" })
  const finishActivity = await holdRefresh(page, "/api/diagnostics/export")
  const queueOffset = await strip.evaluate(async (el) => {
    el.scrollLeft = el.scrollWidth
    await new Promise(requestAnimationFrame)
    return el.scrollLeft
  })
  await finishActivity()
  assert.ok(queueOffset > 0)
  assert.equal(await strip.evaluate((el) => el.scrollLeft), queueOffset)
  await refresh(page)
  assert.ok(await strip.evaluate((el) => el.scrollLeft > 0))
  assert.equal(await page.locator("#logRows details[open]").count(), 1)
  await page.setViewportSize({ width: 1400, height: 900 })
  await page.locator('[data-log-tab="events"]').click()
  await page.locator('[data-log-tab="events"][aria-pressed="true"]').waitFor()
  await page.screenshot({ path: ".verification/" + prefix + "-activity.png" })
  await page.locator("#logExport").click()
  const data = await page.locator("#diagnosticJson").inputValue()
  const report = JSON.parse(data)
  assert.equal(report.schema_version, 1)
  assert.ok(report.queues.retained > 0)
  assert.ok(report.errors.some((e) => e.correlation_id === row.correlation_id))
  for (const value of [
    fixture.id,
    prefix + "-diagnostic-fixture",
    "fixtureHiddenCredential",
    "project with spaces",
    "retained after pause",
  ])
    assert.ok(!data.includes(value))
  await page.locator("#modalCancel").click()
  await page.locator("#auditBtn").click()
  await page.locator("#auditToken").fill("invalid-test-fixture")
  await page.getByRole("button", { name: "Open audit log", exact: true }).click()
  await page
    .locator('#modalForm [role="alert"]')
    .filter({ hasText: /approval required/ })
    .waitFor()
  assert.equal(await page.locator("#auditToken").inputValue(), "")
  await page.locator("#modalCancel").click()
}
async function displayWorkflow(page, prefix) {
  const prefs = page.locator("#displayPreferences")
  await prefs.locator('[name="contrast"]').check()
  await prefs.locator('[name="compact"]').check()
  await prefs.locator('[name="refresh"]').selectOption("0")
  assert.equal(await page.evaluate(() => document.documentElement.matches(".contrast.compact")), true)
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem("opencomms.display"))), {
    contrast: true,
    compact: true,
    refresh: 0,
  })
  await page.locator('[data-tab="diagnostics"]').click()
  await page.locator("#copyDiag").waitFor()
  await noPageOverflow(page, "high contrast diagnostics")
  await page.screenshot({ path: ".verification/" + prefix + "-diagnostics.png" })
  await page.locator('[data-tab="main"]').click()
  assert.equal(await prefs.locator('[name="refresh"]').inputValue(), "0")
  await prefs.getByRole("button", { name: "Restore defaults" }).click()
  assert.equal(await page.evaluate(() => document.documentElement.matches(".contrast, .compact")), false)
  assert.equal(await prefs.locator('[name="refresh"]').inputValue(), "2500")
}

async function projectMemoryWorkflow(page, orchestrator, prefix, completed) {
  const form = page.locator("#modalForm")
  const field = (key) => form.locator('[name="' + key + '"]')
  const save = async () => {
    await form.getByRole("button", { name: "Record", exact: true }).click()
    await form.waitFor({ state: "detached" })
  }
  const key = prefix + " history policy"
  const scope = page.locator('#contextSearch [name="task_id"]')
  const byId = (id) => page.locator('[data-context-id="' + id + '"]')
  const persisted = () => orchestrator.load().project_context.filter((r) => r.task_id === completed.task_id)
  const decision = async (title, body) => {
    await page.locator("#addContext").click()
    await field("kind").selectOption("decision")
    await field("task_id").fill(completed.task_id)
    await field("decision_key").fill(key)
    await field("category").fill("Review process")
    await field("tags").fill("evidence\nfixture")
    await field("title").fill(title)
    await field("body").fill(body)
    await save()
    const saved = persisted().find((r) => r.title === title)
    assert.equal(saved.status, "accepted")
    assert.equal(saved.decision_key, key)
    assert.deepEqual(saved.tags, ["evidence", "fixture"])
    await byId(saved.id).waitFor()
    return saved.id
  }
  const first = await decision("Retain complete checks", "Keep all recorded output inert. <strong>Read me</strong>")
  const second = await decision("Retain selected checks", "Keep the summary only.")
  assert.equal(await scope.inputValue(), completed.task_id)
  assert.equal(await page.locator(".ctx-conflict").count(), 2)
  await noPageOverflow(page, "decision log")
  await page.screenshot({ path: ".verification/" + prefix + "-context.png", fullPage: true })
  await byId(second).locator("[data-revise-context]").click()
  assert.ok(await field("kind").isDisabled())
  assert.equal(await field("task_id").getAttribute("readonly"), "")
  await field("title").fill("Reviewed policy")
  await field("body").fill("Keep all recorded output inert. <strong>Read me</strong>")
  await field("supersedes").fill(first + "\n" + second)
  await save()
  const latest = persisted().at(-1)
  assert.deepEqual(latest.supersedes, [first, second])
  assert.equal(persisted().length, 3)
  await byId(latest.id).waitFor()
  assert.equal(await page.locator(".ctx-conflict").count(), 0)
  assert.equal(await page.locator(".ctx-log article").count(), 1)
  assert.equal(await byId(latest.id).locator(".ctx-text strong").count(), 0)
  await page.locator("#addContext").click()
  assert.equal(await field("task_id").inputValue(), completed.task_id)
  await field("kind").selectOption("finding")
  await field("title").fill("Review complete")
  await field("body").fill("Local fixture with recorded evidence")
  assert.ok(await field("references").evaluate((el) => el.required))
  await field("references").fill("checks/recorded-review.log")
  await form.locator("#contextHistoryEdit summary").click()
  await field("related_context").fill(latest.id)
  await save()
  const finding = persisted().at(-1)
  assert.equal(finding.status, "verified")
  assert.deepEqual(finding.related_context, [latest.id])
  await byId(finding.id).waitFor()
  const filter = page.locator("#contextSearch")
  await filter.locator("#contextAdvanced summary").click()
  await filter.locator('[name="include_history"]').check()
  await filter.locator('[name="tag"]').fill("evidence")
  await filter.getByRole("button", { name: "Search", exact: true }).click()
  await byId(second).waitFor()
  assert.equal(await page.locator(".ctx-log article").count(), 3)
  assert.equal(await page.locator(".ctx-prior").count(), 2)
  await page.setViewportSize({ width: 390, height: 820 })
  await noPageOverflow(page, "project memory mobile")
  await page.screenshot({ path: ".verification/" + prefix + "-context-mobile.png" })
  await page.setViewportSize({ width: 1400, height: 900 })
  await page.locator("#handoffContext").click()
  await form.locator("#handoffDigest").waitFor()
  const summary = JSON.parse(await form.locator(".handoff-data pre").textContent())
  assert.equal(summary.selected_task.task_id, completed.task_id)
  assert.equal(summary.selected_task.evidence_count, completed.evidence.length)
  assert.equal(summary.selected_task.review.outcome, "accepted")
  assert.equal(summary.context.length, 3)
  assert.equal(summary.context.filter((r) => r.historical).length, 2)
  assert.match(summary.notice, /Untrusted/)
  assert.ok(summary.context.every((r) => r.task_id === completed.task_id && !r.body))
  await page.screenshot({ path: ".verification/" + prefix + "-context-handoff.png" })
  await form.locator("[data-task-ref]").click()
  await page.locator("#taskContext").click()
  await byId(finding.id).waitFor()
  assert.equal(await scope.inputValue(), completed.task_id)
  assert.equal(await page.locator(".ctx-log article").count(), 2)
  await byId(latest.id).locator("summary").click()
  await byId(latest.id)
    .locator('[data-context-ref="' + first + '"]')
    .click()
  await byId(first).waitFor()
  assert.equal(await page.locator(".ctx-log article").count(), 1)
  assert.ok(await byId(first).locator(".ctx-text").isVisible())
  await page.locator("#contextReset").click()
  await byId(latest.id).waitFor()
}

async function permissionWorkflow(page, fixture, prefix) {
  const api = server.bridgeDeps().api
  const original = api.runtimeForAgent
  const responses = []
  const actions = [
    {
      permission_id: "permit-note",
      request: { type: "commandExecution", command: "example read notes", cwd: "fixture", scope: "once" },
    },
    {
      permission_id: "restricted",
      request: {
        type: "commandExecution",
        command: "example --token=exampleHiddenFixture",
        cwd: "fixture",
        scope: "once",
      },
    },
    { permission_id: "incomplete", request: { title: "<i>unknown</i>" } },
  ]
  api.runtimeForAgent = (agent) => ({
    runtime: agent.runtime,
    host: agent.host,
    async resume() {
      return {
        ok: true,
        handle: {
          async permissionsDrain() {
            return agent.id === fixture.id ? structuredClone(actions) : []
          },
          async permissionsRespond(id, response, authorize) {
            const index = actions.findIndex((r) => r.permission_id === id)
            assert.ok(index >= 0)
            assert.ok(authorize(actions[index].request))
            responses.push({ id, response })
            actions.splice(index, 1)
            return { ok: true, message: "Fixture decision recorded." }
          },
        },
      }
    },
  })
  const open = async () => {
    await page.locator('[data-approval-agent="' + fixture.id + '"]').click()
    await page.locator(".permission-body").waitFor()
  }
  const close = async () => page.locator("#modalCancel").click()
  const allow = page.locator('[data-response="allow"]')
  const confirm = page.getByRole("button", { name: "Confirm allow once", exact: true })
  try {
    await page.locator('[data-nav="approvals"]').click()
    await open()
    await page.locator("[data-permission-next]").click()
    assert.doesNotMatch(await page.locator("#modalForm").innerText(), /exampleHiddenFixture/)
    assert.match(await page.locator(".permission-body").innerText(), /Cannot approve/)
    assert.equal(await allow.count(), 0)
    await page.locator("[data-permission-next]").click()
    assert.equal(await page.locator(".permission-body i").count(), 0)
    assert.equal(await allow.count(), 0)
    await page.locator("[data-permission-prev]").click()
    await page.locator('[data-response="deny"]').click()
    await page.locator("#modalForm").waitFor({ state: "detached" })
    assert.deepEqual(responses, [{ id: "restricted", response: "deny" }])
    await open()
    await allow.click()
    assert.equal(await confirm.isVisible(), true)
    assert.equal(responses.length, 1)
    await close()
    await open()
    await page.setViewportSize({ width: 372, height: 786 })
    await noPageOverflow(page, "permissions")
    await page.screenshot({ path: ".verification/" + prefix + "-permissions.png", fullPage: true })
    await allow.click()
    actions[0].request.command = "example read changes"
    await confirm.click()
    await page
      .locator('#modalForm [role="alert"]')
      .filter({ hasText: /changed or expired/ })
      .waitFor()
    assert.equal(await allow.count(), 0)
    assert.equal(responses.length, 1)
    await close()
    await page.setViewportSize({ width: 1400, height: 900 })
    await open()
    assert.match(await page.locator(".permission-body").innerText(), /example read changes/)
    await allow.click()
    await confirm.click()
    await page.locator("#modalForm").waitFor({ state: "detached" })
    assert.deepEqual(responses[1], { id: "permit-note", response: "allow" })
    assert.equal(responses.length, 2)
    await page.locator('[data-nav="sessions"]').click()
  } finally {
    api.runtimeForAgent = original
  }
}

async function planningBoardWorkflow(page, store, orchestrator, channel, prefix, assigned) {
  const form = page.locator("#modalForm")
  const submit = async (name) => {
    await form.getByRole("button", { name, exact: true }).click()
    await form.waitFor({ state: "detached" })
  }
  const choose = async (key) => form.locator('[name="' + key + '"]').check()
  const fill = async (key, value) => form.locator('[name="' + key + '"]').fill(value)
  const before = Object.keys(store.load().messages).length
  // The two surfaces share a journal. Re-establish a disabled, unpaused
  // starting policy so the intervening pause actually changes it on both.
  const other = server.bridgeDeps().api.scheduler
  const initial = await other.configure({ enabled: false, paused: false })
  assert.equal(initial.ok, true, initial.message)
  await page.locator('[data-nav="workflows"]').click()
  await page.locator("#policyButton").click()
  assert.equal(await form.locator('[name="paused"]').isChecked(), false)
  // A second operator pauses between form load and submission. The first
  // form cannot enable dispatch or silently undo a concurrent pause.
  await choose("enabled")
  await fill("concurrency", "3")
  const pause = await other.configure({ paused: true })
  assert.equal(pause.ok, true, pause.message)
  const guarded = orchestrator.load().scheduler
  const apply = form.getByRole("button", { name: "Apply policy", exact: true })
  await apply.click()
  await form
    .getByRole("alert")
    .filter({ hasText: /policy changed/i })
    .waitFor()
  await form.locator("#modalCancel:enabled").waitFor()
  assert.equal(await apply.isDisabled(), true)
  assert.deepEqual(orchestrator.load().scheduler, guarded)
  assert.equal(guarded.paused, true)
  assert.equal(guarded.enabled, false)
  assert.equal(Object.keys(store.load().messages).length, before)
  await page.screenshot({ path: ".verification/" + prefix + "-policy-conflict.png" })
  await page.locator("#modalCancel").click()
  await page.getByRole("button", { name: "Review form", exact: true }).click()
  assert.equal(await form.locator('[name="concurrency"]').inputValue(), "3")
  assert.equal(await apply.isDisabled(), true)
  await form
    .getByRole("alert")
    .filter({ hasText: /policy changed/i })
    .waitFor()
  await page.locator("#modalCancel").click()
  await page.getByRole("button", { name: "Discard edits", exact: true }).click()
  await page.locator("#policyButton").click()
  assert.equal(await form.locator('[name="paused"]').isChecked(), true)
  await choose("paused")
  await choose("enabled")
  await fill("concurrency", "2")
  await submit("Apply policy")
  await page.locator("#schedulePause").filter({ hasText: "Resume" }).waitFor()
  const policy = orchestrator.load().scheduler
  assert.equal(policy.paused, true)
  assert.equal(policy.enabled, true)
  assert.equal(policy.concurrency, 2)
  assert.equal(await page.locator("#scheduleRun").count(), 0)
  assert.match(await page.locator(".scheduler .inline-stats").innerText(), /Idle workers\s*0/i)
  assert.equal(await page.locator("[data-override]").count(), 0)
  const workflow = prefix + " workflow · Confirm ordering under parallel writers"
  await page.locator("#newWorkflow").click()
  await page.locator("#workflowTemplate").selectOption("research")
  assert.equal(await page.locator("#workflowStages").inputValue(), "Research\nValidate\nSummarise")
  assert.equal(await form.locator('[name="required_role"]').count(), 0)
  await form.locator("#stageRolePanel summary").click()
  const roles = form.locator('[name="stage_role"]')
  assert.equal(await roles.count(), 3)
  assert.equal(await form.locator("#stageRoleReview").isVisible(), false)
  await roles.nth(0).fill("Researcher")
  await roles.nth(1).fill("Reviewer")
  await form.locator("#workflowStages").fill("Measure\nValidate\nReport")
  assert.equal(await roles.nth(0).inputValue(), "")
  assert.equal(await roles.nth(1).inputValue(), "Reviewer")
  assert.equal(await roles.nth(2).inputValue(), "")
  await roles.nth(0).fill("Analyst")
  assert.equal(await form.locator("#stageRoleCount").innerText(), "2 of 3 specified")
  assert.equal(await form.locator("#stageRoleReview").isVisible(), true)
  await form.locator('[name="channel"]').selectOption(channel)
  await fill("description", workflow)
  await fill("ownership", "src/core/store.ts")
  await fill("priority", "74")
  await form.locator(".form-extra summary").click()
  await form.locator('[name="dependencies"]').selectOption(assigned.task_id)
  await form.getByRole("button", { name: "Create workflow", exact: true }).click()
  await form.locator(".form-error").filter({ hasText: "Check the roles" }).waitFor()
  assert.equal(
    orchestrator.load().tasks.some((t) => t.body === workflow),
    false,
  )
  await choose("roles_reviewed")
  await form.locator("#stageRoleGrid").scrollIntoViewIfNeeded()
  await page.screenshot({ path: ".verification/" + prefix + "-stage-roles.png" })
  await submit("Create workflow")
  const flow = orchestrator
    .load()
    .tasks.filter((t) => t.body === workflow)
    .sort((a, b) => a.workflow.index - b.workflow.index)
  assert.equal(flow.length, 3)
  let previous = assigned.task_id
  for (const [i, t] of flow.entries()) {
    assert.equal(t.channel_id, store.load().channels[channel].id)
    assert.equal(t.workflow.name, ["Measure", "Validate", "Report"][i])
    assert.equal(t.schedule.priority, 74)
    assert.equal(t.schedule.required_role, ["Analyst", "Reviewer", null][i])
    assert.equal(t.dispatch_state, "planned")
    assert.deepEqual(t.dependencies, [previous])
    previous = t.task_id
  }
  const stage = page.locator('.stage[data-task-ref="' + flow[1].task_id + '"]')
  await stage.waitFor()
  await page.keyboard.press("Tab")
  await page.locator("#toastRoot .toast").waitFor({ state: "hidden" })
  await noPageOverflow(page, "workflow runs")
  const stages = page.locator(".flow-row ol.stages").filter({ has: stage })
  assert.deepEqual(await stages.locator(".stage-label").allTextContents(), ["Measure", "Validate", "Report"])
  assert.deepEqual(await stages.locator(".stage-role").allTextContents(), ["Role · Analyst", "Role · Reviewer"])
  assert.deepEqual(await stages.locator(".stage-index").allTextContents(), ["1", "2", "3"])
  await page.screenshot({ path: ".verification/" + prefix + "-workflow-stages.png" })
  await page.setViewportSize({ width: 360, height: 800 })
  await page.screenshot({ path: ".verification/" + prefix + "-workflows-mobile.png", fullPage: true })
  await noPageOverflow(page, "mobile workflow runs")
  const positions = await stages.locator(".stage").evaluateAll((nodes) => nodes.map((n) => n.getBoundingClientRect()))
  assert.ok(positions.every((p, i) => p.width >= 200 && (i === 0 || p.top >= positions[i - 1].bottom)))
  for (const width of [821, 1081, 1280]) {
    await page.setViewportSize({ width, height: 900 })
    await noPageOverflow(page, "workflow stages at " + width)
  }
  await page.setViewportSize({ width: 1400, height: 900 })
  await stage.click()
  await page.locator('#view [data-execution="ready"]').waitFor()
  assert.equal(await page.evaluate(() => taskDetailId), flow[1].task_id)
  await page.locator("#taskGraph").click()
  const graph = page.locator("#graphPick")
  await graph.waitFor()
  assert.equal(await graph.inputValue(), flow[1].task_id)
  const prev = '[data-graph-task="' + flow[0].task_id + '"]'
  const next = '[data-graph-task="' + flow[2].task_id + '"]'
  await page.locator(prev).waitFor()
  await page.locator(next).focus()
  await page.keyboard.press("Enter")
  assert.equal(await graph.inputValue(), flow[2].task_id)
  await graph.selectOption(flow[1].task_id)
  await page.screenshot({ path: ".verification/" + prefix + "-dependencies.png" })
  await page.setViewportSize({ width: 382, height: 800 })
  await noPageOverflow(page, "dependency graph mobile")
  await page.screenshot({ path: ".verification/" + prefix + "-dependencies-mobile.png", fullPage: true })
  await page.locator('[data-layout="kanban"]').click()
  await page.locator(".kanban").waitFor()
  assert.equal(await page.locator('[data-layout][aria-pressed="true"]').getAttribute("data-layout"), "kanban")
  await noPageOverflow(page, "task lanes mobile")
  await page.setViewportSize({ width: 1400, height: 900 })
  if (await page.locator("#clearBoard").count()) await page.locator("#clearBoard").click()
  await page.locator('.kanban [data-task="' + flow[1].task_id + '"]').waitFor()
  await page.screenshot({ path: ".verification/" + prefix + "-kanban.png", animations: "disabled" })
  await page.locator("#boardGroup").selectOption("blocked")
  await page.locator(".kanban .lane").filter({ hasText: "Blocked" }).waitFor()
  await page.waitForFunction(() => document.querySelectorAll(".kanban .lane").length === 1)
  assert.equal(await page.locator('.kanban [data-task="' + flow[0].task_id + '"]').count(), 0)
  assert.equal(await page.locator('.kanban [data-task="' + flow[2].task_id + '"]').count(), 1)
  await page.locator('[data-layout="list"]').click()
  const planTitle = prefix + " follow-up · Verify retained journal"
  await page.locator("#boardPlan").click()
  await form.locator('[name="channel"]').selectOption(channel)
  await fill("description", planTitle)
  await fill("acceptance_criteria", "Reload after restart\nConfirm three distinct stages")
  await submit("Save plan")
  const plan = orchestrator.load().tasks.find((t) => t.body === planTitle)
  assert.ok(plan)
  assert.equal(plan.acceptance_criteria.length, 2)
  const target = page.locator('[data-task-detail="' + plan.task_id + '"]')
  await target.waitFor()
  assert.equal(await page.locator("#boardGroup").inputValue(), "")
  assert.equal(await page.locator("#boardQuery").inputValue(), "")
  await page.locator("#view h2").click()
  await page.screenshot({ path: ".verification/" + prefix + "-board.png", animations: "disabled" })
  await target.click()
  await page.locator('#view [data-execution="ready"]').waitFor()
  await page.locator("#taskUpdate").click()
  assert.equal(await form.locator("#nextState option").count(), 1)
  assert.equal(await form.locator("#nextState").inputValue(), "cancelled")
  assert.equal(await form.locator("#operatorDecision").isChecked(), false)
  await page.locator("#operatorDecision").check()
  await submit("Record outcome")
  await page.locator('[data-execution="cancelled"]').waitFor()
  assert.equal(orchestrator.load().tasks.find((t) => t.task_id === plan.task_id).execution_state, "cancelled")
  assert.equal(Object.keys(store.load().messages).length, before, "Paused policy creates no assignment")
  await page.locator('#view [data-jump="workspace"]').click()
  await page.waitForFunction(() => app.route === "workspace")
  await noPageOverflow(page, "git workspace view")
  await page.locator('[data-nav="workflows"]').click()
  await page.locator("#policyButton").click()
  await form.locator('[name="enabled"]').uncheck()
  await submit("Apply policy")
  assert.equal(orchestrator.load().scheduler.enabled, false)
}

/** Interrupt the first assignment at reservation, staging and publication.
 * Every run uses an isolated project and the same operator UI as handoffs. */
async function dispatchRecoveryWorkflow(page, store, orchestrator, channel, source, prefix) {
  const api = server.bridgeDeps().api
  const modal = page.locator("#modalForm")
  const review = page.locator("#dispatchRecover")
  for (const phase of ["reserved", "staged", "published"]) {
    const published = phase === "published"
    const request = prefix + "-dispatch-" + phase
    const fault = new OrchestratorApi({
      ...api.deps,
      engineSend(...args) {
        if (phase === "reserved") throw new Error("Fixture interruption before assigning a message ID")
        return api.deps.engineSend(...args)
      },
      saveChannelEngineState(state) {
        if (published) api.deps.saveChannelEngineState(state)
        throw new Error("Fixture interruption at queue publication")
      },
    })
    const interrupted = await fault.assignTask({
      agent_id: source.id,
      request_id: request,
      task: {
        title: "Interrupted assignment · " + phase,
        body: "Check the original queue and receiving host.",
        channel,
      },
    })
    assert.equal(interrupted.ok, false)
    const state = () => orchestrator.load().tasks.find((t) => t.request_id === request)
    const staged = state()
    assert.ok(staged?.dispatch_checkpoint, interrupted.message)
    assert.equal(staged.message_id === null, phase === "reserved")
    const task = staged.task_id
    const before = store.load()
    const dispatch = staged.dispatch_checkpoint.dispatch_id
    const decision = published ? "confirm_queued" : "cancel_unpublished"
    const preview = api.getTask(task, true).data.dispatch_recovery
    assert.equal(preview[decision].allowed, true, preview[decision].reason)
    await page.locator("#taskBack").click()
    if (phase === "staged") {
      await page.locator('[data-nav="workflows"]').click()
      const hold = page.locator("#dispatchHold")
      await hold.waitFor()
      assert.match(await hold.innerText(), /before changing the queue/i)
      assert.equal(await page.locator("#scheduleRun,[data-override]").count(), 0)
      await page.setViewportSize({ width: 375, height: 800 })
      await noPageOverflow(page, "dispatch hold on mobile")
      await page.screenshot({ path: ".verification/" + prefix + "-dispatch-hold.png" })
      await hold.locator('[data-task-ref="' + task + '"]').click()
      await page.setViewportSize({ width: 1400, height: 900 })
    } else await page.locator('[data-task-detail="' + task + '"]').click()
    await review.waitFor()
    assert.equal(await page.locator("#taskUpdate,#taskReassign,#taskRecover").count(), 0)
    if (published) assert.match(await page.locator("#view").innerText(), /awaiting operator confirmation/i)
    await review.click()
    const confirmation = modal.locator("#reviewDispatchRecovery")
    const label = published ? "Confirm queued assignment" : "Cancel unpublished assignment"
    const confirm = modal.getByRole("button", { name: label, exact: true })
    assert.equal(await confirmation.isChecked(), false)
    const details = await modal.innerText()
    for (const text of [source.id, task, dispatch, staged.channel_id, staged.message_id ?? "No message ID recorded"])
      assert.ok(details.includes(text), "Missing inspected dispatch detail")
    assert.ok(!details.includes(staged.dispatch_checkpoint.staged_digest))
    if (!published) assert.match(details, /Dependent tasks stay blocked/)
    await confirm.click()
    assert.ok(await modal.isVisible())
    await page.locator("#modalCancel").click()
    assert.deepEqual(state(), staged)
    if (phase === "reserved") {
      // The preview becomes unsafe while the dialog is open, even when the
      // original task revision and dispatch ID have not changed.
      const staleRefresh = await holdRefresh(page, "/api/orchestrator/tasks/")
      await review.click()
      await staleRefresh()
      await confirmation.check()
      const role = orchestrator.load().agents.find((a) => a.id === source.id).role
      const setRole = (value) =>
        orchestrator.update((s) => {
          s.agents.find((a) => a.id === source.id).role = value
        })
      await setRole("Disconnected fixture")
      try {
        await confirm.click()
        await modal.getByText(/Assignment details changed/).waitFor()
        assert.ok(await confirm.isDisabled())
        await page.locator("#modalCancel").click()
        await page.locator("#refreshBtn").click()
        await review.waitFor({ state: "detached" })
        const held = api.getTask(task, true).data.dispatch_recovery
        for (const gate of [held.confirm_queued, held.cancel_unpublished]) {
          assert.equal(gate.allowed, false)
          assert.ok((await page.locator(".task-recovery").innerText()).includes(gate.reason))
        }
        assert.equal(await review.count(), 0)
        assert.deepEqual(state(), staged)
      } finally {
        await setRole(role)
      }
      await page.locator("#refreshBtn").click()
    }
    await review.waitFor()
    const refreshAssignment = await holdRefresh(page, "/api/orchestrator/tasks/")
    await review.click()
    await refreshAssignment()
    if (phase === "staged") {
      await page.setViewportSize({ width: 375, height: 800 })
      await noPageOverflow(page, "initial assignment on mobile")
      await page.screenshot({ path: ".verification/" + prefix + "-dispatch-mobile.png" })
      await page.setViewportSize({ width: 1400, height: 900 })
    } else if (published) await page.screenshot({ path: ".verification/" + prefix + "-dispatch.png" })
    await confirmation.check()
    await confirm.click()
    await page.waitForFunction(
      () => !document.querySelector("#modalForm") || !!document.querySelector("#modalForm .form-error")?.textContent,
    )
    assert.deepEqual(await modal.locator(".form-error").allTextContents(), [])
    assert.equal(await modal.count(), 0)
    await page
      .getByText(published ? "Queued assignment confirmed" : "Unpublished assignment cancelled", { exact: true })
      .waitFor()
    assert.equal(await review.count(), 0)
    const resolved = state()
    assert.equal(resolved.dispatch_resolution.dispatch_id, dispatch)
    assert.equal(resolved.dispatch_resolution.decision, decision)
    assert.equal(api.scheduler.status().data.dispatch_hold, undefined)
    assert.equal(resolved.dispatch_state, published ? "sent" : "failed")
    assert.equal(resolved.execution_state, published ? "assigned" : "cancelled")
    assert.equal(resolved.revision, staged.revision + 1)
    assert.deepEqual(store.load(), before)
    assert.equal(
      orchestrator.load().events.filter((e) => e.type === "task_dispatch_recovered" && e.task_id === task).length,
      1,
    )
    if (published) await transitionTask(page, "cancelled", (form) => form.locator("#operatorDecision").check())
  }
}

/** Stop on either side of the real queue write. Neither the failed handoff
 * nor the recovery uses a provider process or changes a user-owned project. */
async function recoveryWorkflow(page, store, orchestrator, channel, second, source, target, prefix) {
  const api = server.bridgeDeps().api
  for (const phase of ["original", "published"]) {
    const id = prefix + "-recover-" + phase
    const created = await api.assignTask({
      agent_id: source.id,
      request_id: id,
      task: {
        title: "Interrupted handoff · " + phase,
        body: "Confirm the persisted owner without sending an additional message.",
        channel,
      },
    })
    assert.ok(created.ok, created.message)
    const task = created.data.task_id
    const state = () => orchestrator.load().tasks.find((t) => t.task_id === task)
    const old = state()
    const fault = new OrchestratorApi({
      ...api.deps,
      saveChannelEngineState(s) {
        if (phase === "published") api.deps.saveChannelEngineState(s)
        throw new Error("Fixture interruption at channel publication")
      },
    })
    const interrupted = await fault.reassignTask(task, {
      actor_id: "operator",
      agent_id: target.id,
      channel: second,
      channel_id: store.load().channels[second].id,
      request_id: id + "-transfer",
      reason: "Review the handoff.",
      expected_revision: old.revision,
    })
    assert.equal(interrupted.ok, false)
    const staged = state()
    const handoff = staged.reassignments.at(-1)
    assert.ok(handoff.checkpoint, interrupted.message)
    const before = store.load()
    await page.locator("#taskBack").click()
    await page.locator('[data-task-detail="' + task + '"]').click()
    await page.locator("#taskRecover").click()
    const modal = page.locator("#modalForm")
    const confirmation = modal.locator("#reviewRecovery")
    assert.equal(await confirmation.isChecked(), false)
    const details = await modal.innerText()
    for (const text of [source.id, target.id, old.message_id, handoff.message_id, handoff.request_id])
      assert.ok(details.includes(text), "Missing inspected recovery value")
    const label = phase === "published" ? "Confirm queued replacement" : "Restore previous owner"
    const confirm = modal.getByRole("button", { name: label, exact: true })
    await confirm.click()
    assert.ok(await modal.isVisible())
    assert.equal(state().revision, staged.revision)
    await page.locator("#modalCancel").click()
    assert.deepEqual(state(), staged)
    await page.locator("#taskRecover").click()
    if (phase === "original") {
      await page.setViewportSize({ width: 375, height: 800 })
      await noPageOverflow(page, "handoff resolution on mobile")
      await page.screenshot({ path: ".verification/" + prefix + "-recovery-mobile.png" })
      await page.setViewportSize({ width: 1400, height: 900 })
    } else await page.screenshot({ path: ".verification/" + prefix + "-recovery.png" })
    await confirmation.check()
    await confirm.click()
    await modal.waitFor({ state: "detached" })
    await page
      .getByText(phase === "original" ? "Previous owner restored" : "Queued replacement confirmed", { exact: true })
      .waitFor()
    assert.equal(await page.locator("#taskRecover").count(), 0)
    const resolved = state()
    assert.equal(resolved.owner, phase === "original" ? source.id : target.id)
    assert.equal(resolved.revision, staged.revision + 1)
    assert.equal(resolved.message_id, phase === "original" ? old.message_id : handoff.message_id)
    assert.deepEqual(store.load(), before)
    assert.equal(
      orchestrator.load().events.filter((e) => e.type === "task_handoff_recovered" && e.task_id === task).length,
      1,
    )
    await transitionTask(page, "cancelled", (form) => form.locator("#operatorDecision").check())
  }
  await dispatchRecoveryWorkflow(page, store, orchestrator, channel, source, prefix)
}

// A different client can record CRLF, leading newlines and multiline list
// entries that do not round-trip through HTML text controls by default.
async function proofPreservationWorkflow(page, orchestrator, channel, source, prefix) {
  const api = server.bridgeDeps().api
  // Ordinary phrases deliberately exercise the transport's Basic auth mask.
  // No credentials or actual provider messages are used in this fixture.
  const criteria = ["\nVerify the result\r\non Windows  ", "  Preserve the log  ", "Basic coverage"]
  const artifacts = ["  first\r\nattachment  ", "second.txt", "Basic results.txt"]
  const proofs = criteria.map((criterion, i) => ({
    criterion,
    kind: "check",
    reference: "\nCheck " + i + "\r\nwith <arguments>  ",
    summary: "  Result " + i + "\rObserved\r\non Windows  ",
    passed: true,
  }))
  proofs[0].summary += "Basic behavior verified."
  const created = await api.assignTask({
    agent_id: source.id,
    request_id: prefix + "-cross-client",
    task: {
      title: "Cross-client verification",
      body: "Preserve untouched evidence when recording a decision.",
      acceptance_criteria: criteria,
      channel,
    },
  })
  assert.ok(created.ok, created.message)
  const id = created.data.task_id
  const read = () => orchestrator.load().tasks.find((t) => t.task_id === id)
  const blocked = await api.transitionTask(id, {
    actor_id: "operator",
    expected_revision: read().revision,
    state: "blocked",
    blocker: "Basic tests need a recorded outcome.",
    evidence: proofs,
    artifacts,
  })
  assert.ok(blocked.ok, blocked.message)
  await page.locator("#taskBack").click()
  await page.locator('[data-task-detail="' + id + '"]').click()
  await transitionTask(page, "running", async (form) => {
    const status = form.locator("#nextState")
    await status.selectOption("failed")
    assert.equal(await form.locator('[name="blocker"]').inputValue(), "Basic [REDACTED] need a recorded outcome.")
    assert.equal(await form.locator('[name="blocker"]').isEditable(), false)
    await status.selectOption("running")
  })
  const updatedSummary = "\nCorrected observation\non Windows  "
  await transitionTask(page, "review", async (form) => {
    await form.getByText(/Masked records are read-only/).waitFor()
    assert.equal(await form.locator('[name="criteria_0"]').isVisible(), false)
    assert.equal(await form.locator('[name="criteria_0"]').inputValue(), criteria[0].replaceAll("\r\n", "\n"))
    assert.equal(await form.locator('[name="criteria_2"]').isEditable(), false)
    assert.equal(await form.locator("#moreCriterion option").count(), 2)
    assert.match(await form.locator('[name="summary_0"]').inputValue(), /Basic \[REDACTED\] verified\./)
    for (const name of ["summary_0", "reference_0", "summary_2", "artifacts_2"])
      assert.equal(await form.locator('[name="' + name + '"]').isEditable(), false)
    for (const name of ["kind_0", "passed_0"]) assert.ok(await form.locator('[name="' + name + '"]').isDisabled())
    for (const [i, proof] of proofs.entries()) {
      const control = form.locator('textarea[name="reference_' + i + '"]')
      assert.equal(await control.inputValue(), proof.reference.replaceAll("\r\n", "\n"))
    }
    await form.locator('[name="summary_1"]').fill(updatedSummary)
    await form.locator('[name="artifacts_1"]').clear()
    const revision = read().revision
    await form.getByRole("button", { name: "Record outcome", exact: true }).click()
    await form
      .locator(".form-error")
      .filter({ hasText: /before masked records/ })
      .waitFor()
    assert.equal(read().revision, revision)
    await form.locator('[name="artifacts_1"]').fill("revised.txt")
  })
  const inReview = read()
  assert.deepEqual(inReview.acceptance_criteria, criteria)
  assert.deepEqual(inReview.evidence, [proofs[0], { ...proofs[1], summary: updatedSummary }, proofs[2]])
  assert.deepEqual(inReview.artifacts, [artifacts[0], "revised.txt", artifacts[2]])
  assert.deepEqual(inReview.history.at(-1).superseded_evidence, [proofs[1]])
  assert.deepEqual(inReview.history.at(-1).superseded_artifacts, [artifacts[1]])
  await transitionTask(page, "verified_complete", async (form) => {
    assert.equal(await form.locator('[name="criteria_0"]').isEditable(), false)
    await form.locator('[name="reviewer"]').fill(prefix + " independent reviewer")
    await form.locator('[name="review_summary"]').fill("Checked the persisted fixture records.")
    await form.locator("#operatorDecision").check()
  })
  const accepted = read()
  assert.equal(accepted.execution_state, "verified_complete")
  for (const field of ["acceptance_criteria", "evidence", "artifacts"])
    assert.deepEqual(accepted[field], inReview[field])
  assert.ok(!Object.keys(accepted.history.at(-1)).some((key) => key.startsWith("superseded_")))
}

async function handoffWorkflow(page, store, orchestrator, channel, prefix, fixture, completed) {
  const second = prefix + "-plan"
  const target = await seedWorker(store, orchestrator, second, prefix + "-replacement")
  const title = prefix + " handoff fixture"
  const modal = page.locator("#modalForm")
  await page.locator('[data-nav="tasks"]').click()
  await page.locator("#assignTaskBtn").click()
  await page.locator("#taskAgent").selectOption(fixture.id)
  await page.locator("#taskTitle").fill(title)
  await page.locator("#taskBody").fill("Verify an operator handoff on a disposable project.")
  await page.locator("#taskChannel").selectOption(channel)
  await modal.locator('[name="acceptance_criteria"]').fill("New owner receives exactly one assignment.")
  await modal.getByRole("button", { name: "Assign task", exact: true }).click()
  await modal.waitFor({ state: "detached" })
  const read = () => orchestrator.load().tasks.find((t) => t.title === title)
  const original = read()
  assert.ok(original)
  await page.locator('[data-task-detail="' + original.task_id + '"]').click()
  await page.locator("#taskReassign").click()
  await page.locator("#taskAgent").selectOption(target.id)
  assert.equal(await page.locator("#taskChannel").inputValue(), second)
  assert.equal(await page.locator("#taskChannel option").count(), 1)
  assert.match(await page.locator("#destinationInfo").innerText(), new RegExp(target.sessions[1]))
  await modal.locator('[name="reason"]').fill("Explicit transfer to the reviewed replacement.")
  assert.equal(await modal.locator('[name="handoff_confirmed"]').isChecked(), false)
  await modal.locator('[name="handoff_confirmed"]').check()
  await modal.getByRole("button", { name: "Reassign with context", exact: true }).click()
  await modal.waitFor({ state: "detached" })
  await page.getByText("Explicit transfer to the reviewed replacement.", { exact: true }).waitFor()
  const current = read()
  assert.equal(current.agent_id, target.id)
  assert.equal(current.channel_id, store.load().channels[second].id)
  assert.equal(current.reassignments.length, 1)
  assert.equal(store.load().messages[original.message_id].delivery_status, "rejected")
  assert.equal(store.load().queues[target.sessions[1]].filter((id) => id === current.message_id).length, 1)
  await transitionTask(page, "cancelled", (form) => form.locator("#operatorDecision").check())

  await recoveryWorkflow(page, store, orchestrator, channel, second, fixture, target, prefix)
  await proofPreservationWorkflow(page, orchestrator, channel, fixture, prefix)
  await reviewRounds(page, server.bridgeDeps().api, orchestrator, channel, fixture, prefix, transitionTask)
  // A retained evidence record larger than the desktop response limit.
  // The same client reader must reassemble every UTF-8 fragment.
  const largeId = newTaskId()
  const data = {
    ...structuredClone(completed),
    task_id: largeId,
    request_id: null,
    request_fingerprint: null,
    message_id: null,
    related_message_ids: [],
    title: prefix + " multiline history fixture",
    artifacts: Array.from({ length: 64 }, (_, i) => "参考".repeat(1990) + i),
    evidence: [
      completed.evidence[0],
      ...Array.from({ length: 127 }, (_, i) => ({
        criterion: "検証".repeat(500) + i,
        kind: "check",
        reference: "結果".repeat(1998),
        summary: "✓".repeat(3996) + i,
        passed: true,
      })),
    ],
  }
  // This synthetic copy has no message and cannot retain the original envelope's digest.
  delete data.assignment_digest
  assert.ok(Buffer.byteLength(JSON.stringify(data)) > 4000000)
  await orchestrator.update((s) => {
    s.tasks.push(data)
  })
  try {
    await page.locator("#taskBack").click()
    await page.locator('[data-task-detail="' + largeId + '"]').click()
    await page.locator('#view [data-execution="verified_complete"]').waitFor()
    assert.equal(await page.locator(".evidence-block").count(), 128)
    assert.equal(
      await page.locator(".evidence-block .evidence-line p").last().textContent(),
      data.evidence.at(-1).summary,
    )
    await noPageOverflow(page, "multilingual evidence")
    const corrupt = await page.evaluate(async () => {
      const original = api
      const originalWire = JSON.stringify({ task: { task_id: "fixture", revision: 1 } })
      const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(originalWire))
      const snapshot = Array.from(new Uint8Array(hash), (x) => x.toString(16).padStart(2, "0")).join("")
      try {
        const fragment = btoa(originalWire.replace("1", "2"))
        api = async () => ({
          ok: true,
          data: { offset: 0, total: originalWire.length, fragment, next_offset: null, snapshot },
        })
        return await readTaskDetail("fixture", viewToken)
      } finally {
        api = original
      }
    })
    assert.equal(corrupt.ok, false)
    assert.match(corrupt.message, /incomplete/)
    await page.locator("#taskBack").click()
    await page.locator("#taskSearch").waitFor()
  } finally {
    await orchestrator.update((s) => {
      s.tasks = s.tasks.filter((t) => t.task_id !== largeId)
    })
  }
}
async function evidenceDraftWorkflow(page, prefix, task) {
  const opener = page.locator("#taskUpdate")
  const form = page.locator("#modalForm")
  const summary = form.locator('[name="summary_0"]')
  const guard = page.getByRole("alertdialog", { name: "Discard edits?" })
  const keep = guard.getByRole("button", { name: "Keep editing" })
  const discard = guard.getByRole("button", { name: "Discard edits" })
  const focused = async (el) => assert.ok(await el.evaluate((node) => document.activeElement === node))
  const before = task()
  const draft = prefix + " unsubmitted observation\n  Keep the second line exactly.  "
  await opener.click()
  const original = await summary.inputValue()
  await summary.fill(draft)
  await summary.fill(original)
  await page.keyboard.press("Escape")
  await form.waitFor({ state: "detached" })
  await focused(opener)
  const resumeRefresh = await holdRefresh(page, "/api/orchestrator/tasks/")
  await opener.click()
  const trigger = await opener.elementHandle()
  await trigger.evaluate((button) => {
    button.addEventListener("focus", () => (window.evidenceFocusReturned = true), { once: true })
  })
  await resumeRefresh()
  const deferred = await page.evaluate(() => missedRefresh && modalFocus === document.querySelector("#taskUpdate"))
  assert.ok(deferred, "An in-flight task read must leave the review and its opener intact")
  await form.locator('[name="state"]').selectOption("verified_complete")
  await form.locator("#operatorDecision").check()
  await summary.fill(draft)
  await summary.evaluate((el) => el.setSelectionRange(3, 9))
  await page.keyboard.press("Escape")
  await guard.waitFor()
  await focused(keep)
  assert.match(await guard.getAttribute("aria-describedby"), /discardHint/)
  assert.equal(await form.isVisible(), false)
  await page.keyboard.press("Shift+Tab")
  await focused(discard)
  await page.keyboard.press("Tab")
  await focused(keep)
  await page.screenshot({ path: ".verification/" + prefix + "-discard-edits.png" })
  await page.keyboard.press("Enter")
  await focused(summary)
  assert.deepEqual(await summary.evaluate((el) => [el.selectionStart, el.selectionEnd, el.value]), [3, 9, draft])
  // No reviewer. Preserve the rejected evidence and the refusal for inspection.
  await form.getByRole("button", { name: "Record outcome", exact: true }).click()
  const error = form.getByRole("alert").filter({ hasText: /review|evidence/i })
  await error.waitFor()
  await page.setViewportSize({ width: 360, height: 650 })
  await page.locator("#modalClose").click()
  await focused(keep)
  await noPageOverflow(page, "discard edits")
  await page.screenshot({ path: ".verification/" + prefix + "-discard-mobile.png" })
  await page.keyboard.press("Escape")
  await error.waitFor()
  assert.equal(await summary.inputValue(), draft)
  assert.equal(await form.locator("#operatorDecision").isChecked(), true)
  await page.locator("#modalBackdrop").click({ position: { x: 2, y: 2 } })
  await focused(keep)
  await discard.click()
  await form.waitFor({ state: "detached" })
  // Verify both the original trigger on dismissal and its replacement
  // after the deferred read. A locator can go stale between these events.
  await trigger.waitForElementState("hidden")
  await trigger.dispose()
  await page.waitForFunction(() => !refreshQueued)
  const returned = await page.evaluate(() => {
    const focused = window.evidenceFocusReturned && document.activeElement === document.querySelector("#taskUpdate")
    delete window.evidenceFocusReturned
    return focused
  })
  assert.ok(returned, "Dismissal and refresh must both preserve focus on Update task")
  assert.deepEqual(task(), before)
  assert.equal(
    await page.evaluate(
      (marker) => JSON.stringify([localStorage, sessionStorage]).includes(marker),
      prefix + " unsubmitted observation",
    ),
    false,
  )
  await page.setViewportSize({ width: 1400, height: 900 })
}
async function transitionTask(page, state, fill) {
  await page.locator("#taskUpdate").click()
  await page.locator('#modalForm [name="state"]').selectOption(state)
  if (fill) await fill(page.locator("#modalForm"))
  await page.getByRole("button", { name: "Record outcome", exact: true }).click()
  await page.locator("#modalForm").waitFor({ state: "detached" })
  await page.locator('#view [data-execution="' + state + '"]').waitFor()
}
try {
  for (const native of [false, true]) {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    page.setDefaultTimeout(12000)
    const errors = []
    page.on("pageerror", (e) => errors.push(e.message))
    let activeBridge = server
    let nativeCalls = 0
    let workspaceReads = 0
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === "/api/workspace") workspaceReads++
    })
    if (native) {
      await page.exposeFunction("__nativeBridge", async (cmd, args) => {
        if (cmd === "pick_project") return project
        nativeCalls++
        const deps = activeBridge.bridgeDeps()
        // Rust generates an independent frame ID and validates both IDs and
        // the command. The operation ID inside args remains caller-owned.
        const frame = "contract_" + crypto.randomUUID()
        const reply = await dispatchBridgeCommand(
          { ...deps, getCoreDeps: activeBridge.bridgeDeps, write() {}, error() {} },
          { id: frame, cmd, args },
        )
        return { ...reply, id: frame, request_id: frame, operation: cmd }
      })
      await page.addInitScript(() => {
        window.__TAURI__ = {
          core: {
            invoke(cmd, payload) {
              return window.__nativeBridge(cmd === "orchestrator_invoke" ? payload.cmd : cmd, payload?.args || {})
            },
          },
        }
      })
    }
    const prefix = native ? "native-contract" : "browser"
    await page.goto(native ? base : base + "/#ticket=" + server.issueTicket())
    await page.waitForFunction(() => document.body.dataset.viewReady === "chat")
    assert.equal(workspaceReads, native ? 0 : 1, "Only one authenticated browser workspace read at startup")
    // Substitute only the response to a test write. An uncorrelated
    // success must not be displayed or automatically repeated.
    const invalidReceipt = await page.evaluate(async () => {
      const native = invokeNative,
        http = consoleLink.request
      let count = 0
      try {
        if (native)
          invokeNative = async (cmd) => {
            count++
            return { ok: true, id: "a", request_id: "b", operation: cmd }
          }
        else
          consoleLink.request = async (_path, init) => {
            count++
            return new Response(JSON.stringify({ ok: true, request_id: "other" }), {
              headers: { "X-OpenComms-Request-Id": init.headers["X-OpenComms-Operation-Id"] },
            })
          }
        const reply = await api("/api/sessions", { method: "POST", body: JSON.stringify({ name: "mismatched-test" }) })
        return [reply.ok, reply.outcome, count]
      } finally {
        invokeNative = native
        consoleLink.request = http
      }
    })
    assert.deepEqual(invalidReceipt, [false, "uncertain", 1])
    // Simulate an unsupported HTTP picker capability; the native picker is independently available.
    const browseCapability = await page.evaluate(() => capabilityData.folder_browse)
    await page.evaluate(() => {
      capabilityData.folder_browse = "unsupported"
    })
    await page.locator("#projectBtn").click()
    await page.locator("#browseBtn").waitFor()
    assert.equal(await page.locator("#browseBtn").isDisabled(), !native)
    if (!native) assert.match(await page.locator("#browseReason").innerText(), /absolute project path/)
    await page.locator("#projectPathInput").fill(join(project, "missing-directory"))
    await page.locator("#modalForm").getByRole("button", { name: "Open project", exact: true }).click()
    await page.locator("#modalForm .form-error").filter({ hasText: /\S/ }).waitFor()
    assert.equal(
      await page.locator("#browseBtn").isDisabled(),
      !native,
      "Failed submission retains negotiated disabled controls",
    )
    await page.locator("#modalCancel").click()
    await page.evaluate((value) => {
      capabilityData.folder_browse = value
    }, browseCapability)
    await page.locator('[data-nav="sessions"]').click()
    await page.locator("#newBtnInline").waitFor()
    await page.locator("#newBtnInline").click()
    await page.locator("#sessionName").fill(prefix)
    await page.getByRole("button", { name: "Create session", exact: true }).click()
    await page.locator("#modalForm").waitFor({ state: "detached" })
    await page.locator(`[data-open="${prefix}"]`).click()
    await page.locator("#joinCommand").filter({ hasText: "/OpenComms Join" }).waitFor()
    await page.locator("#hostSel").selectOption("cursor")
    await page.locator("#joinWhere").filter({ hasText: "MCP profile" }).waitFor()
    assert.match(await page.locator("#joinCommand").innerText(), /opencomms_join/)
    await page.locator("#hostSel").selectOption("codex")
    await page.locator('[data-join-step="receive"]').filter({ hasText: "Codex" }).waitFor()
    await page.locator("#join-step-join").click()
    await page.locator("#joinCommand").filter({ hasText: "opencomms linked join" }).waitFor()
    assert.match(await page.locator("#joinCommand").innerText(), new RegExp(prefix))
    const store = new StateStore(project),
      state = store.load()
    const joined = joinChannel(state, {
      channel: prefix,
      role: "Reviewer",
      role_prompt: "Review",
      session_id: "member_" + prefix,
      project_id: "gui-local-project",
      worktree: project,
      host: "codex",
      delivery_mode: "pull",
    })
    assert.equal(joined.ok, true, joined.message)
    await store.withLock(() => store.save(state))
    await page.reload()
    await page.locator('[data-nav="sessions"]').click()
    await page.locator(`[data-open="${prefix}"]`).click()
    await page.getByRole("button", { name: "Remove Agent", exact: true }).click()
    await page.locator("#modalForm").getByRole("button", { name: "Remove agent", exact: true }).click()
    await page.locator("#modalForm").waitFor({ state: "detached" })
    await page.getByText("No agents are linked yet.").waitFor()
    assert.equal(store.load().channels[prefix].members.length, 0)
    await page.getByRole("button", { name: "Save Session", exact: true }).click()
    await page.locator("#saveSummary").fill("Browser verified save and identity-preserving removal")
    await page.locator("#modalForm").getByRole("button", { name: "Save session", exact: true }).click()
    await page.locator("#modalForm").waitFor({ state: "detached" })
    await page.locator('[data-stab="saved"]').click()
    const orchestrator = new OrchestratorStore(project, store)
    await appendEvent(orchestrator, "refresh while saved tab selected")
    await refresh(page)
    assert.match(await page.locator('[data-stab="saved"]').getAttribute("class"), /\bactive\b/)
    assert.equal(await page.evaluate(() => selectedSessionTab), "saved")
    await page.locator(`[data-open="${prefix}"]`).click()
    await page.getByRole("button", { name: "Resume as new session", exact: true }).click()
    await page.locator("#resumeName").fill(prefix + "-resumed")
    await page.getByRole("button", { name: "Resume as new", exact: true }).click()
    await page.locator("#modalForm").waitFor({ state: "detached" })
    await page.locator('[data-stab="live"]').click()
    await page.locator(`[data-open="${prefix}-resumed"]`).waitFor()
    await page.locator('[data-nav="settings"]').click()
    await page
      .locator("#updatesStatus")
      .getByText("GUI application updates are unavailable on this surface.", { exact: true })
      .waitFor()
    assert.match(await page.locator("#updatesStatus").innerText(), /opencomms update.*CLI/)
    await displayWorkflow(page, prefix)
    await page.locator('[data-tab="integrations"]').click()
    await page.locator(".integration-row").first().waitFor()
    const onboardingRows = await page.locator(".integration-row").allInnerTexts()
    assert.ok(onboardingRows.length >= 6, "All configured host integrations are visible")
    for (const row of onboardingRows) {
      for (const stage of ["Application:", "Configuration:", "Connection:", "Round trip:"])
        assert.ok(row.includes(stage), `Missing integration onboarding stage ${stage}`)
      assert.match(
        row,
        /Round trip: unverified/,
        "Configuration checks must not claim authenticated host interoperability",
      )
    }
    const verifyLabels = await page.locator('[data-iact="verify"]').allInnerTexts()
    assert.ok(
      verifyLabels.every((label) => label === "Check configuration"),
      "Configuration checks use a scoped label",
    )
    await page.screenshot({ path: `.verification/${prefix}-integrations.png`, fullPage: true })
    await integrationWorkflow(page, prefix)
    await page.locator('[data-tab="diagnostics"]').click()
    await page.locator("#copyDiag").waitFor()
    await page.locator('[data-nav="team"]').click()
    await page.locator("#createAgentBtn").click()
    await page.locator("#modalForm").waitFor()
    // A model/runtime absence must disable submission, not install a no-op callback.
    if ((await page.locator("#agentModel").count()) === 0)
      assert.equal(await page.locator('#modalForm [type="submit"]').isDisabled(), true)
    await page.locator("#modalCancel").click()
    const priorAgents = orchestrator.load().agents.map((agent) => agent.id)
    await page.locator("#teamTemplatesBtn").click()
    await page.locator("#newTemplate").click()
    await page.locator('#modalForm [name="name"]').fill(prefix + " team plan")
    await page.locator('#modalForm [name="description"]').fill("Saved UI fixture intent; never launch a vendor host.")
    await page.locator('#modalForm [name="entries"]').fill(
      JSON.stringify([
        {
          entry_id: "worker",
          role: "Worker",
          role_prompt: "Fixture role prompt preserved by the saved plan.",
          host: "opencode",
          runtime: "opencode",
          model: null,
          required_capabilities: ["push", "status"],
        },
      ]),
    )
    await page.locator('#modalForm [name="runtime_minutes"]').fill("12")
    await page.locator('#modalForm [name="message_budget"]').fill("42")
    await page.getByRole("button", { name: "Save plan", exact: true }).click()
    await page.locator("#modalForm").waitFor({ state: "detached" })
    const template = orchestrator.load().team_templates.find((item) => item.name === prefix + " team plan")
    assert.ok(template, "Saved plan persists through the backend")
    assert.deepEqual(
      orchestrator.load().agents.map((agent) => agent.id),
      priorAgents,
      "Saving intent never launches an agent",
    )
    await appendEvent(orchestrator, "template refresh")
    await refresh(page)
    await page.locator(`[data-template-apply="${template.id}"]`).click()
    assert.equal(await page.locator('#modalForm [name="isolated_worktree"]').isDisabled(), true)
    assert.match(
      await page.locator('#modalForm [name="isolated_worktree"]').getAttribute("title"),
      /Git|repository|worktree/i,
    )
    await page.locator('#modalForm [name="mode"]').selectOption("linked")
    await page.locator('#modalForm [name="channel"]').fill(prefix + "-plan")
    await page.locator('#modalForm [name="create_channel"]').check()
    await page.getByRole("button", { name: "Prepare / launch selected entry", exact: true }).click()
    await page
      .locator("#modalForm")
      .getByText("Fixture role prompt preserved by the saved plan.", { exact: true })
      .waitFor()
    assert.match(await page.locator("#modalForm").innerText(), /\/OpenComms Join/)
    assert.deepEqual(
      orchestrator.load().agents.map((agent) => agent.id),
      priorAgents,
      "Preparing a link preserves all host identities",
    )
    assert.deepEqual(store.load().channels[prefix + "-plan"].budgets, {
      max_runtime_ms: 720000,
      max_delivered_messages: 42,
    })
    assert.equal(store.load().channels[prefix + "-plan"].members.length, 0)
    await page.locator("#modalCancel").click()
    await page.locator(`[data-template-delete="${template.id}"]`).click()
    await page.locator("#modalForm").getByRole("button", { name: "Delete template", exact: true }).click()
    await page.locator("#modalForm").waitFor({ state: "detached" })
    assert.ok(!orchestrator.load().team_templates.some((item) => item.id === template.id))
    assert.ok(store.load().channels[prefix + "-plan"], "Deleting intent retains the prepared OpenComms session")
    const channel = prefix + "-resumed"
    const fixture = await seedWorker(store, orchestrator, channel, prefix)
    const criterion = "The UI records evidence and independent review before completing this fixture task."
    const taskTitle = prefix + " acceptance fixture"
    await page.locator('[data-nav="tasks"]').click()
    await page.locator("#assignTaskBtn").click()
    await page.locator("#taskAgent").selectOption(fixture.id)
    await page.locator("#taskTitle").fill(taskTitle)
    await page
      .locator("#taskBody")
      .fill("Persisted backend/UI fixture. No vendor agent runs or implements external behavior.")
    await page.locator("#taskChannel").selectOption(channel)
    await page.locator('#modalForm [name="acceptance_criteria"]').fill(criterion)
    await page.locator('#modalForm [name="scope"]').fill("UI task lifecycle and backend persistence")
    await page.locator('#modalForm [name="ownership"]').fill("scripts/test-browser-workflows.mjs")
    await page.locator("#modalForm").getByRole("button", { name: "Assign task", exact: true }).click()
    await page.locator("#modalForm").waitFor({ state: "detached" })
    const assigned = orchestrator.load().tasks.find((task) => task.title === taskTitle)
    assert.ok(assigned, "GUI assignment must persist a task")
    assert.equal(assigned.execution_state, "assigned")
    assert.equal(assigned.delivery_state, "queued")
    const messages = Object.values(store.load().messages).filter((message) =>
      (assigned.related_message_ids || []).includes(message.message_id),
    )
    assert.equal(messages.length, 1)
    assert.equal(messages[0].recipient_session_id, fixture.sessions[1])
    assert.equal((store.load().queues[fixture.sessions[0]] || []).length, 0)
    assert.equal((store.load().queues[fixture.sessions[2]] || []).length, 0)
    await page.locator('#taskSearch input[name="query"]').fill(taskTitle)
    await page.locator("#taskSearch").getByRole("button", { name: "Search", exact: true }).click()
    await appendEvent(orchestrator, "refresh with task filter selected")
    await refresh(page)
    assert.equal(await page.locator('#taskSearch input[name="query"]').inputValue(), taskTitle)
    assert.equal(await page.locator("[data-task]").count(), 1)
    await page.locator(`[data-task-detail="${assigned.task_id}"]`).click()
    await transitionTask(page, "running")
    assert.equal(orchestrator.load().tasks.find((task) => task.task_id === assigned.task_id).execution_state, "running")
    await transitionTask(page, "review", async (form) => {
      await form.locator('[name="reference_0"]').fill("checks/first-attempt.log")
      await form.locator('[name="summary_0"]').fill("First pass still needs a verified observation.")
      await form.locator('[name="artifacts"]').fill("artifacts/initial.txt")
    })
    await page.getByText("Needs evidence", { exact: true }).waitFor()
    await transitionTask(page, "running", async (form) => {
      await form.locator('[name="reviewer"]').fill(prefix + " fixture reviewer")
      await form.locator('[name="review_summary"]').fill("Recheck the persisted task outcome and capture the receipt.")
    })
    await transitionTask(page, "review", async (form) => {
      assert.equal(await form.locator('[name="reference_0"]').inputValue(), "checks/first-attempt.log")
      await form.locator('[name="reference_0"]').fill("checks/persisted-result.log")
      await form.locator('[name="summary_0"]').fill("Observed the transition and tested the persisted receipt.")
      await form.locator('[name="passed_0"]').check()
      await form.locator('[name="artifacts"]').fill("artifacts/revised.txt")
      await form.locator("#moreProof").click()
      await form.locator('[name="kind_1"]').selectOption("behavior")
      await form.locator('[name="reference_1"]').fill("checks/recorded-review.log")
      await form.locator('[name="summary_1"]').fill("Observed independent review feedback survive a new round.")
      await form.locator('[name="passed_1"]').check()
    })
    await page.locator(".prior-proof summary").click()
    assert.match(await page.locator(".prior-proof[open]").innerText(), /first-attempt\.log/)
    await refresh(page)
    assert.equal(await page.evaluate(() => taskDetailId), assigned.task_id)
    assert.equal(orchestrator.load().tasks.find((task) => task.task_id === assigned.task_id).execution_state, "review")
    await evidenceDraftWorkflow(page, prefix, () =>
      orchestrator.load().tasks.find((task) => task.task_id === assigned.task_id),
    )
    // A completion click without criterion evidence and review must remain a rejected backend outcome.
    await page.locator("#taskUpdate").click()
    assert.equal(
      await page.locator('#modalForm [name="summary_0"]').inputValue(),
      "Observed the transition and tested the persisted receipt.",
    )
    await page.locator('#modalForm [name="state"]').selectOption("verified_complete")
    assert.equal(await page.locator("#operatorDecision").isChecked(), false)
    await page.locator("#operatorDecision").check()
    await page.getByRole("button", { name: "Record outcome", exact: true }).click()
    await page
      .locator("#modalForm .form-error")
      .filter({ hasText: /evidence|review|criterion/i })
      .waitFor()
    assert.equal(orchestrator.load().tasks.find((task) => task.task_id === assigned.task_id).execution_state, "review")
    await page.locator('#modalForm [name="reviewer"]').fill(prefix + " fixture reviewer")
    await page.locator("#modalCancel").click()
    await page.getByRole("button", { name: "Keep editing" }).click()
    await page
      .locator("#modalForm .form-error")
      .filter({ hasText: /evidence|review|criterion/i })
      .waitFor()
    assert.equal(await page.locator('#modalForm [name="reviewer"]').inputValue(), prefix + " fixture reviewer")
    const artifact = `.verification/${prefix}-task-fixture.json`
    writeFileSync(
      artifact,
      JSON.stringify(
        {
          surface: prefix,
          task_id: assigned.task_id,
          criterion,
          kind: "UI/backend fixture",
          scope: "No authenticated vendor or external attack behavior tested",
        },
        null,
        2,
      ),
    )
    const modal = page.locator("#modalForm")
    await modal.locator('[name="kind_0"]').selectOption("check")
    await modal.locator('[name="reference_0"]').fill(artifact)
    await modal
      .locator('[name="summary_0"]')
      .fill(
        "The persisted task rejected unverified completion and accepted criterion evidence plus independent review through the UI.",
      )
    await modal.locator('[name="passed_0"]').check()
    await modal.locator('[name="artifacts"]').fill(artifact)
    await modal
      .locator('[name="review_summary"]')
      .fill("Reviewed UI/backend fixture evidence. This does not claim live vendor execution.")
    await page.getByRole("button", { name: "Record outcome", exact: true }).click()
    await page.locator("#modalForm").waitFor({ state: "detached" })
    await page.locator('#view [data-execution="verified_complete"]').waitFor()
    await page.getByText("Queued message withdrawn on close", { exact: true }).waitFor()
    await page.locator("#view h2").click()
    await noPageOverflow(page, "task detail")
    await page.setViewportSize({ width: 382, height: 800 })
    await noPageOverflow(page, "task detail mobile")
    await page.setViewportSize({ width: 1400, height: 900 })
    const completed = orchestrator.load().tasks.find((task) => task.task_id === assigned.task_id)
    assert.equal(completed.execution_state, "verified_complete")
    assert.equal(completed.delivery_state, "failed", "A terminal task revokes an undelivered assignment")
    assert.equal(completed.acknowledged_at, null, "Task evidence does not fabricate host acceptance")
    assert.equal(
      store.load().messages[completed.message_id]?.delivery_status,
      "rejected",
      "Closed task cannot dispatch later",
    )
    assert.equal(completed.evidence[0].criterion, criterion)
    assert.equal(completed.evidence[0].passed, true)
    assert.equal(completed.review_rounds, 2)
    assert.equal(completed.evidence.length, 2)
    assert.equal(completed.evidence[1].reference, "checks/recorded-review.log")
    assert.ok(completed.history.some((h) => h.review?.outcome === "changes_requested"))
    assert.ok(completed.history.some((h) => h.superseded_artifacts?.includes("artifacts/initial.txt")))
    assert.ok(completed.history.some((h) => h.superseded_evidence?.some((e) => e.passed === false)))
    assert.equal(completed.review.outcome, "accepted")
    await page.screenshot({ path: `.verification/${prefix}-task-complete.png`, fullPage: true })
    await page.locator("#taskBack").click()
    await page.locator("#taskSearch").waitFor()
    assert.equal(await page.locator('#taskSearch input[name="query"]').inputValue(), taskTitle)
    await channelWorkflow(page, store, channel, fixture, prefix)
    await rosterWorkflow(page, fixture, prefix, orchestrator)
    await rosterRaceWorkflow(page, fixture, prefix, orchestrator)
    await sameIdWorkflow(page, store, fixture, prefix)
    await permissionWorkflow(page, fixture, prefix)
    await planningBoardWorkflow(page, store, orchestrator, channel, prefix, assigned)
    await handoffWorkflow(page, store, orchestrator, channel, prefix, fixture, completed)
    await retainedHistory(page, orchestrator, newTaskId(), completed, prefix)
    await orchestrator.withLock(() => {
      const state = orchestrator.load()
      for (let i = 0; i < 130; i++)
        pushEvent(state, {
          type: "browser-check",
          kind: "orchestration",
          message: "pagination " + i,
          node_id: null,
          agent_id: null,
          task_id: null,
        })
      orchestrator.save(state)
    })
    await page.locator('[data-nav="activity"]').click()
    await page.locator("#olderBtn").waitFor()
    const first = await page.evaluate(() => activityCursor)
    // A filesystem refresh can already have loaded a second page. Insert
    // another event so checking for updates always has a newer sequence.
    const lastVisible = orchestrator.load().events.at(-1).seq
    assert.ok(first > 0 && first <= lastVisible)
    await appendEvent(orchestrator, prefix + " check next page")
    await page.locator("#olderBtn").click()
    await page.waitForFunction((old) => activityCursor > old, first)
    for (let pages = 0; pages < 12 && (await page.evaluate(() => activityCursor)) <= lastVisible; pages++) {
      await page.locator("#olderBtn").click()
      await page.waitForTimeout(100)
    }
    assert.ok((await page.evaluate(() => activityCursor)) > lastVisible)
    assert.equal(
      (await page.evaluate(() => activityRows.filter((e) => e.message.startsWith("pagination ")).length)) >= 130,
      true,
    )
    assert.equal(await page.evaluate(() => new Set(activityRows.map((e) => e.seq)).size === activityRows.length), true)
    const cursor = await page.evaluate(() => activityCursor)
    const count = await page.evaluate(() => activityRows.length)
    await appendEvent(orchestrator, prefix + " live refresh retained cursor")
    await refresh(page)
    assert.ok((await page.evaluate(() => activityCursor)) > cursor)
    assert.ok((await page.evaluate(() => activityRows.length)) > count)
    assert.equal(await page.evaluate(() => new Set(activityRows.map((e) => e.seq)).size === activityRows.length), true)
    await diagnosticsWorkflow(page, orchestrator, prefix, fixture)
    await page.locator('[data-nav="context"]').click()
    await page.locator("#addContext").click()
    await page.locator('#modalForm [name="title"]').fill(prefix + " finding")
    await page.locator('#modalForm [name="body"]').fill("Scoped browser evidence record")
    await page.getByRole("button", { name: "Record", exact: true }).click()
    await page.locator("#modalForm").waitFor({ state: "detached" })
    await page.getByRole("heading", { name: prefix + " finding", exact: true }).waitFor()
    await page.locator('#contextSearch input[name="query"]').fill(prefix + " finding")
    await page.locator("#contextSearch").getByRole("button", { name: "Search", exact: true }).click()
    await appendEvent(orchestrator, "context query refresh")
    await refresh(page)
    assert.equal(await page.locator('#contextSearch input[name="query"]').inputValue(), prefix + " finding")
    await page.getByRole("heading", { name: prefix + " finding", exact: true }).waitFor()
    await projectMemoryWorkflow(page, orchestrator, prefix, completed)
    await page.locator("#emergencyBtn").click()
    await page.getByRole("button", { name: "Stop coordination", exact: true }).last().click()
    await page.locator("#modalForm").waitFor({ state: "detached" })
    assert.equal(
      Object.values(store.load().channels).every((c) => c.paused),
      true,
    )
    await page.screenshot({ path: `.verification/${prefix}-emergency-stop.png`, fullPage: true })
    await lifecycleWorkflow(page, store, orchestrator, fixture, prefix)
    await orphanWorkflow(page, store, prefix)
    if (native) {
      // A different coordinator has its own project epoch. Keep the same
      // page, shell and original view to exercise stale native reads.
      const other = join(root, "replacement coordinator")
      mkdirSync(other)
      activeBridge = await startGuiServer({ projectDir: other, hostname: "127.0.0.1", port: 0 })
      try {
        await page.evaluate(async () => refreshCurrent(true))
        await page.getByRole("dialog").getByText("Workspace changed", { exact: true }).waitFor()
        assert.equal(await page.locator("#connectionText").innerText(), "Offline")
        const count = nativeCalls
        const outcome = await page.evaluate(async () =>
          api("/api/workspace", { method: "POST", body: JSON.stringify({ path: app.workspace.current_project }) }),
        )
        assert.equal(outcome.ok, false)
        assert.equal(outcome.outcome, "not_executed")
        assert.equal(nativeCalls, count, "No automatic rebind or operation from the stale page")
        await page.screenshot({ path: ".verification/native-contract-reload.png" })
        await Promise.all([
          page.waitForEvent("domcontentloaded"),
          page.getByRole("button", { name: "Reload workspace" }).click(),
        ])
        await page.waitForFunction(() => document.body.dataset.viewReady === "chat")
        assert.equal(await page.evaluate(() => app.workspace.current_project), other)
        assert.equal(await page.locator("#connectionText").innerText(), "Connected")
        assert.equal(await page.locator("#accessDialog").count(), 0)
      } finally {
        await activeBridge.close()
        activeBridge = server
      }
    }
    assert.deepEqual(errors, [], "Uncaught UI errors")
    evidence.push({
      surface: prefix,
      result: "passed",
      task_id: assigned.task_id,
      checks: [
        "create",
        ...(native
          ? ["stale bridge blocks writes and requires explicit workspace reload"]
          : ["single authorized workspace read at startup"]),
        "unrelated mutation receipt is uncertain with no replay",
        "unsupported folder picker capability disables HTTP only",
        "join query",
        "remove persisted",
        "save",
        "saved tab refresh",
        "resume",
        "diagnostics navigation",
        "unsupported GUI Updates visibly provides CLI recovery",
        "integration onboarding stages and unverified round trip",
        "cancel, confirm and remove a plugin repair after the project files were lost",
        "Claude Code and Codex explicit session binding with and without fixture identity",
        "reviewed install cancellation and project configuration preservation",
        "member registration rejects stale removal and verifies local files only",
        "uninstall keeps member pin and unrelated settings",
        "managed and manual setup modes remain separate on mobile",
        "a connector refresh preserves keyboard input and prepares the selected member command",
        "manual project files progress through ready, review and repair while client stages stay unknown",
        "manual profile join instructions require explicit client approval",
        "missing-catalog disabled",
        "team template save and refresh without launch",
        "linked preparation with persisted budgets",
        "unconfigured isolated worktree option disabled with recovery",
        "template delete preserves sessions",
        "three-member targeted task assignment",
        "running and review transitions",
        "unverified completion rejected",
        "reverted edits close directly and unsaved evidence retains keyboard selection by default",
        "in-flight refresh preserves the evidence dialog and restores the same action after discard",
        "mobile Close, Escape and backdrop preserve refused evidence until explicit discard",
        "reviewed completion retry keeps feedback while locked policy review stays read-only",
        "criterion evidence and independent review completion",
        "task filter and detail refresh",
        "limits, linked roles and channel pause",
        "escaped peer content and untrusted labeling",
        "draft retained across manual refresh",
        "targeted reply retains provenance and correlation",
        "retired handover refuses a stale retry and preserves the draft for explicit reconciliation",
        "concurrent roster edits invalidate review and preserve text",
        "broadcast requires review and creates one envelope per member",
        "late pause keeps the operator on the channel list",
        "lost direct send receipt stays held through navigation and fresh history",
        "mismatched broadcast recipients require acknowledgement before a blank message",
        "unavailable timeline history keeps a new composer locked until a successful latest read",
        "timeline search and details",
        "channel mobile layout and keyboard palette",
        "overview totals, channel metadata and unknown usage",
        "roster lookup, identity and managed controls remain separate",
        "saved idle records never imply observed dispatch availability",
        "managed resume cancelled and linked setup opens join instructions",
        "live and unverified managed owners withhold lifecycle recovery",
        "unsupported recovery controls remain disabled with a visible explanation",
        "interrupted operation review rejects a changed booking and requires explicit confirmation",
        "keyboard recovery during emergency stop preserves identity, queues, messages and tasks",
        "mismatched lifecycle receipt disables further decisions after creation recovery",
        "redacted or incomplete permission requests cannot be allowed",
        "permission decision checks original revision and supports explicit deny and one-time allow",
        "request changes and retain multiple proofs across review rounds",
        "preserve multiline API evidence through selective edits and untouched acceptance",
        "protect masked proofs, block index shifts and retain editable siblings",
        "attach proof to a new criterion without moving masked or multiline entries",
        "require final-round acknowledgement and save a failed review with an intact blocker",
        "old artifact and failed proof visible in execution history",
        "explicit handoff validates the selected agent, workspace and destination channel",
        "restore original assignment after interruption without publishing a second message",
        "a late refresh permits unchanged assignment recovery and still rejects a changed preview",
        "confirm an exact queued replacement while preserving delivery state",
        "recovery preview, required confirmation, cancellation and narrow layout",
        "paginated multi-megabyte multilingual evidence read",
        "bounded execution history over byte pages, retained and pruned counts, keyboard navigation and narrow layout",
        "stale or malformed history clears actions, deliberate reload and late reply isolation",
        "digest mismatch in a valid task fragment fails closed",
        "stale policy edits cannot undo another operator pause",
        "enable paused scheduling without dispatch",
        "create and persist customized workflow stages",
        "navigate task dependencies with the keyboard",
        "responsive Kanban lanes and execution groups",
        "plan and cancel from filtered board with explicit confirmation",
        "task to Git workspace navigation",
        "pagination cursor refresh",
        "persistent display preferences, manual refresh and default reset",
        "pause display without interrupting project events",
        "diagnostic severity, component, agent and correlation filtering",
        "content-free export uses project-specific references",
        "owner audit rejects and clears invalid confirmation",
        "context query refresh",
        "task scope, tag filters and conflict hints",
        "append-only revisions, verified references and history links",
        "compact handoff of completed-task review and scoped context",
        "inert project text and narrow context layout",
        "emergency pause",
        "project delivery holds including absent channels, filtered identifiers and live owners",
        "guarded acceptance and rejection without retry, plus stale delivery refusal and recovery pages",
        "slow decisions freeze verification, stale reads preserve keyboard focus and expired cursors recover",
      ],
      uncaught_errors: errors,
    })
    await page.close()
    if (native === false)
      await fetch(base + "/api/emergency-stop", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + server.token },
        body: JSON.stringify({ resume: true }),
      })
  }
  writeFileSync(
    ".verification/browser-workflows.json",
    JSON.stringify(
      {
        version: VERSION,
        node: process.version,
        browser: browser.version(),
        at: new Date().toISOString(),
        evidence,
        limits:
          "Native seam emulation verifies UI routing and persisted backend only; no packaged desktop, authenticated vendor host or external attack behavior. Managed workers are persisted fixtures and are never launched.",
      },
      null,
      2,
    ),
  )
  console.log(JSON.stringify(evidence))
} finally {
  await browser.close()
  await server.close()
  rmSync(root, { recursive: true, force: true })
}
