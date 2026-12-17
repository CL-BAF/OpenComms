/** Embedded with the offline UI. No credentials are embedded in the source or sent to the native bridge. */
export const ACCESS_SCRIPT = String.raw`
var consoleLink = (function () {
  let key = "",
    epoch = "",
    disposed = false,
    retry = 700,
    controller,
    refreshTimer,
    nextPoll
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
  function gate(message, stale) {
    setConnection(false)
    if (stale) disposed = true
    if (controller) controller.abort()
    cancelRefresh()
    let dialog = $("#accessDialog")
    if (stale && dialog?.querySelector("input")) {
      dialog.close()
      dialog.remove()
      dialog = null
    }
    if (dialog) {
      dialog.querySelector("[role=alert]").textContent = message
      return
    }
    dialog = document.createElement("dialog")
    dialog.id = "accessDialog"
    dialog.innerHTML =
      '<form class="console-access"><div class="eyebrow">OpenComms · Local console</div><h2></h2><p role="alert"></p><label>Private access key<input type="password" name="key" maxlength="64" required spellcheck="false" autocomplete="off"></label><button class="primary"></button></form>'
    dialog.querySelector("h2").textContent = stale ? "Workspace changed" : "Unlock this console"
    dialog.querySelector("[role=alert]").textContent = message
    dialog.querySelector("button").textContent = stale ? "Reload workspace" : "Unlock"
    if (stale) dialog.querySelector("label").remove()
    dialog.addEventListener("cancel", function (event) {
      event.preventDefault()
    })
    dialog.querySelector("form").onsubmit = async function (event) {
      event.preventDefault()
      if (stale) {
        location.reload()
        return
      }
      const field = dialog.querySelector("input")
      const access = field.value.trim()
      field.value = ""
      const submit = dialog.querySelector("button")
      if (submit.disabled) return
      submit.disabled = true
      const workspace = await authorize(access)
      if (workspace) {
        dialog.close()
        dialog.remove()
        start(workspace)
      } else {
        submit.disabled = false
        field.focus()
      }
    }
    document.body.append(dialog)
    dialog.showModal()
  }
  async function authorize(value) {
    try {
      if (/^[A-Za-z0-9_-]{43}$/.test(value)) {
        const reply = await fetch("/api/workspace", {
          headers: { Authorization: "Bearer " + value },
          cache: "no-store",
          redirect: "error",
        })
        if (reply.ok && !disposed) {
          const workspace = await reply.json()
          const target = reply.headers.get("X-OpenComms-Project")
          if (disposed) return false
          if (!target || workspace?.ok !== true || workspace.data?.project_epoch !== target)
            throw new Error("Unverified workspace.")
          checkTarget(workspace, false)
          save(value)
          return workspace
        }
      }
    } catch {
      /* Give the same safe recovery instruction. */
    }
    if (disposed) return false
    save("")
    gate(
      "Use the private key file printed by the running opencomms gui command. The key changes each time the console starts.",
    )
    return false
  }
  function checkTarget(result, selecting) {
    if (disposed) throw new Error("Console closed.")
    if (result?.ok === false && result.data?.reason === "workspace_changed") {
      gate("The coordinator or project changed. Reload and inspect the workspace before making changes.", true)
      throw new Error("Project changed.")
    }
    const target = result && result.data && result.data.project_epoch
    if (!target) return
    if (!epoch || selecting) epoch = target
    else if (epoch !== target) {
      gate("Another window selected a different project. Review the new workspace before making changes.", true)
      throw new Error("Project changed.")
    }
  }
  async function request(path, options) {
    if (disposed || !key) throw new Error("Console locked.")
    const reply = await fetch(
      path,
      Object.assign({}, options, {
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
    if (reply.status === 401) {
      save("")
      gate("The key has expired. Enter the current console key.")
      throw new Error("Key expired.")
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
        setTimeout(stream, retry)
        retry = Math.min(15000, retry * 2)
      }
    }
  }
  function cancelRefresh() {
    if (nextPoll !== undefined) clearTimeout(nextPoll)
    if (refreshTimer !== undefined) clearTimeout(refreshTimer)
    nextPoll = refreshTimer = undefined
  }
  function configureRefresh() {
    cancelRefresh()
    if (!invokeNative || !prefs.refresh || disposed) return
    nextPoll = setTimeout(async () => {
      if (disposed) return
      nextPoll = undefined
      try {
        if (!document.hidden) await refreshCurrent()
      } finally {
        if (!nextPoll) configureRefresh()
      }
    }, prefs.refresh)
  }
  async function start(initial) {
    if (disposed) return
    await loadWorkspace(initial)
    if (disposed) return
    await loadCapabilities()
    if (disposed || (!invokeNative && !key)) return
    renderRoute("overview")
    if (invokeNative) configureRefresh()
    else stream()
  }
  async function connect() {
    setConnection(false)
    if (invokeNative) {
      start()
      return
    }
    const ticket = new URLSearchParams(location.hash.slice(1)).get("ticket")
    if (location.hash) history.replaceState(null, "", location.pathname)
    try {
      if (ticket && /^[A-Za-z0-9_-]{43}$/.test(ticket)) {
        const res = await fetch("/api/unlock", {
          method: "POST",
          headers: { Authorization: "Bearer " + ticket },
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
    cancelRefresh()
    if (controller) controller.abort()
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
    request: request,
    checkTarget: checkTarget,
    epoch: function () {
      return epoch
    },
  }
})()
`
