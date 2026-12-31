#!/usr/bin/env node
/** Redoing failed, cancelled and rejected native work in the real console, against a real runtime and a scripted local model.
 * Faults are injected only in the transport: over HTTP and over the desktop invoke bridge. No provider or real project is used.
 * Usage: node scripts/test-browser-rework.mjs [dist directory] */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

const dist = resolve(process.argv[2] || join(import.meta.dirname, "../dist"))
const load = (name) => import(pathToFileURL(join(dist, name + ".js")).href)
const { chromium } = await (process.env.OPENCOMMS_PLAYWRIGHT_PATH
  ? import(pathToFileURL(process.env.OPENCOMMS_PLAYWRIGHT_PATH).href)
  : import("playwright"))
const scratch = resolve(import.meta.dirname, "../test/output")
const evidence = resolve(import.meta.dirname, "../.verification")
mkdirSync(scratch, { recursive: true })
mkdirSync(evidence, { recursive: true })
const root = mkdtempSync(join(scratch, "oc-rework-"))
const { startGuiServer } = await load("gui/server")
const { CredentialStore, MemoryBackend } = await load("runtime/credentials")
const { dispatchBridgeCommand } = await load("orchestrator/bridge")

const HOSTILE = '<img src=x onerror="window.hacked=1">'
const REVIEW_NOTES = "The build fails on Windows. " + HOSTILE + " password=hunter2-secret \u202ereversed"

/** Tasks with "Break" in the title are reported failed, other tasks completed, and every review rejects. */
function scriptedModel() {
  let calls = 0
  const server = createServer((req, res) => {
    let raw = ""
    req.on("data", (chunk) => (raw += chunk))
    req.on("end", () => {
      const messages = (raw && JSON.parse(raw).messages) || []
      const last = messages.at(-1)
      const said = last?.role === "user" ? JSON.stringify(last.content) : ""
      const master = messages.some((m) => m.role === "system" && String(m.content).includes("acting as the master AI"))
      const review = /Verify task (task_[0-9a-f]+)/.exec(said)
      const task = /Task (task_[0-9a-f]+): (.{0,80})/.exec(said)
      let call
      if (!master && review) call = ["report_verification", { task_id: review[1], passed: false, notes: REVIEW_NOTES }]
      else if (!master && task) {
        const failed = task[2].includes("Break")
        const report = { task_id: task[1], status: failed ? "failed" : "completed", evidence: "log" }
        call = ["report_task", { ...report, summary: failed ? "No compiler." : "Built." }]
      }
      const delta = call
        ? {
            tool_calls: [
              { index: 0, id: "call_" + ++calls, function: { name: call[0], arguments: JSON.stringify(call[1]) } },
            ],
          }
        : { content: "ok" }
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write("data: " + JSON.stringify({ choices: [{ delta, finish_reason: null }] }) + "\n\n")
      const reason = call ? "tool_calls" : "stop"
      res.write("data: " + JSON.stringify({ choices: [{ delta: {}, finish_reason: reason }] }) + "\n\n")
      res.end("data: [DONE]\n\n")
    })
  })
  return new Promise((ready) => server.listen(0, "127.0.0.1", () => ready(server)))
}

const browser = await chromium.launch({ channel: process.env.OPENCOMMS_BROWSER_CHANNEL || "chrome", headless: true })
const model = await scriptedModel()

