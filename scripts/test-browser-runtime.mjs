/** Real Chrome, real coordinator, scripted OpenAI-compatible model server.
 * Drives the runtime console end to end: setup card, provider and master
 * configuration, streamed chat, a denied permission from the side panel,
 * the deploy wizard, the agents view and honest usage figures. The native
 * branch substitutes the IPC transport, not the backend. */
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { startGuiServer } from "../dist/gui/server.js"
import { CredentialStore, MemoryBackend } from "../dist/runtime/credentials.js"
import { inSerialTransport } from "../dist/runtime/operations.js"
import { dispatchBridgeCommand } from "../dist/orchestrator/bridge.js"
import { settingsFile } from "../dist/runtime/settings.js"
const pkg = process.env.OPENCOMMS_PLAYWRIGHT_PATH
const { chromium } = await (pkg ? import(pathToFileURL(pkg).href) : import("playwright"))
const root = mkdtempSync(join(tmpdir(), "opencomms-runtime-console-"))
mkdirSync(".verification", { recursive: true })
let browser

const MASTER_MARKER = "acting as the master AI"
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** A queued-reply OpenAI-compatible server. Never a provider integration. */
function startFakeProvider(mode) {
  const state = { calls: [] }
  const server = createServer((req, res) => {
    const chunks = []
    req.on("data", (c) => chunks.push(c))
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8")
      let body = null
      try {
        body = raw ? JSON.parse(raw) : null
      } catch {
        /* keep null */
      }
      const url = new URL(req.url, "http://127.0.0.1")
      if (req.method === "GET" && url.pathname.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ object: "list", data: [{ id: "fake-model", context_length: 100000 }] }))
        return
      }
      if (req.method !== "POST" || !url.pathname.endsWith("/chat/completions")) {
        res.writeHead(404, { "content-type": "application/json" })
        res.end('{"error":{"message":"unexpected path"}}')
        return
      }
      state.calls.push(body)
      const messages = (body && body.messages) || []
      const isMaster = messages.some((m) => m && m.role === "system" && String(m.content || "").includes(MASTER_MARKER))
      const hasToolResult = messages.some((m) => m && m.role === "tool")
      const lastUser = [...messages].reverse().find((m) => m && m.role === "user")
      const wantsTool =
        isMaster && !hasToolResult && /run a command/i.test(String((lastUser && lastUser.content) || ""))
      const send = (objs) => {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
        const push = (o) => res.write("data: " + JSON.stringify(o) + "\n\n")
        ;(async () => {
          for (const o of objs) {
            push(o)
            if (o.__delay) await sleep(o.__delay)
          }
          res.write("data: [DONE]\n\n")
          res.end()
        })()
      }
      const text = (content) => ({ choices: [{ delta: { content }, finish_reason: null }] })
      const finish = (reason) => ({ choices: [{ delta: {}, finish_reason: reason }] })
      if (!isMaster) {
        send([text("Worker ready."), finish("stop")])
        return
      }
      if (hasToolResult) {
        send([text("Denied as requested; nothing was executed."), finish("stop")])
        return
      }
      if (wantsTool) {
        send([
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_fake_" + state.calls.length,
                      function: { name: "run_command", arguments: JSON.stringify({ command: "echo runtime-probe" }) },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          },
          finish("tool_calls"),
        ])
        return
      }
      send([{ __delay: 350, ...text("Streaming ") }, text("works."), finish("stop")])
    })
  })
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address()
      resolve({
        state,
        base: "http://127.0.0.1:" + port + "/v1",
        close: (cb) => {
          server.closeAllConnections()
          server.close(cb)
        },
      })
    })
  })
}

