/** Embedded with the offline UI. No credentials are embedded in the source or sent to the native bridge. */
export const ACCESS_SCRIPT = String.raw`
var consoleLink = (function () {
  let key = "",
    epoch = "",
    disposed = false,
    retry = 700,
    controller,
    streamTimer,
    refreshTimer,
    nextPoll
  // A project selection that this window made and has not yet been told the result of. While it is pending, every read this
  // window had in flight is invalidated and no new read is made: their answers (a 409 carrying the NEW epoch included) are
  // nothing this window may act on, and an epoch is never taken from a read. Only the acknowledged reply to the selection
  // itself sets it. Reads resume, under whatever epoch is then acknowledged, once the outcome is known.
  let selection = null,
    readGeneration = 0
  const reads = new Set()
  const SELECTION_MS = 30000,
    BROWSE_SELECTION_MS = 150000
  const isSelection = (method, path) =>
    method === "POST" && (path === "/api/workspace" || path === "/api/workspace/browse")
  function obsolete(message) {
    const error = new Error(message || "A project selection is in progress.")
    error.obsolete = true
    return error
  }
  const cacheName = "opencomms.console"
  function save(value) {
    key = value
    try {
      if (value) sessionStorage.setItem(cacheName, value)
      else sessionStorage.removeItem(cacheName)
    } catch {
      /* A private browser may decline persistence. */
    }
  }
  function stopUpdates() {
    if (controller) controller.abort()
    if (streamTimer !== undefined) clearTimeout(streamTimer)
    cancelRefresh()
  }
  function gate(message, stale = false, retryRead = null, title = "Workspace changed") {
    setConnection(false)
    if (stale) disposed = true
    stopUpdates()
    const previous = $("#accessDialog")
    if (previous) {
      if (!stale && !retryRead && previous.querySelector("input")) {
        previous.querySelector("[role=alert]").textContent = message
        return
      }
      previous.close()
      previous.remove()
    }
    const dialog = document.createElement("dialog")
    dialog.id = "accessDialog"
    dialog.setAttribute("aria-labelledby", "accessTitle")
    dialog.setAttribute("aria-describedby", "accessReason")
    dialog.innerHTML =
      '<form class="console-access"><div class="eyebrow">OpenComms · Local console</div><h2 id="accessTitle"></h2><p id="accessReason" role="alert"></p><label>Private access key<input type="password" name="key" maxlength="64" required spellcheck="false" autocomplete="off"></label><button class="primary"></button></form>'
    dialog.querySelector("h2").textContent = stale
      ? title
      : retryRead
        ? "Connection interrupted"
        : "Unlock this console"
    dialog.querySelector("[role=alert]").textContent = message
    const submit = dialog.querySelector("button")
    submit.textContent = stale ? "Reload workspace" : retryRead ? "Retry connection" : "Unlock"
    if (stale || retryRead) dialog.querySelector("label").remove()
    dialog.addEventListener("cancel", function (event) {
      event.preventDefault()
    })
    dialog.querySelector("form").onsubmit = async function (event) {
      event.preventDefault()
      if (stale) {
        location.reload()
        return
      }
      if (submit.disabled || disposed) return
      submit.disabled = true
      dialog.setAttribute("aria-busy", "true")
      try {
        if (retryRead) return await retryRead()
        const field = dialog.querySelector("input")
        const access = field.value.trim()
        field.value = ""
        const workspace = await authorize(access)
        if (workspace) await start(workspace)
      } finally {
        if (dialog.isConnected) {
          submit.disabled = false
          dialog.removeAttribute("aria-busy")
          ;(dialog.querySelector("input") || submit).focus()
        }
      }
    }
    document.body.append(dialog)
    dialog.showModal()
  }
  // Retry only the failed reads. Repeating a ticket exchange, project selection
  // or other operator request could consume a second grant or change state.
  function recovery(step, retryRead, selected = false) {
    const context = selected ? "The project was selected. " : ""
    const hint = invokeNative
      ? "If this continues, restart OpenComms and check the bundled coordinator."
      : "Check that the local OpenComms console is still running."
    gate(
      context + "Could not verify " + step + ". " + hint + " Retrying only reads the current workspace.",
      false,
      retryRead,
    )
  }
  async function authorize(value) {
    try {
      if (/^[A-Za-z0-9_-]{43}$/.test(value)) {
        const reply = await fetch("/api/workspace", {
          headers: { Authorization: "Bearer " + value },
          signal: globalThis.AbortSignal?.timeout?.(15000),
          cache: "no-store",
          redirect: "error",
        })
        if (reply.status !== 401 && reply.status !== 403 && !reply.ok) throw new Error("Workspace unavailable.")
        if (reply.ok && !disposed) {
          const workspace = await reply.json()
          const target = reply.headers.get("X-OpenComms-Project")
          if (disposed) return false
          if (
            !target ||
            workspace?.ok !== true ||
            workspace.data?.project_epoch !== target ||
            !validWorkspace(workspace.data)
          )
            throw new Error("Unverified workspace.")
          checkTarget(workspace, false)
          save(value)
          return workspace
        }
      }
    } catch {
      if (!disposed)
        recovery("the workspace", async () => {
          const initial = await authorize(value)
          if (initial) await start(initial)
        })
      return false
    }
    if (disposed) return false
    save("")
    gate(
      "Use the private key file printed by the running opencomms gui command. The key changes each time the console starts.",
    )
    return false
  }
  function validWorkspace(data) {
    return (
      typeof data?.project_epoch === "string" &&
      !!data.project_epoch &&
      (data.current_project === null || (typeof data.current_project === "string" && !!data.current_project)) &&
      Array.isArray(data.recent_projects) &&
      data.recent_projects.every((item) => typeof item?.path === "string" && typeof item.exists === "boolean")
    )
  }
  function checkTarget(result, selecting) {
    if (disposed) throw new Error("Console closed.")
    if (result?.ok === false && result.data?.reason === "workspace_changed") {
      gate("The coordinator or project changed. Reload and inspect the workspace before making changes.", true)
      throw new Error("Project changed.")
    }
    const target = result && result.data && result.data.project_epoch
    if (typeof target !== "string" || !target) return
    if (!epoch || selecting) epoch = target
    else if (epoch !== target) {
      gate("Another window selected a different project. Review the new workspace before making changes.", true)
      throw new Error("Project changed.")
    }
  }
  async function request(path, options) {
    if (disposed || !key) throw new Error("Console locked.")
    const method = options.method || "GET"
    const selecting = isSelection(method, path)
    const read = method === "GET"
    if (selecting) {
      // One selection at a time: a second one is refused here, before anything is sent.
      if (selection) {
        const competing = new Error("A project change is already in progress.")
        competing.competing = true
        throw competing
      }
      selection = { generation: ++readGeneration }
      stopUpdates()
      for (const active of reads) active.abort()
      reads.clear()
    } else if (read && selection) throw obsolete()
    const generation = readGeneration
    const initialRead = options.method !== "POST" && (path === "/api/workspace" || path === "/api/capabilities")
    // Every read can be cancelled when a selection begins; a selection itself is bounded, response body included.
    const guard = new AbortController()
    let limit
    if (read || selecting) {
      if (read) reads.add(guard)
      if (options.signal) {
        if (options.signal.aborted) guard.abort()
        else options.signal.addEventListener("abort", () => guard.abort(), { once: true })
      } else if (initialRead && globalThis.AbortSignal?.timeout) {
        globalThis.AbortSignal.timeout(15000).addEventListener("abort", () => guard.abort(), { once: true })
      }
      if (selecting)
        limit = setTimeout(() => guard.abort(), path === "/api/workspace" ? SELECTION_MS : BROWSE_SELECTION_MS)
    }
    let reply, body
    try {
      reply = await fetch(
        path,
        Object.assign({}, options, {
          signal: read || selecting ? guard.signal : options.signal,
          headers: Object.assign(
            {},
            options.headers,
            { Authorization: "Bearer " + key },
            epoch ? { "X-OpenComms-Project": epoch } : {},
          ),
          cache: "no-store",
          redirect: "error",
        }),
      )
      // The whole body belongs to the same attempt as its headers. A selection's answer counts against its bound, and an
      // ordinary read is taken to its end here too, so that nothing of it is used after the project changed. (The event
      // stream is the one read that is not buffered: it is consumed as it arrives and cancelled when a selection begins.)
      if (reply.status !== 401 && (selecting || (read && path !== "/api/events"))) body = await reply.text()
    } catch (error) {
      if (read && generation !== readGeneration) throw obsolete()
      throw error
    } finally {
      reads.delete(guard)
      if (limit !== undefined) clearTimeout(limit)
    }
    // A key that is no longer good is a real failure whichever read it answered.
    if (reply.status === 401) {
      save("")
      gate("The key has expired. Enter the current console key.")
      throw new Error("Key expired.")
    }
    // A read that was in flight when a selection began says nothing about the project any more, even a 409 that arrives
    // late: it is dropped whole, and no epoch is taken from it.
    if (read && generation !== readGeneration) throw obsolete()
    if (body !== undefined) {
      const head = reply,
        text = body
      reply = {
        status: head.status,
        ok: head.ok,
        headers: head.headers,
        // Even the step from the buffered text to a caller is checked against the generation it was read in.
        json: async () => {
          if (read && generation !== readGeneration) throw obsolete()
          return JSON.parse(text)
        },
        text: async () => text,
      }
    }
    const target = reply.headers.get("X-OpenComms-Project")
    if (
      target &&
      epoch &&
      target !== epoch &&
      !(options.method === "POST" && path.startsWith("/api/workspace") && reply.ok)
    ) {
      gate("Another window selected a different project. Review the workspace before making changes.", true)
      throw new Error("Project changed.")
    }
    return reply
  }
  async function stream() {
    if (disposed || !key) return
    controller = new AbortController()
    const active = controller
    try {
      const response = await request("/api/events", { signal: active.signal })
      if (!response.ok || !response.body) throw new Error("Event stream unavailable.")
      const reader = response.body.getReader(),
        decoder = new TextDecoder()
      let pending = ""
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done) break
        pending += decoder.decode(chunk.value, { stream: true })
        if (pending.length > 1048576) throw new Error("Event stream interrupted.")
        const frames = pending.split("\n\n")
        pending = frames.pop()
        for (const frame of frames) {
          if (frame.startsWith("event: hello")) {
            setConnection(true)
            if (prefs.refresh && retry > 700) refreshCurrent()
            retry = 700
          } else if (/^event: (refresh|orchestrator|tasks)\b/.test(frame) && prefs.refresh && !refreshTimer) {
            refreshTimer = setTimeout(
              function () {
                refreshTimer = null
                refreshCurrent()
              },
              Math.min(3000, Math.max(180, prefs.refresh / 8)),
            )
          }
        }
      }
    } catch {
      /* A dropped event stream never retries write operations. */
    } finally {
      if (!disposed && key && !active.signal.aborted) {
        active.abort()
        setConnection("reconnecting")
        streamTimer = setTimeout(stream, retry)
        retry = Math.min(15000, retry * 2)
      }
    }
  }
  function cancelRefresh() {
    if (nextPoll !== undefined) clearTimeout(nextPoll)
    if (refreshTimer !== undefined) clearTimeout(refreshTimer)
    nextPoll = refreshTimer = undefined
  }
  // Network belongs to the user profile. Separate processes can change it without
  // generating a project event. Poll only this browser view, using the desktop cadence.
  const wantsPoll = () => invokeNative || (key && typeof app !== "undefined" && app.route === "network")
  function configureRefresh() {
    cancelRefresh()
    if (!wantsPoll() || !prefs.refresh || disposed) return
    nextPoll = setTimeout(async () => {
      if (disposed) return
      nextPoll = undefined
      try {
        if (wantsPoll() && !document.hidden) await refreshCurrent()
      } finally {
        if (!nextPoll) configureRefresh()
      }
    }, prefs.refresh)
  }
  // Only the local launcher selects the setup view. Links and peer text cannot change it.
  function launchView() {
    const view = typeof document !== "undefined" && document.body?.dataset?.initialView
    return view === "network" || view === "runtime-settings" ? view : "chat"
  }
  async function start(initial, route = launchView(), selected = false) {
    if (disposed) return
    // Whatever led here (an unlock, a retry, an acknowledged selection) is a fresh start: no selection is pending any more.
    selection = null
    // A stale readiness marker must never satisfy a wait for the next render.
    if (typeof document !== "undefined" && document.body) delete document.body.dataset.viewReady
    stopUpdates()
    const workspace = await loadWorkspace(initial)
    if (disposed || (!invokeNative && !key)) return
    const retryRead = () => start(undefined, route, selected)
    if (!workspace?.ok) return recovery("the workspace", retryRead, selected)
    const capabilities = await loadCapabilities()
    if (disposed || (!invokeNative && !key)) return
    if (!capabilities?.ok) return recovery("coordinator capabilities", retryRead, selected)
    const dialog = $("#accessDialog")
    if (dialog) {
      dialog.close()
      dialog.remove()
    }
    $(".app-shell").inert = false
    renderRoute(route)
    if (invokeNative) configureRefresh()
    else stream()
  }
  async function connect() {
    setConnection(false)
    if (invokeNative) {
      return start()
    }
    const ticket = new URLSearchParams(location.hash.slice(1)).get("ticket")
    if (location.hash) history.replaceState(null, "", location.pathname)
    try {
      if (ticket && /^[A-Za-z0-9_-]{43}$/.test(ticket)) {
        const res = await fetch("/api/unlock", {
          method: "POST",
          headers: { Authorization: "Bearer " + ticket },
          signal: globalThis.AbortSignal?.timeout?.(15000),
          redirect: "error",
        })
        if (res.ok) key = (await res.json()).key
      } else key = sessionStorage.getItem(cacheName) || ""
    } catch {
      /* Manual entry remains available. */
    }
    const workspace = await authorize(key)
    if (workspace) await start(workspace)
  }
  window.addEventListener("pagehide", function () {
    disposed = true
    stopUpdates()
  })
  window.addEventListener("pageshow", function (e) {
    if (e.persisted) location.reload()
  })
  return {
    connect: connect,
    get closed() {
      return disposed
    },
    configureRefresh,
    validWorkspace,
    unconfirmedSelection() {
      gate(
        "The project change may have succeeded. Reload to check the current workspace before making another change.",
        true,
        null,
        "Project selection unconfirmed",
      )
    },
    selected(initial, route) {
      $(".app-shell").inert = true
      // The acknowledged reply is what sets the epoch; reads resume under it, and the first of them (capabilities) is the
      // fresh check that it is still the project's current epoch before anything is enabled.
      selection = null
      return start(initial, route, true)
    },
    selecting() {
      return selection !== null
    },
    /** A selection that was answered with a definite refusal: nothing changed, so reads (and the event stream) resume. */
    refused() {
      if (!selection) return
      selection = null
      if (!disposed && key && !invokeNative) stream()
    },
    request: request,
    checkTarget: checkTarget,
    epoch: function () {
      return epoch
    },
  }
})()
`