async function exercise(native) {
  const mode = native ? "native" : "http"
  const project = join(root, mode)
  mkdirSync(project)
  process.env.OPENCOMMS_CONFIG_DIR = join(root, "config-" + mode)
  const credentials = new CredentialStore(new MemoryBackend(), {})
  const server = await startGuiServer({
    projectDir: project,
    hostname: "127.0.0.1",
    port: 0,
    lifecycle: {
      onStopped() {},
      runtimeHost(host) {
        host.options.deps = { ...host.options.deps, credentials }
      },
    },
  })
  const origin = "http://127.0.0.1:" + server.port
  const errors = []
  const dispatch = async (cmd, args = {}) => {
    const id = crypto.randomUUID()
    const deps = { ...server.bridgeDeps(), getCoreDeps: server.bridgeDeps, write() {}, error() {} }
    return { ...(await dispatchBridgeCommand(deps, { id, cmd, args })), id, request_id: id, operation: cmd }
  }
  const must = async (cmd, args) => {
    const result = await dispatch(cmd, args)
    assert.equal(result.ok, true, cmd + ": " + result.message)
    return result.data
  }
  const state = () => must("runtime_state")
  const find = async (id) => (await state()).tasks.find((task) => task.id === id)
  const until = async (id, check) => {
    for (const end = Date.now() + 20_000; ;) {
      const task = await find(id)
      if (check(task)) return task
      if (Date.now() > end) throw new Error("Timed out: " + JSON.stringify(task).slice(0, 500))
      await new Promise((done) => setTimeout(done, 25))
    }
  }

  // What the page sends, and what happens to it. A fault gets the real send, and returns an answer or loses it.
  const sent = []
  const faults = []
  let unreadable = 0
  const LOST = { lost: true }
  const fault = (...next) => faults.push(...next)
  const answer = (value) => async () => value
  const unavailable = { ok: false, code: "temporarily_unavailable", message: "The runtime is busy." }

  try {
    const save = async (change) =>
      must("runtime_settings", { expected_revision: (await state()).settings_revision, ...change })
    const base_url = "http://127.0.0.1:" + model.address().port + "/v1"
    const provider = { id: "fake", kind: "openai-compatible", base_url, credential: { source: "none" } }
    await save({ provider: { ...provider, default_model: "fake-model" } })
    await save({ master: { provider: "fake", model: "fake-model" } })
    await must("runtime_control", { action: "activate" })
    const deploy = async (name) => {
      await must("runtime_agent", { action: "deploy", name, template: "general" })
      return (await state()).agents.find((agent) => agent.name === name).id
    }
    const builder = await deploy("builder")
    const checker = await deploy("checker")
    const create = async (title, depends_on = []) => {
      const known = new Set((await state()).tasks.map((task) => task.id))
      const spec = { title, description: "Do it", criteria: ["works"], assign_to: builder, depends_on }
      await must("runtime_task", { action: "create", ...spec })
      return (await state()).tasks.find((task) => !known.has(task.id)).id
    }
    const failed = async (title) => {
      const id = await create(title)
      await until(id, (task) => task.status === "failed")
      return id
    }
    const rejected = await create("Build " + HOSTILE)
    await until(rejected, (task) => task.status === "completed")
    const waiting = await create("Publish notes", [rejected])
    await must("runtime_task", { action: "verify", task_id: rejected, agent_id: checker })
    await until(rejected, (task) => task.verification?.status === "failed")
    const broken = await failed("Break one")
    const hidden = "example-hidden-value-849126"
    // Keep this task behind an unmet prerequisite. Cancelling an in-flight turn would hold the
    // builder for an operator decision before it could accept the later test assignments.
    const stopped = await create("Stop me " + hidden, [waiting])
    assert.equal((await find(stopped)).status, "blocked")
    await must("runtime_task", { action: "update", task_id: stopped, status: "cancelled" })
    await credentials.set("SYNTH_KEY", hidden)

    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" })
    page.setDefaultTimeout(10_000)
    page.on("pageerror", (error) => errors.push(error.message))
    if (native) {
      await page.exposeFunction("__fixture", async (cmd, args) => {
        if (cmd === "runtime_state" && unreadable && unreadable-- > 0) return { reject: "unknown" }
        if (cmd !== "runtime_task") return { reply: await dispatch(cmd, args) }
        sent.push(args)
        const act = faults.shift()
        const result = act ? await act(() => dispatch(cmd, args)) : await dispatch(cmd, args)
        if (result.lost || result.outcome === "not_executed") return { reject: result.outcome ?? "unknown" }
        const id = crypto.randomUUID()
        return { reply: { ...result, id, request_id: id, operation: cmd } }
      })
      await page.addInitScript(() => {
        const invoke = async (name, payload) => {
          const command = name === "orchestrator_invoke" ? payload.cmd : name
          const { reply, reject } = await window.__fixture(command, payload?.args || {})
          if (!reject) return reply
          // The shape of BridgeError in desktop/src-tauri/src/dispatch.rs.
          throw {
            ok: false,
            code: "temporarily_unavailable",
            message: "Coordinator did not return a confirmed outcome.",
            request_id: "rust-request",
            operation: command,
            outcome: reject,
            error: { state: "temporarily_unavailable" },
          }
        }
        window.__TAURI__ = { core: { invoke } }
      })
    } else {
      await page.route("**/api/runtime", (route) =>
        unreadable && unreadable-- > 0 ? route.abort("connectionreset") : route.continue(),
      )
      await page.route("**/api/runtime/tasks", async (route) => {
        sent.push(route.request().postDataJSON())
        const act = faults.shift()
        if (!act) return route.continue()
        let real
        const result = await act(async () => {
          real = await route.fetch()
          return await real.json()
        })
        if (result.lost) return route.abort("connectionreset")
        const id = route.request().headers()["x-opencomms-operation-id"]
        return route.fulfill({
          status: result.ok ? 200 : result.code ? 400 : 500,
          contentType: "application/json",
          headers: { "X-OpenComms-Request-Id": id },
          body: JSON.stringify({ ...result, request_id: id }),
        })
      })
    }
    await page.goto(native ? origin : origin + "/#ticket=" + server.issueTicket())
    const ready = (route) => page.waitForFunction((name) => document.body.dataset.viewReady === name, route)
    await page.waitForFunction(() => document.body.dataset.viewReady !== undefined)
    // An operator can switch the page's own refresh off, so nothing here may depend on it.
    await page.evaluate(() => (prefs.refresh = 0))
    const show = async () => {
      await page.evaluate(() => renderRoute("runtime-agents"))
      await ready("runtime-agents")
    }
    await show()

    const title = page.locator("#modalTitle")
    const titled = (text) => title.filter({ hasText: text }).waitFor()
    const submit = page.locator("#modalForm [type=submit]")
    const note = page.locator("#modalForm [name=note]")
    const worker = page.locator("#modalForm [name=worker]")
    const problem = (text) => page.locator("#modalForm .form-error").filter({ hasText: text }).waitFor()
    const open = async (id) => {
      await page.locator('[data-rework="' + id + '"]').click()
      await titled("Redo this task")
    }
    const discard = async () => {
      await page.keyboard.press("Escape")
      await page.locator("#modalDiscard").click()
      await title.waitFor({ state: "detached" })
    }
    const review = async (id, text = "Use CMake") => {
      await open(id)
      await note.fill(text)
      await submit.click()
      await titled("Review rework")
    }
    const count = async () => (await state()).tasks.length
    const listed = () => page.locator("[data-rework]").evaluateAll((all) => all.map((el) => el.dataset.rework))

    // Keep these dialogs the same size so the next click lands directly on the new confirmation.
    // Use the shared dialog stack and no transport, then exercise actual rework with both transports below.
    for (const gesture of ["double click", "held Enter"]) {
      await page.evaluate(() => {
        window.reviewSubmissions = 0
        modal("Draft", "Read the plan", "Review", () => {
          const review = modal("Check", "Read the plan", "Accept", () => {
            window.reviewSubmissions++
          })
          review.form.querySelector("[type=submit]").focus()
        })
      })
      if (gesture === "double click") await submit.dblclick()
      else {
        await submit.focus()
        await page.keyboard.down("Enter")
        await titled("Check")
        await page.keyboard.down("Enter")
        await page.keyboard.up("Enter")
      }
      await titled("Check")
      assert.equal(await page.evaluate(() => window.reviewSubmissions), 0, gesture + " stopped at review")
      await submit.focus()
      await page.keyboard.press("Enter")
      assert.equal(await page.evaluate(() => window.reviewSubmissions), 1, "fresh confirmation")
      await page.evaluate(() => {
        document.querySelector("#modalForm").dataset.requiresRefresh = "true"
        document.querySelector("#modalForm").requestSubmit()
      })
      assert.equal(await page.evaluate(() => window.reviewSubmissions), 1, "stale form locked")
      await page.locator("#modalCancel").click()
    }

    // What is offered, and how text written by agents is shown.
    assert.deepEqual(await listed(), [stopped, broken, rejected])
    assert.equal(
      await page.locator('[data-rework="' + rejected + '"]').getAttribute("aria-label"),
      "Rework: Build " + HOSTILE,
    )
    await open(rejected)
    const form = await page.locator("#rtRework").innerText()
    for (const text of [
      rejected,
      "rejected in review",
      "Original instructions",
      "Do it",
      "Acceptance criterion 1",
      "works",
      "Built.",
      "The build fails on Windows. " + HOSTILE,
      "untrusted",
    ])
      assert.ok(form.includes(text), text)
    assert.doesNotMatch(form, /hunter2|\u202e/)
    assert.match(form, /reversed/)
    assert.equal(await page.locator("#rtRework img, #rtReworkPanel img").count(), 0)
    assert.equal(
      await page.locator("#modalForm [name=reviewed]").count(),
      0,
      "Nothing was stopped, so nothing to check",
    )
    const labels = await worker.locator("option").allInnerTexts()
    assert.equal(labels.length, 2, "The master is never offered")
    assert.match(labels[0], new RegExp("^builder · previous worker .*" + builder + "$"))
    assert.match(labels[1], new RegExp("^checker · reviewed it .*" + checker + "$"))

    // An untouched form closes at once, and a background refresh keeps the keyboard where it was.
    await page.keyboard.press("Escape")
    await title.waitFor({ state: "detached" })
    await page.locator('[data-rework="' + broken + '"]').focus()
    await page.evaluate(() => refreshCurrent(true))
    assert.equal(await page.evaluate(() => document.activeElement?.dataset.rework), broken, "Focus after a refresh")
    await open(rejected)

    // The form refuses what the runtime would refuse, and never changes what was typed.
    await note.fill("  \n ")
    await submit.click()
    await problem("Write what needs to change.")
    assert.equal(await note.evaluate((el) => el === document.activeElement), true, "Focus returns to the note")
    const long = "Long note. " + "x".repeat(3990)
    await note.fill(long)
    await submit.click()
    await problem("The note is 4001 characters. Shorten it to 4000.")
    assert.equal(await note.inputValue(), long)
    await note.fill(long.slice(0, 4000))
    await submit.click()
    await titled("Review rework")
    assert.ok((await page.locator("#rtRework").innerText()).includes(long.slice(0, 4000)))
    await discard()
    assert.equal(sent.length, 0, "Nothing is sent before the review is confirmed")

    // By keyboard only, with the answer lost after the work was saved. A retry repeats the same request, not the work.
    const text = "Use CMake.\nTest on Windows."
    await page.locator('[data-rework="' + rejected + '"]').focus()
    await page.keyboard.press("Enter")
    await titled("Redo this task")
    assert.equal(await worker.evaluate((el) => el === document.activeElement), true)
    await page.keyboard.press("Tab")
    await page.keyboard.type("Use CMake.")
    await page.keyboard.press("Enter")
    await page.keyboard.type("Test on Windows.")
    await page.keyboard.press("Tab")
    await page.keyboard.press("Tab")
    assert.equal(await submit.evaluate((el) => el === document.activeElement), true)
    await page.keyboard.press("Enter")
    await titled("Review rework")
    assert.equal(await page.locator("#modalCancel").evaluate((el) => el === document.activeElement), true)
    await page.keyboard.press("Escape")
    await page.locator("#modalKeep").waitFor()
    await page.keyboard.press("Enter")
    await titled("Review rework")
    await page.locator("#rtReworkBack").focus()
    await page.keyboard.press("Enter")
    await titled("Redo this task")
    assert.deepEqual([await note.inputValue(), await worker.inputValue()], [text, builder], "Back keeps what was typed")
    await submit.click()
    await titled("Review rework")
    const before = await count()
    fault(async (send) => {
      assert.equal((await send()).ok, true)
      return LOST
    })
    await submit.click()
    await titled("Rework not confirmed")
    assert.match(await page.locator("#rtRework").innerText(), /may already exist.*cannot assign the work twice/s)
    assert.equal(await page.locator("#modalCancel").evaluate((el) => el === document.activeElement), true)
    await page.screenshot({ path: join(evidence, "rework-unclear-" + mode + ".png") })
    await submit.click()
    await titled("Rework assigned")
    assert.equal(sent.length, 2)
    const own = ({ action, task_id, agent_id, note, operation_id }) => ({
      action,
      task_id,
      agent_id,
      note,
      operation_id,
    })
    assert.deepEqual(own(sent[0]), own(sent[1]), "The retry is the same request")
    assert.match(sent[0].operation_id, /^gui_rework_/)
    assert.match(sent[0].expected_task, /^rt1_[0-9a-f]{32}$/)
    assert.equal(sent[0].expected_task, sent[1].expected_task)
    assert.deepEqual([sent[0].task_id, sent[0].agent_id, sent[0].note], [rejected, builder, text])
    assert.equal("confirm_stopped" in sent[0], false)
    assert.equal(await count(), before + 1, "Exactly one replacement")
    const old = await find(rejected)
    const made = old.verification.replaced_by
    assert.equal(old.verification.notes.startsWith("The build fails on Windows."), true, "The earlier review is kept")
    if (!native) await page.screenshot({ path: join(evidence, "rework-assigned.png") })
    const result = await page.locator("#rtRework").innerText()
    for (const part of [made, rejected, builder, "independent review"]) assert.ok(result.includes(part), part)
    assert.deepEqual((await find(waiting)).depends_on, [made], "Work that had not started waits for the new task")
    await page.keyboard.press("Escape")
    await title.waitFor({ state: "detached" })
    assert.equal(await page.locator("#view").evaluate((el) => el === document.activeElement), true)
    await page.locator('[data-rework="' + rejected + '"]').waitFor({ state: "detached" })

    // Stopped work: the operator must say that they checked what it already did.
    await open(stopped)
    assert.equal((await page.content()).includes(hidden), false)
    assert.match(await page.locator("#rtRework").innerText(), /stopped before it started/)
    await note.fill("Start again")
    await submit.click()
    assert.equal(await title.innerText(), "Redo this task", "The box is required")
    await page.locator("#modalForm [name=reviewed]").check()
    await submit.click()
    await titled("Review rework")
    await submit.click()
    await titled("Rework assigned")
    assert.equal(sent.at(-1).confirm_stopped, true)
    assert.ok((await find(stopped)).verification.replaced_by)
    await page.keyboard.press("Escape")
    await page.locator('[data-rework="' + stopped + '"]').waitFor({ state: "detached" })

    // Answers that prove nothing stay unclear, and nothing is repeated without the operator.
    const total = await count()
    const unclear = {
      "a lost request": LOST,
      "an uncertain save": { ok: false, code: "outcome_uncertain", message: "The save is not confirmed." },
      "a refusal code with an unknown outcome": {
        ok: false,
        code: "execution_failed",
        outcome: "unknown",
        message: "Not confirmed.",
      },
      "a failure without a code": { ok: false, message: "Operation failed." },
      "a success without a receipt": { ok: true, message: "Task reassigned." },
      "a contradictory outcome": {
        ok: true,
        outcome: "failed",
        message: "Task reassigned.",
        data: { task_id: "task_" + "a".repeat(20), rework_of: broken },
      },
      "a receipt for the same task": { ok: true, message: "Saved", data: { task_id: broken, rework_of: broken } },
      "a receipt with a refusal code": {
        ok: true,
        code: "permission_denied",
        message: "Saved",
        data: { task_id: "task_" + "a".repeat(20), rework_of: broken },
      },
    }
    for (const [name, value] of Object.entries(unclear)) {
      const from = sent.length
      await review(broken)
      fault(answer(value))
      await submit.click()
      await titled("Rework not confirmed")
      assert.equal(sent.length, from + 1, name)
      await discard()
    }

    // A definite refusal keeps the note. After an unclear answer, only an answer about the first request may settle it.
    for (const [name, value] of Object.entries({
      "busy, and the task has no replacement": unavailable,
      forbidden: { ok: false, code: "permission_denied", message: "Not allowed." },
      "refused by the runtime": { ok: false, code: "execution_failed", message: "The task changed." },
      ...(native ? { "never left the desktop app": { ok: false, outcome: "not_executed", message: "Offline" } } : {}),
    })) {
      await review(broken, "Keep this note")
      fault(answer(value))
      await submit.click()
      await problem("No work was assigned.")
      assert.equal(await title.innerText(), "Review rework", name)
      await page.locator("#rtReworkBack").click()
      await titled("Redo this task")
      assert.equal(await note.inputValue(), "Keep this note", name)
      await discard()
    }
    await review(broken, "Keep this note")
    fault(answer(LOST), answer(unavailable), answer({ ok: false, code: "permission_denied", message: "Not allowed." }))
    if (native) fault(answer({ ok: false, outcome: "not_executed", message: "Offline" }))
    const tries = faults.length
    for (let i = 0; i < tries; i++) {
      const from = sent.length
      await submit.click()
      await page.waitForFunction(() => document.querySelector("#modalForm")?.getAttribute("aria-busy") !== "true")
      await titled("Rework not confirmed")
      assert.equal(sent.length, from + 1)
    }
    fault(answer({ ok: false, code: "execution_failed", message: "The task changed." }))
    await submit.click()
    await titled("Review rework")
    await problem("No work was assigned.")
    assert.equal(new Set(sent.slice(-tries - 1).map((args) => args.operation_id)).size, 1)
    await discard()
    assert.equal(await count(), total, "None of these assigned any work")

    // The console can report "unavailable" after the work was saved. If the task cannot be read, that proves nothing either.
    await review(broken)
    fault(async () => {
      unreadable = 1
      return unavailable
    })
    await submit.click()
    await titled("Rework not confirmed")
    await discard()
    await show()
    await review(broken, "Saved but unavailable")
    fault(async (send) => {
      assert.equal((await send()).ok, true)
      return { ...unavailable, message: "Workspace changed during the operation." }
    })
    await submit.click()
    await titled("Rework not confirmed")
    const replaced = await page.locator("#rtRework").innerText()
    assert.ok(replaced.includes((await find(broken)).verification.replaced_by))
    assert.ok(replaced.includes("Saved but unavailable"))
    assert.equal(await submit.isVisible(), false, "There is nothing to send again")
    assert.equal(await count(), total + 1)
    await page.keyboard.press("Escape")

    // Nothing is sent when the task, its worker or the runtime changed after the review.
    const changed = await failed("Break two")
    await show()
    await review(changed, "Keep this note")
    const quiet = sent.length
    unreadable = 1
    await submit.click()
    await problem("The task could not be checked. Nothing was sent.")
    await must("runtime_task", { action: "update", task_id: changed, status: "cancelled" })
    await submit.click()
    await problem("The task changed since this was prepared. Nothing was sent.")
    await page.locator("#rtReworkBack").click()
    await titled("Redo this task")
    assert.equal(await note.inputValue(), "Keep this note", "The note survives a second review")
    await page.locator("#modalForm [name=reviewed]").check() // Now it is stopped work, which the first review never asked about.
    await submit.click()
    await titled("Review rework")
    const elsewhere = { task_id: changed, agent_id: checker, note: "Elsewhere", confirm_stopped: true }
    await must("runtime_task", { action: "rework", ...elsewhere, expected_task: (await find(changed)).rework_revision })
    await submit.click()
    await problem("The task changed since this was prepared. Nothing was sent.")
    await page.locator("#rtReworkBack").click()
    await problem("Copy your note if you still need it.")
    assert.ok((await page.locator("#rtRework").innerText()).includes("Keep this note"))
    await discard()
    const orphan = await failed("Break three " + "long".repeat(40))
    await show()
    await open(orphan)
    await worker.selectOption(checker)
    await note.fill("Try the other worker")
    await submit.click()
    await titled("Review rework")
    await must("runtime_agent", { action: "stop", agent_id: checker })
    await submit.click()
    await problem("The chosen worker is no longer running. Nothing was sent.")
    await page.locator("#rtReworkBack").click()
    await titled("Redo this task")
    assert.deepEqual([await note.inputValue(), await worker.inputValue()], ["Try the other worker", builder])
    assert.equal(sent.length, quiet)
    await discard()

    // Saved, answer lost, and the operator closes instead of retrying: the page must not go on offering that task.
    const lost = await failed("Break four")
    await show()
    await review(lost)
    fault(async (send) => {
      assert.equal((await send()).ok, true)
      return LOST
    })
    await submit.click()
    await titled("Rework not confirmed")
    await discard()
    await page.locator('[data-rework="' + lost + '"]').waitFor({ state: "detached" })

    // Narrow and wide windows. Stopped work has the longest form.
    const halted = await failed("Break five")
    await must("runtime_task", { action: "update", task_id: halted, status: "cancelled" })
    for (const width of [1280, 821, 360]) {
      await page.setViewportSize({ width, height: 800 })
      await show()
      const fits = (selector) =>
        page.evaluate((selector) => {
          const box = document.querySelector(selector).getBoundingClientRect()
          const wide = [...document.querySelectorAll(selector + " *")].filter(
            (el) => el.tagName !== "OPTION" && el.getBoundingClientRect().right > box.right + 1,
          )
          return [document.documentElement.scrollWidth > innerWidth, wide.map((el) => el.className || el.tagName)]
        }, selector)
      assert.deepEqual(await fits("#rtReworkPanel"), [false, []], "Panel at " + width)
      if (!native) await page.screenshot({ path: join(evidence, "rework-panel-" + width + ".png"), fullPage: true })
      await open(orphan)
      assert.deepEqual(await fits(".modal"), [false, []], "Form at " + width)
      if (!native) await page.screenshot({ path: join(evidence, "rework-form-" + width + ".png") })
      await note.fill("word".repeat(200))
      await submit.click()
      await titled("Review rework")
      assert.deepEqual(await fits(".modal"), [false, []], "Review at " + width)
      if (!native) await page.screenshot({ path: join(evidence, "rework-review-" + width + ".png") })
      await discard()
      await open(halted)
      assert.match(await page.locator("#rtRework").innerText(), /not confirmed or undone/)
      await page.locator("#modalForm [name=reviewed]").scrollIntoViewIfNeeded()
      assert.deepEqual(await fits(".modal"), [false, []], "Stopped work at " + width)
      if (!native) await page.screenshot({ path: join(evidence, "rework-stopped-" + width + ".png") })
      await page.keyboard.press("Escape")
      await title.waitFor({ state: "detached" })
    }
    await page.setViewportSize({ width: 1280, height: 900 })

    // Without a live worker the work stays visible but cannot be assigned.
    await must("runtime_agent", { action: "stop", agent_id: builder })
    await show()
    assert.equal(await page.locator('[data-rework="' + orphan + '"]').isDisabled(), true)
    assert.match(await page.locator("#rtReworkPanel").innerText(), /Deploy a worker/)
    await deploy("helper")
    await show()

    // Another project: an open rework is closed with the old project, and one left open elsewhere sends nothing.
    await review(orphan)
    await page.evaluate(() => projectResets.forEach((reset) => reset()))
    await title.waitFor({ state: "detached" })
    await show()
    await review(orphan)
    const other = join(root, mode + "-other")
    mkdirSync(other)
    await must("workspace_select", { path: other })
    await submit.click()
    await page.locator("#accessDialog").waitFor()
    assert.equal(sent.length, quiet + 1, "Nothing was sent to the other project")
    assert.equal(faults.length, 0)
    assert.equal(await page.evaluate(() => window.hacked), undefined)
    assert.deepEqual(errors, [])
    await page.close()
  } finally {
    await server.close()
  }
  console.log("ok rework over " + (native ? "the desktop bridge" : "HTTP"))
}

try {
  await exercise(false)
  await exercise(true)
} finally {
  await browser.close()
  model.closeAllConnections()
  model.close()
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
