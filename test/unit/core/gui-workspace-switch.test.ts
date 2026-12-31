/**
 * A window's own project selection is not a lock, and a real mismatch still is (OC21-A22-W: R08, R14, G09, G10).
 *
 * The real embedded transport (ACCESS_SCRIPT) and request layer (REQUESTS) run together in a vm against a scripted server
 * that models what the console server does: a fresh random project epoch at every selection, a 409 for a request that
 * carries an old one, and long polls it holds until the test releases them. Timers are deterministic (a manual clock), the
 * keys are fixed strings and nothing here is a real key, project, window or network.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { runInNewContext } from "node:vm"
import { ACCESS_SCRIPT } from "../../../src/gui/transport.js"
import { REQUESTS } from "../../../src/gui/client/requests.js"

const KEY = "k".repeat(43)
const flush = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve()
}

interface Reply {
  status: number
  ok: boolean
  headers: { get(name: string): string | null }
  json(): Promise<unknown>
  text(): Promise<string>
  body?: { getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }> } }
}

/** What the console server does, as far as the client can tell. */
class Server {
  epoch = "epoch-0"
  count = 0
  posts: string[] = []
  fetches: Array<{ method: string; path: string; epoch: string | null }> = []
  held: Array<{ path: string; epoch: string | null; release: (status?: number) => void }> = []
  /** What the next selection POST does after the server accepted it. */
  replyGate: Promise<void> | null = null
  accept = true
  /** A selection POST whose reply never comes (the connection is lost after acceptance). */
  neverReply = false
  /** Keep answering a read even after the client cancelled it, as a stale late reply would. */
  ignoreAbort = false
  /** An answer for the next selection that is not the server's own (a different request id). */
  malformed = false
  capabilityStatus: number | null = null
  /** The body of the next ordinary read is held until this settles (its headers have already been delivered). */
  bodyGate: { wait: Promise<void>; fail: boolean } | null = null
  next() {
    this.epoch = `epoch-${++this.count}`
    return this.epoch
  }
  reply(status: number, json: unknown, extra: Record<string, string> = {}, epoch = this.epoch): Reply {
    const text = JSON.stringify(json)
    const gate = status !== 401 && !extra["post"] ? this.bodyGate : null
    if (gate) this.bodyGate = null
    const held = async () => {
      if (gate) {
        await gate.wait
        if (gate.fail) throw new Error("the body failed")
      }
      return text
    }
    return {
      status,
      ok: status >= 200 && status < 300,
      headers: {
        get: (name: string) => {
          const key = name.toLowerCase()
          if (key === "x-opencomms-project") return epoch
          return extra[key] ?? null
        },
      },
      json: async () => JSON.parse(await held()),
      text: held,
    }
  }
  workspace(epoch = this.epoch) {
    return {
      current_project: "/projects/" + epoch,
      recent_projects: [{ path: "/projects/" + epoch, exists: true }],
      project_epoch: epoch,
    }
  }
  capabilities(epoch = this.epoch) {
    const supported = { state: "supported" }
    return {
      contract_version: 1,
      instance_id: "instance-1",
      project_epoch: epoch,
      coordination_stopped: false,
      actions: {
        workspace_state: supported,
        workspace_select: supported,
        capabilities: supported,
        diagnostics: supported,
      },
    }
  }
  fetch = (
    path: string,
    options: { method?: string; headers: Record<string, string>; signal?: AbortSignal; body?: string },
  ) => {
    const method = options.method ?? "GET"
    const sent = options.headers["X-OpenComms-Project"] ?? null
    this.fetches.push({ method, path, epoch: sent })
    if (options.headers.Authorization !== "Bearer " + KEY)
      return Promise.resolve(this.reply(401, { ok: false, message: "no" }))
    const stale = sent !== null && sent !== this.epoch
    if (method === "POST" && path === "/api/workspace") {
      this.posts.push(path)
      const id = options.headers["X-OpenComms-Operation-Id"]!
      return new Promise<Reply>((resolve, reject) => {
        options.signal?.addEventListener(
          "abort",
          () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
          { once: true },
        )
        if (stale)
          return resolve(
            this.reply(
              409,
              { ok: false, request_id: id, data: { reason: "workspace_changed" } },
              { "x-opencomms-request-id": id },
            ),
          )
        if (!this.accept)
          return resolve(
            this.reply(
              400,
              { ok: false, request_id: id, message: "Select an existing project." },
              { "x-opencomms-request-id": id },
            ),
          )
        const accepted = this.next() // the server has accepted and switched
        const body = {
          ok: true,
          request_id: this.malformed ? "someone-else" : id,
          message: "Project selected.",
          data: this.workspace(accepted),
        }
        const send = () => resolve(this.reply(200, body, { "x-opencomms-request-id": id, post: "1" }, accepted))
        if (this.neverReply) return
        if (this.replyGate) void this.replyGate.then(send)
        else send()
      })
    }
    if (method === "POST") {
      const id = options.headers["X-OpenComms-Operation-Id"]!
      if (stale)
        return Promise.resolve(
          this.reply(
            409,
            { ok: false, request_id: id, data: { reason: "workspace_changed" } },
            { "x-opencomms-request-id": id },
          ),
        )
      return Promise.resolve(this.reply(200, { ok: true, request_id: id, data: {} }, { "x-opencomms-request-id": id }))
    }
    if (path === "/api/workspace")
      return Promise.resolve(
        this.reply(
          stale ? 409 : 200,
          stale ? { ok: false, data: { reason: "workspace_changed" } } : { ok: true, data: this.workspace() },
        ),
      )
    if (path === "/api/capabilities") {
      if (this.capabilityStatus) return Promise.resolve(this.reply(this.capabilityStatus, { ok: false }))
      return Promise.resolve(
        this.reply(
          stale ? 409 : 200,
          stale ? { ok: false, data: { reason: "workspace_changed" } } : { ok: true, data: this.capabilities() },
        ),
      )
    }
    if (path === "/api/events") {
      // The event stream is held open until it is cancelled.
      return new Promise<Reply>((resolve, reject) => {
        const finish = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))
        if (options.signal?.aborted) return finish()
        options.signal?.addEventListener("abort", finish, { once: true })
        void resolve
      })
    }
    // Every other read is a long poll the test releases by hand. A stale one is answered with the NEW epoch.
    return new Promise<Reply>((resolve, reject) => {
      const entry = {
        path,
        epoch: sent,
        release: (status?: number) => {
          const code = status ?? (this.epoch !== sent ? 409 : 200)
          resolve(
            this.reply(
              code,
              code === 409
                ? { ok: false, data: { reason: "workspace_changed" } }
                : code === 401
                  ? { ok: false }
                  : { ok: true, data: { seq: 1, events: [] } },
            ),
          )
        },
      }
      this.held.push(entry)
      options.signal?.addEventListener(
        "abort",
        () => {
          if (!this.ignoreAbort) reject(Object.assign(new Error("aborted"), { name: "AbortError" }))
        },
        { once: true },
      )
    })
  }
}