async function exercise(native) {
  const mode = native ? "native-contract" : "browser"
  const project = join(root, mode + " project")
  mkdirSync(project)
  process.env.OPENCOMMS_CONFIG_DIR = join(root, "config-" + mode)
  const fake = await startFakeProvider(mode)
  // Keep synthetic credentials out of the user's keyring, including on hosts without a desktop session.
  const backend = new MemoryBackend()
  const credentials = new CredentialStore(backend, {})
  let host
  const server = await startGuiServer({
    projectDir: project,
    hostname: "127.0.0.1",
    port: 0,
    lifecycle: {
      onStopped() {},
      runtimeHost(value) {
        value.options.deps = { ...value.options.deps, credentials }
        host = value
      },
    },
  })
  const origin = "http://127.0.0.1:" + server.port
  const errors = []
  // Every write the console page sends to the runtime, by command, on either transport.
  const writes = []
  const RUNTIME_WRITES = /^runtime_(chat|control|agent|task|permission)$/
  const writeCount = (name) => writes.filter((w) => w === name || w.startsWith(name + ":")).length
  let page
  try {
    page = await browser.newPage({ viewport: { width: 1200, height: 800 } })
    page.setDefaultTimeout(30000)
    page.on("pageerror", (e) => errors.push("pageerror: " + e.message))
    if (native) {
      await page.exposeFunction("__fixture", async (cmd, args) => {
        if (RUNTIME_WRITES.test(cmd)) writes.push(cmd + ":" + (args?.action ?? ""))
        const id = crypto.randomUUID()
        const dispatch = () =>
          dispatchBridgeCommand(
            { ...server.bridgeDeps(), getCoreDeps: server.bridgeDeps, write() {}, error() {} },
            { id, cmd, args },
          )
        const result = await (cmd === "runtime_agent" ? inSerialTransport(dispatch) : dispatch())
        return { ...result, id, request_id: id, operation: cmd }
      })
      await page.addInitScript(() => {
        window.__TAURI__ = {
          core: {
            invoke: (cmd, payload) =>
              window.__fixture(cmd === "orchestrator_invoke" ? payload.cmd : cmd, payload?.args || {}),
          },
        }
      })
    }
    if (!native) {
      const names = {
        chat: "runtime_chat",
        control: "runtime_control",
        agents: "runtime_agent",
        tasks: "runtime_task",
        permissions: "runtime_permission",
      }
      page.on("request", (req) => {
        const path = new URL(req.url()).pathname
        const name = path.startsWith("/api/runtime/") ? names[path.split("/").pop()] : undefined
        if (req.method() !== "GET" && name) writes.push(name + ":" + (req.postDataJSON()?.action ?? ""))
      })
    }
    // ---- OC21-A15-C: settings revisions across two windows (drafts, comparison, removals, receipts, project change) ----
    const settingsWrites = []
    const hooksFor = new WeakMap()
    const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
    async function openWindow(label) {
      const w = await browser.newPage({ viewport: { width: 1200, height: 800 } })
      w.setDefaultTimeout(30000)
      w.on("pageerror", (e) => errors.push(label + " pageerror: " + e.message))
      const hooks = { delayMs: 0, replyDelayMs: 0, dropBefore: false, dropAfter: false, getHold: null }
      hooksFor.set(w, hooks)
      if (native) {
        await w.exposeFunction("__fixture", async (cmd, args) => {
          const settings = cmd === "runtime_settings"
          if (cmd === "runtime_state" && hooks.getHold && --hooks.getHold.left <= 0) {
            const hold = hooks.getHold
            hooks.getHold = null
            await delay(hold.ms)
          }
          if (settings && hooks.dropBefore) {
            hooks.dropBefore = false
            throw new Error("The bridge closed before the request was delivered.")
          }
          if (settings && hooks.delayMs) await delay(hooks.delayMs)
          const id = crypto.randomUUID()
          const result = await dispatchBridgeCommand(
            { ...server.bridgeDeps(), getCoreDeps: server.bridgeDeps, write() {}, error() {} },
            { id, cmd, args },
          )
          if (settings) settingsWrites.push({ label, body: args, ok: result.ok })
          if (settings && hooks.replyDelayMs) await delay(hooks.replyDelayMs)
          if (settings && hooks.dropAfter) {
            hooks.dropAfter = false
            throw new Error("The bridge closed before the receipt arrived.")
          }
          return { ...result, id, request_id: id, operation: cmd }
        })
        await w.addInitScript(() => {
          window.__TAURI__ = {
            core: {
              invoke: (cmd, payload) =>
                window.__fixture(cmd === "orchestrator_invoke" ? payload.cmd : cmd, payload?.args || {}),
            },
          }
        })
      } else {
        await w.route("**/api/runtime", async (route) => {
          if (route.request().method() === "GET" && hooks.getHold && --hooks.getHold.left <= 0) {
            const hold = hooks.getHold
            hooks.getHold = null
            await delay(hold.ms)
          }
          return route.continue()
        })
        await w.route("**/api/runtime/settings", async (route) => {
          const request = route.request()
          if (request.method() !== "POST") return route.continue()
          if (hooks.dropBefore) {
            hooks.dropBefore = false
            return route.abort("connectionreset")
          }
          if (hooks.delayMs) await delay(hooks.delayMs)
          const response = await route.fetch()
          settingsWrites.push({ label, body: request.postDataJSON(), ok: response.ok() })
          if (hooks.replyDelayMs) await delay(hooks.replyDelayMs)
          if (hooks.dropAfter) {
            hooks.dropAfter = false
            return route.abort("connectionreset")
          }
          return route.fulfill({ response })
        })
      }
      await w.goto(native ? origin : origin + "/#ticket=" + server.issueTicket())
      await w.waitForFunction(() => document.body.dataset.viewReady !== undefined)
      // The page's own timed refresh is not under test here: an open window shows what it was last shown until a step says otherwise.
      await w.evaluate(() => {
        prefs.refresh = 0
      })
      return w
    }
    const readyOn = (w, route) => w.waitForFunction((r) => document.body.dataset.viewReady === r, route)
    const showSettings = async (w) => {
      if ((await w.evaluate(() => document.body.dataset.viewReady)) !== "runtime-settings") {
        await w.locator('[data-nav="runtime-settings"]').click()
        await readyOn(w, "runtime-settings")
      } else await w.evaluate(() => renderRuntimeSettings({ fresh: true }))
      await w.locator("#rtLimitsForm").waitFor()
      await w.waitForFunction(() => !!document.querySelector("#rtLimitsForm input[name=max_agents]"))
    }
    const stored = (w) =>
      w.evaluate(async () => {
        const r = await api("/api/runtime")
        const s = r.data.settings
        return {
          revision: r.data.settings_revision,
          agents: s.runtime.max_agents,
          hops: s.runtime.max_message_hops,
          instructions: (s.master || {}).instructions || "",
          providers: s.providers,
          templates: r.data.templates,
        }
      })
    // A write made straight through the page's own transport, from the revision it reads now.
    const put = (w, body) =>
      w.evaluate(async (payload) => {
        const now = await api("/api/runtime")
        return api("/api/runtime/settings", {
          method: "POST",
          body: JSON.stringify(Object.assign({ expected_revision: now.data.settings_revision }, payload)),
        })
      }, body)
    const sent = (from) => settingsWrites.length - from
    // Waits for a success toast, then clears the toasts so that the next wait sees only what comes after it.
    const tick = (w) => w.evaluate(() => document.getElementById("toastRoot")?.replaceChildren())
    const saved = async (w) => {
      await w
        .locator("#toastRoot .toast")
        .filter({ hasText: /saved|removed/i })
        .first()
        .waitFor()
      await tick(w)
    }
    async function projectChangeWorkflow() {
      const A = await openWindow("A2")
      const B = await openWindow("B2")
      try {
        await showSettings(A)
        await B.locator('[data-nav="runtime-settings"]').click()
        await readyOn(B, "runtime-settings")
        assert.equal((await put(A, { runtime: { max_agents: 14 } })).ok, true)
        await showSettings(A)
        await A.locator('#rtLimitsForm input[name="max_agents"]').fill("15")
        const other = join(root, mode + " other project")
        mkdirSync(other)
        await B.evaluate(
          async (path) => api("/api/workspace", { method: "POST", body: JSON.stringify({ path }) }),
          other,
        )
        await A.locator("#rtLimitsForm button[type=submit]")
          .click()
          .catch(() => undefined)
        await delay(800)
        assert.equal(
          JSON.parse(readFileSync(settingsFile(), "utf8")).runtime.max_agents,
          14,
          "the window of the previous project changed nothing in the stored settings",
        )
        // A genuine project change discards the old window's drafts.
        assert.ok(
          (await A.evaluate(() => rtDrafts.size)) > 0,
          "the window still holds its draft until the project is reset",
        )
        assert.equal(
          await A.evaluate(() => {
            projectResets.forEach((reset) => reset())
            return rtDrafts.size
          }),
          0,
        )
      } finally {
        await A.close()
        await B.close()
      }
    }
    async function revisionWorkflow() {
      const A = await openWindow("A")
      const B = await openWindow("B")
      try {
        await showSettings(A)
        await B.locator('[data-nav="runtime-settings"]').click()
        await readyOn(B, "runtime-settings")
        const baseline = async () => {
          assert.equal((await put(A, { runtime: { max_agents: 8, max_message_hops: 12 } })).ok, true)
          await showSettings(A)
          await showSettings(B)
        }
        const field = (w, name) => w.locator('#rtLimitsForm input[name="' + name + '"]')
        const compare = (w) => w.locator("#modalTitle").filter({ hasText: "Settings changed" })

        // 1. Two windows, two different limits: the stale second save is refused, compared, and both changes are kept.
        for (const [first, second] of [
          [A, B],
          [B, A],
        ]) {
          await baseline()
          const from = settingsWrites.length
          const agents = first === A
          await field(first, agents ? "max_agents" : "max_message_hops").fill(agents ? "10" : "7")
          await first.locator("#rtLimitsForm button[type=submit]").click()
          await saved(first)
          await field(second, agents ? "max_message_hops" : "max_agents").fill(agents ? "7" : "10")
          await second.locator("#rtLimitsForm button[type=submit]").click()
          await compare(second).waitFor()
          const afterRefusal = await stored(second)
          assert.deepEqual(
            [afterRefusal.agents, afterRefusal.hops],
            [agents ? 10 : 8, agents ? 12 : 7],
            "the stale save changed nothing",
          )
          assert.equal(sent(from), 2, "one save and one refused stale save so far")
          await second.locator("#modalForm [type=submit]").click()
          await saved(second)
          const merged = await stored(second)
          assert.deepEqual([merged.agents, merged.hops], [10, 7], "both changes were kept")
          assert.equal(sent(from), 3, "the reviewed merge was one more write")
          assert.deepEqual(
            settingsWrites.slice(from).map((w) => Object.keys(w.body.runtime || {}).join(",")),
            agents
              ? ["max_agents", "max_message_hops", "max_message_hops"]
              : ["max_message_hops", "max_agents", "max_agents"],
            "only the changed field is ever sent",
          )
        }

        // 2. The same setting in both windows: a decision per field. Mine, or the stored value (which sends nothing).
        for (const pick of ["mine", "stored"]) {
          await baseline()
          const from = settingsWrites.length
          await field(A, "max_agents").fill("10")
          await A.locator("#rtLimitsForm button[type=submit]").click()
          await saved(A)
          await field(B, "max_agents").fill("11")
          await B.locator("#rtLimitsForm button[type=submit]").click()
          await compare(B).waitFor()
          await B.locator('#modalForm select[name="pick_max_agents"]').selectOption(pick)
          await B.locator("#modalForm [type=submit]").click()
          if (pick === "mine") await saved(B)
          else await compare(B).waitFor({ state: "detached" })
          assert.equal((await stored(B)).agents, pick === "mine" ? 11 : 10)
          assert.equal(sent(from), pick === "mine" ? 3 : 2, "choosing the stored value sends nothing")
        }

        // 3. Unrelated unsaved text is never lost, merged or sent by someone else's comparison, and keeps its own revision.
        await baseline()
        const initialInstructions = (await stored(B)).instructions
        await B.locator("#rtMasterInstructions").fill("unsaved note")
        let from = settingsWrites.length
        await field(A, "max_agents").fill("10")
        await A.locator("#rtLimitsForm button[type=submit]").click()
        await saved(A)
        await field(B, "max_agents").fill("11")
        await B.locator("#rtLimitsForm button[type=submit]").click()
        await compare(B).waitFor()
        await B.locator('#modalForm select[name="pick_max_agents"]').selectOption("mine")
        await B.locator("#modalForm [type=submit]").click()
        await saved(B)
        assert.equal(
          await B.locator("#rtMasterInstructions").inputValue(),
          "unsaved note",
          "the other draft survived the comparison",
        )
        assert.equal((await stored(B)).instructions, initialInstructions, "and nothing saved it")
        assert.equal(sent(from), 3)
        // Its own save is a stale one: compared first, never sent against a newer revision by itself.
        await B.locator("#rtMasterPromptForm button[type=submit]").click()
        await compare(B).waitFor()
        assert.equal(sent(from), 4, "exactly one refused attempt, from the click on that form")
        await B.locator("#modalForm [type=submit]").click()
        await saved(B)
        assert.equal((await stored(B)).instructions, "unsaved note")
        assert.equal((await stored(B)).agents, 11, "the earlier merge is untouched")
        assert.equal(sent(from), 5)
        await put(A, { master: { instructions: initialInstructions } })

        // 3b. A provider typed in one window while another stores the same ID: the comparison shows both entries, a lost
        //     reply (before or after the write) never produces an empty comparison, a second write or a silent loss.
        const providerForm = (w) => w.locator("#rtProviderForm")
        const typeProvider = async (w, model) => {
          await providerForm(w).locator('input[name="id"]').fill("editme")
          await providerForm(w).locator('input[name="base_url"]').fill(fake.base)
          await providerForm(w).locator('input[name="default_model"]').fill(model)
        }
        const providerNow = async (w) => (await stored(w)).providers.find((p) => p.id === "editme")
        const peer = async (model) =>
          assert.equal(
            (
              await put(B, {
                provider: {
                  id: "editme",
                  kind: "openai-compatible",
                  base_url: fake.base,
                  credential: { source: "none" },
                  default_model: model,
                },
              })
            ).ok,
            true,
          )
        const dropProvider = async () => {
          if (await providerNow(A)) {
            assert.equal((await put(A, { remove_provider: "editme" })).ok, true)
          }
        }
        for (const mode of ["before", "after", "none"]) {
          await dropProvider()
          await showSettings(A)
          await showSettings(B)
          from = settingsWrites.length
          await typeProvider(A, "newtyped")
          if (mode === "before") hooksFor.get(A).dropBefore = true
          if (mode === "after") hooksFor.get(A).dropAfter = true
          if (mode !== "after") await peer("newpeer")
          const mine = settingsWrites.length
          await providerForm(A).locator("button[type=submit]").click()
          if (mode === "none") {
            await compare(A).waitFor()
          } else {
            await A.locator("#rtProviderForm .rt-unknown").waitFor()
            if (mode === "before") assert.equal(sent(mine), 0, "lost before the coordinator: nothing was written")
            else assert.equal((await providerNow(A)).default_model, "newtyped", "lost after the write: it had landed")
            const before = settingsWrites.length
            await A.locator("#rtProviderForm .rt-unknown button").click()
            if (mode === "after") {
              await A.locator("#toastRoot .toast")
                .filter({ hasText: /already in the stored settings/ })
                .waitFor()
              await tick(A)
              assert.equal(settingsWrites.length, before, "nothing was sent for an entry that is already stored")
              assert.equal((await providerNow(A)).default_model, "newtyped")
              continue
            }
            // Not applied, and the stored record changed since: both entries are shown, with their values.
            if (mode === "before") await compare(A).waitFor()
          }
          const texts = await A.locator("#modalForm textarea").evaluateAll((els) => els.map((el) => el.value))
          assert.equal(texts.length, 2, "the stored record and my entry are both shown")
          assert.match(texts[0], /"id": "editme"/)
          assert.match(texts[0], /newpeer/, "the stored record is shown with its values")
          assert.match(texts[1], /newtyped/, "and so is my entry")
          assert.equal((await providerNow(A)).default_model, "newpeer", "nothing replaced the peer yet")
          const beforeApply = settingsWrites.length
          await A.locator("#modalForm [type=submit]").click()
          await saved(A)
          assert.equal(settingsWrites.length - beforeApply, 1, "one reviewed write")
          assert.equal((await providerNow(A)).default_model, "newtyped", "my entry replaced it only after the review")
        }
        await dropProvider()
        // The same for an import.
        const importOf = (name) =>
          JSON.stringify([{ id: "tpl-imp", name, role: "tester", instructions: "x", tools: [] }])
        const imported = async (w) => (await stored(w)).templates.find((t) => t.id === "tpl-imp")
        for (const mode of ["before", "after"]) {
          if (await imported(A)) assert.equal((await put(A, { remove_template: "tpl-imp" })).ok, true)
          await showSettings(A)
          await showSettings(B)
          await A.locator("#rtTemplateImportForm summary, details summary")
            .first()
            .click()
            .catch(() => undefined)
          await A.locator('#rtTemplateImportForm textarea[name="templates"]').fill(importOf("newtyped"))
          if (mode === "before") {
            hooksFor.get(A).dropBefore = true
            assert.equal((await put(B, { import_templates: JSON.parse(importOf("newpeer")) })).ok, true)
          } else hooksFor.get(A).dropAfter = true
          await A.locator("#rtTemplateImportForm button[type=submit]").click()
          await A.locator("#rtTemplateImportForm .rt-unknown").waitFor()
          const before = settingsWrites.length
          await A.locator("#rtTemplateImportForm .rt-unknown button").click()
          if (mode === "after") {
            await A.locator("#toastRoot .toast")
              .filter({ hasText: /already in the stored settings/ })
              .waitFor()
            await tick(A)
            assert.equal(settingsWrites.length, before)
            assert.equal((await imported(A)).name, "newtyped")
          } else {
            await compare(A).waitFor()
            const texts = await A.locator("#modalForm textarea").evaluateAll((els) => els.map((el) => el.value))
            assert.match(texts[0], /newpeer/)
            assert.match(texts[1], /newtyped/)
            await A.locator("#modalForm [type=submit]").click()
            await saved(A)
            assert.equal((await imported(A)).name, "newtyped")
          }
        }
        if (await imported(A)) assert.equal((await put(A, { remove_template: "tpl-imp" })).ok, true)

        // 4. Removing a record that has changed since it was shown refuses and removes nothing.
        for (const kind of ["provider", "template"]) {
          const isProvider = kind === "provider"
          await put(
            A,
            isProvider
              ? {
                  provider: {
                    id: "spare",
                    kind: "openai-compatible",
                    base_url: fake.base,
                    credential: { source: "none" },
                    default_model: "m1",
                  },
                }
              : { template: { id: "tpl-x", name: "Old name", role: "tester", instructions: "x", tools: [] } },
          )
          await showSettings(A)
          await showSettings(B)
          from = settingsWrites.length
          await put(
            B,
            isProvider
              ? {
                  provider: {
                    id: "spare",
                    kind: "openai-compatible",
                    base_url: fake.base,
                    credential: { source: "none" },
                    default_model: "m2",
                  },
                }
              : { template: { id: "tpl-x", name: "New name", role: "tester", instructions: "x", tools: [] } },
          )
          const target = isProvider ? '[data-rt-pdel="spare"]' : '[data-rt-tdel="tpl-x"]'
          await A.locator(target).click()
          await A.locator("#toastRoot .toast")
            .filter({ hasText: /Nothing was removed/ })
            .waitFor()
          const kept = await stored(A)
          assert.ok(
            isProvider
              ? kept.providers.some((p) => p.id === "spare" && p.default_model === "m2")
              : kept.templates.some((t) => t.id === "tpl-x" && t.name === "New name"),
            kind + " kept, with its newer value",
          )
          // The view now shows what is stored; a deliberate second removal works.
          await A.locator(target).waitFor()
          await A.locator(target).click()
          await saved(A)
          const gone = await stored(A)
          assert.ok(
            !(isProvider ? gone.providers : gone.templates).some((r) => r.id === (isProvider ? "spare" : "tpl-x")),
          )
          assert.equal(
            settingsWrites.slice(from).filter((w) => w.label === "A").length,
            2,
            "one refused removal and one deliberate one",
          )
        }

        // 5. A delayed receipt does not consume what was typed since: 11 stays a draft while 10 is stored.
        await baseline()
        from = settingsWrites.length
        hooksFor.get(A).delayMs = 1500
        await field(A, "max_agents").fill("10")
        await A.locator("#rtLimitsForm button[type=submit]").click()
        await field(A, "max_agents").fill("11")
        await saved(A)
        hooksFor.get(A).delayMs = 0
        assert.equal(await field(A, "max_agents").inputValue(), "11", "the newer typing is still there")
        assert.equal((await stored(A)).agents, 10)
        assert.equal(sent(from), 1)
        await A.locator("#rtLimitsForm button[type=submit]").click()
        await saved(A)
        assert.equal((await stored(A)).agents, 11)
        assert.equal(sent(from), 2)

        // 5b. A reply that arrives late, while another client saves and while this window keeps typing: what was just saved
        //     is not an edit any more, new typing stays an intent that is compared with whatever is stored by then.
        const until = async (check) => {
          for (let i = 0; i < 100; i++) {
            if (await check()) return
            await delay(100)
          }
          throw new Error("the condition never became true")
        }
        const slowSave = async (during) => {
          await baseline()
          hooksFor.get(A).replyDelayMs = 2000
          await field(A, "max_agents").fill("10")
          await A.locator("#rtLimitsForm button[type=submit]").click()
          await until(async () => (await stored(B)).agents === 10)
          assert.equal((await put(B, { runtime: { max_agents: 13 } })).ok, true)
          if (during) await during()
          await saved(A)
          hooksFor.get(A).replyDelayMs = 0
        }
        const lastRuntimeKeys = () => Object.keys(settingsWrites.at(-1).body.runtime || {}).join(",")
        const rowText = async (w) => (await w.locator("#modalForm tbody").innerText()).replace(/\s+/g, " ")
        // (a) nothing typed since: the form shows what is stored now (13), and a hops-only edit sends only hops.
        await slowSave()
        assert.equal(
          await field(A, "max_agents").inputValue(),
          "13",
          "the form shows what is stored, not the value just saved",
        )
        await field(A, "max_message_hops").fill("7")
        await A.locator("#rtLimitsForm button[type=submit]").click()
        await saved(A)
        assert.deepEqual([(await stored(A)).agents, (await stored(A)).hops], [13, 7])
        assert.equal(lastRuntimeKeys(), "max_message_hops", "the earlier agents value was never sent again")
        // (b) hops typed during the delay: kept, compared (the stored revision moved), and 13 and 7 are both preserved.
        await slowSave(() => field(A, "max_message_hops").fill("7"))
        assert.equal(await field(A, "max_agents").inputValue(), "13")
        assert.equal(await field(A, "max_message_hops").inputValue(), "7", "the new typing survived the receipt")
        await A.locator("#rtLimitsForm button[type=submit]").click()
        await compare(A).waitFor()
        await A.locator("#modalForm [type=submit]").click()
        await saved(A)
        assert.deepEqual([(await stored(A)).agents, (await stored(A)).hops], [13, 7])
        assert.equal(lastRuntimeKeys(), "max_message_hops")
        // (c) agents typed again during the delay: held as an intent, compared with 13, and only then written.
        for (const pick of ["mine", "stored"]) {
          await slowSave(() => field(A, "max_agents").fill("11"))
          assert.equal(await field(A, "max_agents").inputValue(), "11", "the new typing survived the receipt")
          assert.equal((await stored(A)).agents, 13, "nothing wrote it over the other client's value")
          await A.locator("#rtLimitsForm button[type=submit]").click()
          await compare(A).waitFor()
          assert.match(await rowText(A), /max agents 10 11 13/)
          const before = settingsWrites.length
          await A.locator('#modalForm select[name="pick_max_agents"]').selectOption(pick)
          await A.locator("#modalForm [type=submit]").click()
          if (pick === "mine") await saved(A)
          else await compare(A).waitFor({ state: "detached" })
          assert.equal((await stored(A)).agents, pick === "mine" ? 11 : 13)
          assert.equal(settingsWrites.length - before, pick === "mine" ? 1 : 0)
        }
        // (d) typing back to the original value is also an intent, not something that disappears.
        await slowSave(() => field(A, "max_agents").fill("8"))
        assert.equal(await field(A, "max_agents").inputValue(), "8")
        await A.locator("#rtLimitsForm button[type=submit]").click()
        await compare(A).waitFor()
        assert.match(await rowText(A), /max agents 10 8 13/)
        await A.locator('#modalForm select[name="pick_max_agents"]').selectOption("mine")
        await A.locator("#modalForm [type=submit]").click()
        await saved(A)
        assert.equal((await stored(A)).agents, 8)
        // (e) the other order: another client already saved 13, and the refusal reply is late while this window keeps typing.
        await baseline()
        await field(A, "max_agents").fill("10")
        assert.equal((await put(B, { runtime: { max_agents: 13 } })).ok, true)
        hooksFor.get(A).replyDelayMs = 2000
        await A.locator("#rtLimitsForm button[type=submit]").click()
        await field(A, "max_agents").fill("11")
        await compare(A).waitFor()
        hooksFor.get(A).replyDelayMs = 0
        assert.match(
          await rowText(A),
          /max agents 8 11 13/,
          "the comparison shows the latest intent, not the copy that was sent",
        )
        await A.locator('#modalForm select[name="pick_max_agents"]').selectOption("mine")
        await A.locator("#modalForm [type=submit]").click()
        await saved(A)
        assert.equal((await stored(A)).agents, 11, "the latest intent was written, not the earlier copy")

        // 5c. The read and the redraw that follow a save are part of it: typing during a slow read is kept, in this form and
        //     in the others, and the comparison that follows a refusal shows the latest intent.
        const slowRead = (ms, nth) => {
          hooksFor.get(A).getHold = { ms: ms, left: nth }
        }
        for (const [name, value] of [
          ["max_agents", "11"],
          ["max_message_hops", "7"],
        ]) {
          await baseline()
          const initialNote = (await stored(B)).instructions
          from = settingsWrites.length
          await A.locator("#rtMasterInstructions").fill("note typed before")
          slowRead(1950, 1)
          await field(A, "max_agents").fill("10")
          await A.locator("#rtLimitsForm button[type=submit]").click()
          await until(async () => (await stored(B)).agents === 10)
          // The save has landed and the redraw's read is slow: every control is still editable, and what is typed now stays.
          assert.equal(await field(A, name).isEditable(), true, "the controls stay editable during the read")
          await field(A, name).fill(value)
          await A.locator("#rtMasterInstructions").fill("note typed during")
          await saved(A)
          await delay(2200)
          assert.equal(await field(A, name).inputValue(), value, "what was typed during the read is still there")
          assert.equal(
            await A.locator("#rtMasterInstructions").inputValue(),
            "note typed during",
            "and so is the adjacent form",
          )
          assert.equal((await stored(A)).instructions, initialNote, "none of it was saved")
          assert.equal(sent(from), 1, "one write")
          if (name === "max_agents") assert.equal((await stored(A)).agents, 10)
        }
        await A.locator("#rtMasterInstructions").fill((await stored(A)).instructions)
        // The refusal's comparison reads the form at the moment it is built, after its own slow read.
        await baseline()
        await field(A, "max_agents").fill("10")
        assert.equal((await put(B, { runtime: { max_agents: 13 } })).ok, true)
        slowRead(1950, 1)
        await A.locator("#rtLimitsForm button[type=submit]").click()
        await field(A, "max_agents").fill("11")
        await compare(A).waitFor()
        assert.match(await rowText(A), /max agents 8 11 13/, "the comparison shows what is in the form after the read")
        await A.locator('#modalForm select[name="pick_max_agents"]').selectOption("mine")
        await A.locator("#modalForm [type=submit]").click()
        await saved(A)
        assert.equal((await stored(A)).agents, 11)

        // 5d. After a comparison is resolved, the redraw's read is also part of the resolution: typing while it is pending stays,
        //     based on the revision that was reviewed or written, and the other forms' drafts survive.
        for (const pick of ["mine", "stored"]) {
          await baseline()
          const initialNote = (await stored(B)).instructions
          await A.locator("#rtMasterInstructions").fill("adjacent draft")
          await field(A, "max_agents").fill("10")
          await field(B, "max_agents").fill("11")
          await A.locator("#rtLimitsForm button[type=submit]").click()
          await saved(A)
          await B.locator("#rtLimitsForm button[type=submit]").click()
          await compare(B).waitFor()
          await B.locator('#modalForm select[name="pick_max_agents"]').selectOption(pick)
          from = settingsWrites.length
          hooksFor.get(B).getHold = { ms: 1790, left: 1 }
          await B.locator("#modalForm [type=submit]").click()
          await compare(B).waitFor({ state: "detached" })
          assert.equal(
            await field(B, "max_agents").isEditable(),
            true,
            "the form is editable while the read is pending",
          )
          await field(B, "max_agents").fill("14")
          await delay(2200)
          assert.equal(await field(B, "max_agents").inputValue(), "14", "the newer typing survived the redraw")
          assert.equal((await stored(B)).agents, pick === "mine" ? 11 : 10)
          assert.equal(sent(from), pick === "mine" ? 1 : 0)
          // It is a new intent based on the reviewed revision: a save of it is a plain, uncontested save.
          from = settingsWrites.length
          await B.locator("#rtLimitsForm button[type=submit]").click()
          await saved(B)
          assert.equal((await stored(B)).agents, 14)
          assert.equal(sent(from), 1)
          assert.equal(
            await A.locator("#rtMasterInstructions").inputValue(),
            "adjacent draft",
            "another window's draft is its own",
          )
          assert.equal((await stored(A)).instructions, initialNote)
          await A.locator("#rtMasterInstructions").fill(initialNote)
        }
        // The same for a record that is already stored: the comparison closes without a write, and later typing stays.
        {
          await showSettings(A)
          await showSettings(B)
          if (await providerNow(A)) assert.equal((await put(A, { remove_provider: "editme" })).ok, true)
          await typeProvider(A, "newtyped")
          hooksFor.get(A).dropAfter = true
          await providerForm(A).locator("button[type=submit]").click()
          await A.locator("#rtProviderForm .rt-unknown").waitFor()
          from = settingsWrites.length
          hooksFor.get(A).getHold = { ms: 1790, left: 3 }
          await A.locator("#rtProviderForm .rt-unknown button").click()
          // The comparison is done once the entry is known to be stored; the redraw's read is what is still pending.
          await A.locator("#toastRoot .toast")
            .filter({ hasText: /already in the stored settings/ })
            .waitFor()
          await tick(A)
          await providerForm(A).locator('input[name="default_model"]').fill("typed later")
          await delay(2400)
          assert.equal(sent(from), 0, "nothing was sent for an entry that is already stored")
          assert.equal(await providerForm(A).locator('input[name="default_model"]').inputValue(), "typed later")
          assert.equal((await providerNow(A)).default_model, "newtyped")
          assert.equal((await put(A, { remove_provider: "editme" })).ok, true)
        }

        // 6. A lost reply: the outcome is unknown, nothing is repeated, and the draft stays until it is compared.
        await baseline()
        from = settingsWrites.length
        hooksFor.get(A).dropAfter = true
        await field(A, "max_agents").fill("12")
        await A.locator("#rtLimitsForm button[type=submit]").click()
        await A.locator("#rtLimitsForm .rt-unknown").waitFor()
        assert.equal(await field(A, "max_agents").inputValue(), "12", "the draft is kept")
        assert.equal((await stored(A)).agents, 12, "the write had landed")
        await A.locator("#rtLimitsForm button[type=submit]").click() // blocked: it reloads and compares, it does not send
        await A.locator("#toastRoot .toast")
          .filter({ hasText: /already in the stored settings/ })
          .waitFor()
        assert.equal(sent(from), 1, "nothing was sent again")
        // Lost before it reached the coordinator: nothing changed, and one deliberate save then lands once.
        await showSettings(A)
        from = settingsWrites.length
        hooksFor.get(A).dropBefore = true
        await field(A, "max_agents").fill("13")
        await A.locator("#rtLimitsForm button[type=submit]").click()
        await A.locator("#rtLimitsForm .rt-unknown").waitFor()
        assert.equal(sent(from), 0)
        await A.locator("#rtLimitsForm .rt-unknown button").click()
        await A.locator("#toastRoot .toast")
          .filter({ hasText: /unchanged since you opened/ })
          .waitFor()
        assert.equal(await field(A, "max_agents").inputValue(), "13")
        await A.locator("#rtLimitsForm button[type=submit]").click()
        await saved(A)
        assert.equal(sent(from), 1)
        assert.equal((await stored(A)).agents, 13)

        // 7. A double click is one write.
        await showSettings(A)
        from = settingsWrites.length
        await field(A, "max_agents").fill("14")
        await A.locator("#rtLimitsForm button[type=submit]").dblclick()
        await saved(A)
        assert.equal(sent(from), 1, "one write for a double click")

        // 8. Reloading the page drops a draft; nothing is replayed or sent, and the stored values are shown.
        await field(B, "max_message_hops").fill("5")
        from = settingsWrites.length
        await B.reload()
        await B.waitForFunction(() => document.body.dataset.viewReady !== undefined)
        await showSettings(B)
        assert.equal(sent(from), 0)
        assert.equal(await field(B, "max_message_hops").inputValue(), String((await stored(B)).hops))
      } finally {
        await A.close()
        await B.close()
      }
    }
    const ready = (route) => page.waitForFunction((r) => document.body.dataset.viewReady === r, route)
    const nav = async (route) => {
      await page.locator('[data-nav="' + route + '"]').click()
      await ready(route)
    }
    await page.goto(native ? origin : origin + "/#ticket=" + server.issueTicket())
    // 1. The default route is the runtime chat, unconfigured shows the setup card.
    await ready("chat")
    assert.equal(await page.locator("#pageTitle").innerText(), "Chat")
    await page.locator("#rtSetup").waitFor()
    assert.match(await page.locator("#view").innerText(), /Start a conversation/)

    // 2. Runtime settings: credential, provider (with Test), master.
    await nav("runtime-settings")
    await page.locator('#rtCredForm input[name="name"]').fill("FAKE_KEY")
    await page.locator('#rtCredForm input[name="secret"]').fill("test-secret-value")
    await page.locator("#rtCredForm button[type=submit]").click()
    await page.locator("#toastRoot .toast").filter({ hasText: /saved/i }).waitFor()
    assert.equal(await backend.get("FAKE_KEY"), "test-secret-value")
    await page.locator('#rtProviderForm input[name="id"]').fill("fake")
    await page.locator('#rtProviderForm input[name="base_url"]').fill(fake.base)
    await page.locator('#rtProviderForm input[name="default_model"]').fill("fake-model")
    await page.locator('#rtProviderForm select[name="credential_source"]').selectOption("store")
    await page.locator('#rtProviderForm input[name="credential"]').fill("FAKE_KEY")
    await page.locator("#rtProviderForm button[type=submit]").click()
    await page.locator("#toastRoot .toast").filter({ hasText: /saved/i }).waitFor()
    assert.match(await page.locator("#view").innerText(), /Saved credential · FAKE_KEY/)
    await page.locator('[data-rt-ptest="fake"]').click()
    await page
      .locator("#rt-ptest-result-fake")
      .filter({ hasText: /Answered in/ })
      .waitFor()
    await page
      .locator("#rt-ptest-result-fake")
      .filter({ hasText: /fake-model/ })
      .waitFor()
    // The view's own background redraws (passive reads) must not wipe a finished check on an unchanged target.
    await page.evaluate(() => display("runtime-settings"))
    await page.evaluate(() => display("runtime-settings"))
    await page
      .locator("#rt-ptest-result-fake")
      .filter({ hasText: /Answered in/ })
      .waitFor()
    await page.locator('#rtMasterForm select[name="provider"]').selectOption("fake")
    await page.locator('#rtMasterForm input[name="model"]').fill("fake-model")
    await page.locator("#rtMasterForm button[type=submit]").click()
    await page.locator("#toastRoot .toast").filter({ hasText: /saved/i }).waitFor()
    await revisionWorkflow()
    await nav("runtime-settings")

    // 2b. Configured but not running: the chat says so, shows the project, offers an operator-only Start, and nothing
    //     looked at, polled or configured so far has started it or created its runtime folder.
    await nav("chat")
    await page.locator("#rtIdle").waitFor()
    assert.match(await page.locator("#rtIdle").innerText(), /Not running/)
    assert.match(await page.locator("#rtIdle").innerText(), /Nothing is waiting|Sending a message starts it/)
    assert.ok((await page.locator("#rtIdle").innerText()).includes("project"), "the target project is named")
    for (const route of ["runtime-agents", "runtime-usage", "runtime-settings", "chat"]) await nav(route)
    assert.equal(
      writes.filter((w) => RUNTIME_WRITES.test(w.split(":")[0])).length,
      0,
      "reading started nothing: " + writes,
    )
    assert.equal(existsSync(join(project, ".opencomms", "runtime")), false, "looking created no runtime folder")
    // The Start prompt names the target and what it will do; closing it sends nothing.
    await page.locator("#rtStart").click()
    await page.locator("#modalTitle").filter({ hasText: "Start the native runtime?" }).waitFor()
    assert.match(await page.locator("#rtStartPrompt").innerText(), /Nothing is waiting to be delivered/)
    assert.match(await page.locator("#rtStartPrompt").innerText(), /not running/)
    await page.locator("#modalCancel").click()
    assert.equal(writeCount("runtime_control"), 0, "a cancelled Start sent nothing")
    if (native) {
      // Deliberate Start: exactly one request, and the chat becomes the running one.
      await page.locator("#rtStart").click()
      await page.locator("#modalForm [type=submit]").click()
      await page
        .locator("#toastRoot .toast")
        .filter({ hasText: /active|started/i })
        .waitFor()
      await page.locator("#rtIdle").waitFor({ state: "detached" })
      assert.equal(writeCount("runtime_control:activate"), 1, "one activation on intent: " + writes)
      assert.equal(writeCount("runtime_chat"), 0)
    }

    // 3. Chat: send a message and watch the streamed reply (on the browser branch the first message starts the idle
    //    project; on the native branch the runtime was already started deliberately above).
    await nav("chat")
    await page.locator("#rtInput").waitFor()
    await page.locator("#rtInput").fill("Hello runtime console")
    await page.locator("#rtInput").press("Enter")
    await page.locator(".bubble.user").filter({ hasText: "Hello runtime console" }).waitFor()
    if (!native) {
      assert.equal(writeCount("runtime_chat"), 1, "one chat request: " + writes)
      assert.equal(writeCount("runtime_control"), 0, "the first chat needed no separate activation")
    }
    await page.locator(".bubble.streamed").first().waitFor()
    await page.locator(".chat-stream").filter({ hasText: "Streaming works." }).first().waitFor()

    // 4. A tool call raises a permission request in the side panel; deny it.
    await page.locator("#rtInput").fill("Please run a command for the permission test")
    await page.locator("#rtInput").press("Enter")
    await page.locator(".chat-stream .tool-row").filter({ hasText: "run_command" }).first().waitFor()
    await page.locator("#rtSide [data-rt-perm]").first().waitFor()
    const card = page.locator("#rtSide .perm-card").first()
    assert.match(await card.innerText(), /run_command|Run:/)
    await card.locator('[data-rt-decide="deny"]').click()
    await page
      .locator("#toastRoot .toast")
      .filter({ hasText: /Denied/i })
      .waitFor()
    await page.locator(".chat-stream").filter({ hasText: "Denied as requested" }).first().waitFor()
    await page.locator("#rtSide [data-rt-perm]").first().waitFor({ state: "detached" })

    // 5. Deploy wizard from the palette: fields, review step, deploy.
    await page.keyboard.press("Control+k")
    await page.locator("#commandSearch").waitFor()
    await page.locator("#commandSearch").fill("deploy")
    await page.keyboard.press("Enter")
    await page.locator("#modalTitle").filter({ hasText: "Deploy a runtime agent" }).waitFor()
    await page.locator('#modalForm input[name="name"]').fill("helper")
    assert.equal(await page.locator('#modalForm select[name="template"]').inputValue(), "developer")
    await page.locator("#modalForm [type=submit]").click()
    await page.locator("#modalTitle").filter({ hasText: "Review deployment" }).waitFor()
    const review = await page.locator(".review-box").innerText()
    assert.match(review, /"name": "helper"/)
    assert.match(review, /"template": "developer"/)
    await page.screenshot({ path: ".verification/" + mode + "-runtime-deploy-review.png" })
    await page.locator("#modalForm [type=submit]").click()
    await page
      .locator("#toastRoot .toast")
      .filter({ hasText: /Deployed helper/i })
      .waitFor()

    // 6. Agents view: the deployed worker appears, answers its first turn and
    //    is selectable in the read-only inspector.
    await nav("runtime-agents")
    await page.locator('.rt-agent-card[data-agent-ref]:has-text("helper")').waitFor()
    assert.equal((await page.locator(".rt-net .net-node").count()) >= 2, true)
    // A deployed worker stays idle until it is tasked; assign one through the
    // real task operation so its first turn runs against the fake model.
    const tasked = await page.evaluate(async () => {
      const s = await api("/api/runtime")
      const helper = (s.data.agents || []).find((a) => a.name === "helper")
      if (!helper) return "helper missing from the snapshot"
      const r = await api("/api/runtime/tasks", {
        method: "POST",
        body: JSON.stringify({ action: "create", title: "Say ready", assign_to: helper.id }),
      })
      return r.ok ? "" : r.message
    })
    assert.equal(tasked, "")
    const workerCalled = async () => {
      for (let i = 0; i < 80; i++) {
        if (
          fake.state.calls.some(
            (c) =>
              !(c.messages || []).some((m) => m.role === "system" && String(m.content || "").includes(MASTER_MARKER)),
          )
        )
          return true
        await sleep(250)
      }
      return false
    }
    assert.ok(await workerCalled(), "the deployed worker never called the model")
    await nav("runtime-agents")
    await page.locator('.rt-agent-card[data-agent-ref]:has-text("helper")').click()
    // The stop button exists only in a worker's inspector; waiting on it proves
    // the helper's render completed instead of matching stale master content.
    await page.locator('#rtInspector [data-agent-action="stop"]').waitFor()
    await page.locator("#rtInspector").filter({ hasText: "Worker ready." }).waitFor()
    assert.equal(await page.locator('#rtInspector [data-agent-action="stop"]').count(), 1)

    if (native) {
      const id = await page.locator(".rt-agent-card.selected").getAttribute("data-agent-ref")
      const runner = host.open.runner(id)
      const stop = runner.stop.bind(runner)
      let release
      const gate = new Promise((resolve) => {
        release = resolve
      })
      runner.stop = async () => {
        await stop()
        await gate
      }
      const action = (key) => page.locator('#rtInspector [data-agent-action="' + key + '"]')
      try {
        await action("restart").click()
        await page.locator("#rtInspector h2").filter({ hasText: "Restart pending" }).waitFor()
        assert.ok(await action("restart").isDisabled())
        assert.ok(await action("resume").isDisabled())
        assert.ok(await action("pause").isEnabled())
        assert.ok(await action("stop").isEnabled())
        assert.ok(await page.locator("#rtStopAll").isEnabled())
        assert.equal(writeCount("runtime_agent:restart"), 1)
      } finally {
        runner.stop = stop
        release()
      }
      await nav("runtime-agents")
      await page.locator('#rtInspector [data-agent-action="restart"]:enabled').waitFor()
      assert.equal(writeCount("runtime_agent:restart"), 1)

      // A simulated lost exit receipt needs an explicit workspace check.
      runner.agent.command_exit_unconfirmed = true
      runner.setStatus("paused", "Command exit unconfirmed. Check the workspace before resuming.")
      await nav("runtime-agents")
      await page.locator("#rtInspector h2").filter({ hasText: "Command exit unconfirmed" }).waitFor()
      assert.ok(await action("restart").isDisabled())
      const before = writeCount("runtime_agent:resume")
      await action("resume").click()
      await page.locator("#modalTitle").filter({ hasText: "checking the workspace" }).waitFor()
      await page.locator("#modalCancel").click()
      assert.equal(writeCount("runtime_agent:resume"), before)
      await action("resume").click()
      await page.locator("#modalForm [type=submit]").click()
      await page.locator('#rtInspector [data-agent-action="restart"]:enabled').waitFor()
      assert.equal(writeCount("runtime_agent:resume"), before + 1)
      assert.equal(runner.agent.command_exit_unconfirmed, undefined)
    }

    // 7. Usage: estimated tokens are marked and a missing price stays unavailable.
    await nav("runtime-usage")
    await page.locator(".est-badge").first().waitFor()
    assert.match(await page.locator("#view").innerText(), /unavailable/)
    assert.match(await page.locator("#view").innerText(), /input tokens/i)

    // 8. Emergency stop from the palette pauses every agent.
    await page.keyboard.press("Control+k")
    await page.locator("#commandSearch").waitFor()
    await page.locator("#commandSearch").fill("emergency")
    await page.keyboard.press("Enter")
    await page.locator("#modalTitle").filter({ hasText: "Stop the whole runtime" }).waitFor()
    await page.locator("#modalForm [type=submit]").click()
    await page
      .locator("#toastRoot .toast")
      .filter({ hasText: /paused/i })
      .waitFor()

    await projectChangeWorkflow()
    assert.deepEqual(errors, [])
    console.log(
      mode,
      "drove the runtime console: setup, settings, streamed chat, denied permission, deploy, agents, usage, stop",
    )
  } finally {
    await page?.close()
    await server.close()
    await new Promise((r) => fake.close(r))
  }
}

try {
  browser = await chromium.launch({ channel: process.env.OPENCOMMS_BROWSER_CHANNEL || "chrome", headless: true })
  for (const native of [false, true]) await exercise(native)
} finally {
  await browser?.close()
  rmSync(root, { recursive: true, force: true })
}