interface Dialog {
  title: string
  text: string
  button: string
}

/** One window: the real request layer and transport, with a manual clock and just enough of a page around them. */
function window_(server: Server, options: { native?: boolean } = {}) {
  const timers: Array<{ at: number; run: () => void; id: number }> = []
  let now = 0
  let ids = 0
  const dialogs: Dialog[] = []
  const toasts: string[] = []
  class FakeElement {
    textContent = ""
    inert = false
    isConnected = true
    dataset: Record<string, string> = {}
    children = new Map<string, FakeElement>()
    querySelector(selector: string) {
      if (!this.children.has(selector)) this.children.set(selector, new FakeElement())
      return this.children.get(selector)!
    }
    setAttribute() {}
    removeAttribute() {}
    addEventListener() {}
    append() {}
    close() {}
    remove() {
      this.isConnected = false
    }
    showModal() {}
    focus() {}
    set innerHTML(_value: string) {}
    set onsubmit(_value: unknown) {}
  }
  let open: FakeElement | null = null
  const shared = new FakeElement()
  const document = {
    body: {
      dataset: {} as Record<string, string>,
      append(el: FakeElement) {
        open = el
      },
    },
    hidden: false,
    querySelector(selector: string) {
      if (selector === "#accessDialog") return open?.isConnected ? open : null
      if (selector === "#modalForm") return null
      return shared.querySelector(selector)
    },
    createElement() {
      const el = new FakeElement()
      const original = el.querySelector.bind(el)
      void original
      const record = () => {
        dialogs.push({
          title: el.querySelector("h2").textContent,
          text: el.querySelector("[role=alert]").textContent,
          button: el.querySelector("button").textContent,
        })
      }
      el.showModal = record
      return el
    },
  }
  const store = new Map<string, string>([["opencomms.console", KEY]])
  const context: Record<string, unknown> = {
    document,
    window: {
      __TAURI__: options.native ? { core: { invoke: async () => ({ ok: true }) } } : undefined,
      addEventListener() {},
    },
    location: { hash: "", pathname: "/", search: "" },
    history: { replaceState() {} },
    sessionStorage: {
      getItem: (name: string) => store.get(name) ?? null,
      setItem: (name: string, value: string) => void store.set(name, value),
      removeItem: (name: string) => void store.delete(name),
    },
    crypto: { randomUUID: () => "op-" + ++ids },
    URLSearchParams,
    AbortController,
    TextDecoder,
    JSON,
    Promise,
    Error,
    Map,
    Set,
    console,
    fetch: server.fetch,
    AbortSignal: {
      timeout(ms: number) {
        const controller = new AbortController()
        context["setTimeout"] = context["setTimeout"]
        timers.push({ at: now + ms, id: ++ids, run: () => controller.abort() })
        return controller.signal
      },
    },
    setTimeout(run: () => void, ms: number) {
      const id = ++ids
      timers.push({ at: now + ms, run, id })
      return id
    },
    clearTimeout(id: number) {
      const at = timers.findIndex((timer) => timer.id === id)
      if (at >= 0) timers.splice(at, 1)
    },
    prefs: { refresh: 0 },
    renderShell() {},
    clearActivity() {},
    cleanDisplayLine: (value: string) => value,
    resolveAction: () => null,
    ACTION_ROUTES: {},
    refreshCurrent() {},
    renderRoute() {},
    closeModal() {},
    toast: (message: string) => void toasts.push(message),
    // The shell's own loader, as it is written there.
    async loadWorkspace(initial?: { ok: boolean; data?: unknown }) {
      const epoch = (context["projectEpoch"] as number) ?? 0
      const r =
        initial ??
        (await (context["api"] as (path: string) => Promise<{ ok: boolean; data?: unknown }>)("/api/workspace"))
      void epoch
      return r
    },
  }
  const api = runInNewContext(
    REQUESTS + ACCESS_SCRIPT + "\n;({ api, consoleLink, app, get projectEpoch() { return projectEpoch } })",
    context,
    {
      timeout: 5000,
    },
  ) as {
    api: (path: string, options?: { method?: string; body?: string }) => Promise<Record<string, any>>
    consoleLink: {
      connect(): Promise<void>
      epoch(): string
      closed: boolean
      selecting(): boolean
      selected(initial: unknown, route: string): Promise<void>
      unconfirmedSelection(): void
    }
    projectEpoch: number
  }
  const advance = async (ms: number) => {
    now += ms
    for (;;) {
      const due = timers.filter((timer) => timer.at <= now).sort((a, b) => a.at - b.at)[0]
      if (!due) break
      timers.splice(timers.indexOf(due), 1)
      due.run()
      await flush()
    }
    await flush()
  }
  /** What the project dialog does with the answer to its selection (dialogs.ts, openProjectModal's `changed`). */
  const choose = async (path: string) => {
    const x = await api.api("/api/workspace", { method: "POST", body: JSON.stringify({ path }) })
    if (x.outcome === "uncertain" || x.outcome === "unknown" || (x.ok && !x.data?.current_project)) {
      api.consoleLink.unconfirmedSelection()
      return x
    }
    if (!x.ok) return x
    await api.consoleLink.selected(x, "chat")
    return x
  }
  return { api: api.api, link: api.consoleLink, dialogs, advance, choose, timers: () => timers.length, toasts, store }
}

async function connected(options: { native?: boolean } = {}) {
  const server = new Server()
  server.epoch = server.next()
  const page = window_(server, options)
  await page.link.connect()
  await flush()
  return { server, page }
}

const noSecrets = (dialogs: Dialog[]) => {
  for (const dialog of dialogs)
    assert.ok(!(dialog.title + dialog.text).includes(KEY) && !/projects\//.test(dialog.text))
}

// ---------------------------------------------------------------------------------------------------------------

test("a selection answered late, with the old long poll's real 409 arriving first, is not a lock", async () => {
  const { server, page } = await connected()
  const eA = server.epoch
  assert.equal(page.link.epoch(), eA)
  // An older long poll is being held when the selection is made.
  const poll = page.api("/api/runtime/events?since=0&wait_ms=20000&limit=800")
  await flush()
  assert.equal(server.held.length, 1)
  let release: () => void = () => undefined
  server.replyGate = new Promise<void>((resolve) => (release = resolve))
  server.ignoreAbort = true // the late 409 is delivered whether or not the client cancelled that read
  const chosen = page.choose("/other")
  await flush()
  assert.equal(page.link.selecting(), true)
  // The server accepted (its epoch moved) and the old poll gets its real 409 with the new epoch FIRST.
  const eB = server.epoch
  assert.notEqual(eB, eA)
  server.held[0]!.release(409)
  const late = await poll
  assert.equal(late.ok, false)
  assert.equal(late.stale, true, "the old read is invalidated, not reported as a failure of the connection")
  assert.equal(page.dialogs.length, 0, "no lock")
  assert.equal(page.link.epoch(), eA, "the epoch is only taken from the acknowledged reply")
  // 1.1 s later the selection's own reply arrives and is acknowledged.
  await page.advance(1100)
  release()
  const result = await chosen
  await flush()
  assert.equal(result.ok, true)
  assert.equal(page.link.epoch(), eB)
  assert.equal(page.dialogs.length, 0)
  assert.equal(page.link.selecting(), false)
  // Reads resumed under the acknowledged epoch, and the first one was a fresh read under it.
  const after = server.fetches.filter((f) => f.path === "/api/capabilities").at(-1)!
  assert.equal(after.epoch, eB)
  noSecrets(page.dialogs)
})

test("A to B to A in one window ends on the newest epoch with no lock, and the old polls never reach the screen", async () => {
  const { server, page } = await connected()
  const eA = server.epoch
  for (const target of ["/b", "/a"]) {
    const poll = page.api("/api/runtime/events?since=0&wait_ms=20000&limit=800")
    await flush()
    server.replyGate = new Promise<void>((resolve) => setTimeout(resolve, 0))
    const chosen = page.choose(target)
    await flush()
    server.held.splice(0).forEach((held) => held.release(409))
    assert.equal((await poll).stale, true)
    assert.equal((await chosen).ok, true)
    await flush()
  }
  assert.equal(page.dialogs.length, 0)
  assert.notEqual(page.link.epoch(), eA, "every selection has its own epoch, even back to the same project")
  assert.equal(page.link.epoch(), server.epoch)
})

test("a second window that did not choose is still denied, even if the first went A to B to A before its stale send", async () => {
  const server = new Server()
  server.epoch = server.next()
  const first = window_(server)
  const second = window_(server)
  await first.link.connect()
  await second.link.connect()
  await flush()
  assert.equal(second.link.epoch(), first.link.epoch())
  await first.choose("/b")
  await first.choose("/a")
  await flush()
  assert.equal(first.dialogs.length, 0)
  // The second window sends from its old epoch: the server refuses it and the window locks. No selection of its own
  // is pending, so nothing excuses the mismatch.
  const sent = await second.api("/api/sessions", { method: "POST", body: JSON.stringify({ name: "x" }) })
  void sent
  await flush()
  assert.equal(second.dialogs.length, 1)
  assert.match(second.dialogs[0]!.text, /Another window/)
  assert.equal(second.link.closed, true)
  noSecrets(second.dialogs)
})

test("a second window selecting C while the first reply is held: the first adopts only what was acknowledged, then its fresh read blocks it", async () => {
  const server = new Server()
  server.epoch = server.next()
  const first = window_(server)
  const second = window_(server)
  await first.link.connect()
  await second.link.connect()
  await flush()
  let release: () => void = () => undefined
  server.replyGate = new Promise<void>((resolve) => (release = resolve))
  const chosen = first.choose("/b")
  await flush()
  const eB = server.epoch
  // A freshly connected window on B selects C while the first window's reply is still held.
  server.replyGate = null
  const fresh = window_(server)
  await fresh.link.connect()
  // (fresh connected under eB) and chooses C
  await fresh.choose("/c")
  const eC = server.epoch
  assert.notEqual(eC, eB)
  release()
  await chosen
  await flush()
  // The first window acknowledged eB, and its first fresh read under eB shows the project has moved on: it must block.
  assert.equal(first.dialogs.length, 1, JSON.stringify(first.dialogs))
  assert.match(first.dialogs[0]!.text, /Another window/)
  assert.equal(first.link.closed, true)
  void second
})

test("a refused selection locks nothing, and reads resume under the unchanged epoch", async () => {
  const { server, page } = await connected()
  const eA = server.epoch
  server.accept = false
  const poll = page.api("/api/runtime/events?since=0&wait_ms=20000&limit=800")
  await flush()
  const refused = await page.choose("/missing")
  assert.equal(refused.ok, false)
  assert.equal(page.dialogs.length, 0)
  assert.equal(page.link.selecting(), false)
  assert.equal(page.link.epoch(), eA)
  // The invalidated poll stays invalidated; a new read goes out under the same epoch, and the event stream was restarted.
  assert.equal((await poll).stale, true)
  const again = page.api("/api/runtime/events?since=0&wait_ms=20000&limit=800")
  await flush()
  assert.equal(server.held.at(-1)!.epoch, eA)
  server.held.at(-1)!.release(200)
  assert.equal((await again).ok, true)
  assert.ok(server.fetches.filter((f) => f.path === "/api/events").length >= 2, "the stream resumed")
})

test("a refusal while another window changed the project is still a real mismatch", async () => {
  const { server, page } = await connected()
  server.accept = false
  const refused = await page.choose("/missing")
  assert.equal(refused.ok, false)
  server.next() // another window switched meanwhile
  const poll = page.api("/api/runtime/events?since=0&wait_ms=20000&limit=800")
  await flush()
  server.held.at(-1)!.release()
  await poll.catch(() => undefined)
  await flush()
  assert.equal(page.dialogs.length, 1)
  assert.match(page.dialogs[0]!.text, /Another window/)
})

test("a lost reply: the selection is bounded at 30 s, is unconfirmed, is never retried, and reads stay paused", async () => {
  const { server, page } = await connected()
  server.neverReply = true
  const chosen = page.choose("/b")
  await flush()
  await page.advance(29_000)
  assert.equal(page.dialogs.length, 0, "still waiting inside the bound")
  await page.advance(1_500)
  const result = await chosen
  assert.equal(result.outcome, "uncertain")
  assert.equal(page.dialogs.length, 1)
  assert.equal(page.dialogs[0]!.title, "Project selection unconfirmed")
  assert.equal(server.posts.length, 1, "the selection was not retried")
  const refusedRead = await page.api("/api/runtime/events?since=0&wait_ms=20000&limit=800")
  assert.equal(refusedRead.ok, false)
  assert.equal(server.held.length, 0, "and nothing was read meanwhile")
})

test("a reply that does not echo this selection is unconfirmed, not a success", async () => {
  const { server, page } = await connected()
  server.malformed = true
  const result = await page.choose("/b")
  assert.equal(result.outcome, "uncertain")
  assert.equal(page.dialogs.at(-1)!.title, "Project selection unconfirmed")
})

test("a second selection while one is pending is refused locally and sends nothing", async () => {
  const { server, page } = await connected()
  server.neverReply = true
  void page.choose("/b")
  await flush()
  const second = await page.api("/api/workspace", { method: "POST", body: JSON.stringify({ path: "/c" }) })
  assert.equal(second.ok, false)
  assert.equal(second.outcome, "not_executed")
  assert.equal(server.posts.length, 1)
})

test("a key that is no longer good still locks, even when the read that found out was already invalidated", async () => {
  const { server, page } = await connected()
  const poll = page.api("/api/runtime/events?since=0&wait_ms=20000&limit=800")
  await flush()
  server.neverReply = true
  server.ignoreAbort = true
  void page.choose("/b")
  await flush()
  server.held[0]!.release(401) // the held read ends in a 401 after the selection began
  await poll.catch(() => undefined)
  await flush()
  assert.equal(page.dialogs.length, 1)
  assert.match(page.dialogs[0]!.text, /key has expired/)
  noSecrets(page.dialogs)
})

test("a mutation that meets the new epoch while a selection is pending is a real mismatch and locks", async () => {
  const { server, page } = await connected()
  server.neverReply = true
  void page.choose("/b")
  await flush()
  server.next() // the server has switched; this mutation still carries the old epoch
  const sent = await page.api("/api/sessions", { method: "POST", body: JSON.stringify({ name: "x" }) })
  await flush()
  assert.equal(sent.ok, false)
  assert.equal(page.dialogs.length, 1)
  assert.match(page.dialogs[0]!.text, /Another window/)
})

// ---- a read whose headers came back before the project changed ----

for (const [name, path] of [
  ["a runtime read", "/api/runtime/events?since=0&wait_ms=20000&limit=800"],
  ["a workspace read", "/api/workspace"],
  ["a capabilities read", "/api/capabilities"],
] as const)
  test(`${name} held at its body while a selection completes is dropped whole, never data and never a lock`, async () => {
    const { server, page } = await connected()
    let releaseBody: () => void = () => undefined
    server.bodyGate = { wait: new Promise<void>((resolve) => (releaseBody = resolve)), fail: false }
    const read = page.api(path)
    await flush()
    if (path.startsWith("/api/runtime")) {
      server.held[0]!.release(200) // headers delivered under the old epoch; its body is still on the way
      await flush()
    }
    const chosen = await page.choose("/b")
    assert.equal(chosen.ok, true)
    await flush()
    assert.equal(page.dialogs.length, 0, "the new project is ready")
    const eB = server.epoch
    assert.equal(page.link.epoch(), eB)
    releaseBody() // the OLD body arrives now
    const late = await read
    await flush()
    assert.equal(late.ok, false)
    assert.equal(late.stale, true, "it never reaches a caller as data")
    assert.equal(page.dialogs.length, 0, "and never locks the new project")
    assert.equal(page.link.epoch(), eB)
    assert.equal(page.link.closed, false)
  })

test("an old body that fails after the project changed is stale, not a lost connection", async () => {
  const { server, page } = await connected()
  let fail: () => void = () => undefined
  server.bodyGate = { wait: new Promise<void>((resolve) => (fail = resolve)), fail: true }
  const read = page.api("/api/workspace")
  await flush()
  await page.choose("/b")
  fail()
  const late = await read
  assert.equal(late.stale, true)
  assert.equal(page.dialogs.length, 0)
})

test("A to B to A with an old body held across both selections is still dropped", async () => {
  const { server, page } = await connected()
  let releaseBody: () => void = () => undefined
  server.bodyGate = { wait: new Promise<void>((resolve) => (releaseBody = resolve)), fail: false }
  const read = page.api("/api/capabilities")
  await flush()
  await page.choose("/b")
  await page.choose("/a")
  releaseBody()
  assert.equal((await read).stale, true)
  assert.equal(page.dialogs.length, 0)
})

test("an old body held across a conclusive refusal stays dropped, and reads that follow are fine", async () => {
  const { server, page } = await connected()
  let releaseBody: () => void = () => undefined
  server.bodyGate = { wait: new Promise<void>((resolve) => (releaseBody = resolve)), fail: false }
  const read = page.api("/api/capabilities")
  await flush()
  server.accept = false
  assert.equal((await page.choose("/missing")).ok, false)
  releaseBody()
  assert.equal((await read).stale, true, "invalidated by the attempt even though nothing changed")
  assert.equal(page.dialogs.length, 0)
  assert.equal((await page.api("/api/capabilities")).ok, true)
})

test("a genuine foreign change is still found by the next read under the acknowledged epoch", async () => {
  const { server, page } = await connected()
  await page.choose("/b")
  server.next() // another window moves the project on
  const read = await page.api("/api/capabilities").catch(() => ({ ok: false }))
  await flush()
  assert.equal(read.ok, false)
  assert.equal(page.dialogs.length, 1)
  assert.match(page.dialogs[0]!.text, /Another window/)
})

test("the native transport has no selection state and never uses fetch", async () => {
  const server = new Server()
  server.epoch = server.next()
  const page = window_(server, { native: true })
  assert.equal(page.link.selecting(), false)
  const result = await page.api("/api/workspace", { method: "POST", body: JSON.stringify({ path: "/b" }) })
  assert.equal(server.fetches.length, 0)
  assert.equal(page.link.selecting(), false)
  void result
})
