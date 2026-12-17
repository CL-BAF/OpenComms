/** The browser and native client use the same command routing and error states. */
export const REQUESTS = String.raw`
var app = { route: "sessions", detail: null, workspace: null, connected: false }
var viewToken = 0
const projectResets = new Set()
var projectEpoch = 0
var workspaceRead = 0,
  capabilityRead = 0
var projectModalPending = false
var hosts = ["opencode", "claude-code", "codex", "gemini-cli", "claude-desktop", "chatgpt"]
var $ = function (sel) {
  return document.querySelector(sel)
}
var esc = function (value) {
  return String(value == null ? "" : value).replace(/[&<>'"]/g, function (c) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[c]
  })
}
var setConnection = function (connected) {
  var isConnected = connected === true,
    isReconnecting = connected === "reconnecting"
  app.connected = isConnected
  var el = $("#connection"),
    label = isConnected ? "Connected" : isReconnecting ? "Reconnecting" : "Offline"
  if (el) {
    el.className = "connection " + (isConnected ? "" : isReconnecting ? "reconnecting" : "offline")
    $("#connectionText").textContent = label
    $("#topConnection").textContent = label
  }
}
var invokeNative =
  window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke
    ? function (cmd, args) {
        return window.__TAURI__.core.invoke("orchestrator_invoke", { cmd: cmd, args: args || {} })
      }
    : null
var pickProjectNative =
  window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke
    ? function () {
        return window.__TAURI__.core.invoke("pick_project")
      }
    : null
var pendingWrites = new Map()
var capabilityData = {}
var activityRows = [],
  activityCursor = 0
var selectedSessionTab = "live"
var selectedJoinHost = "opencode"
var requestId = function () {
  return crypto.randomUUID ? crypto.randomUUID() : "op_" + Date.now() + "_" + Math.random().toString(36).slice(2)
}
var safeParse = function (raw) {
  try {
    return typeof raw === "string" ? JSON.parse(raw) : raw
  } catch (e) {
    return {}
  }
}
// The browser supplies an HTTP request id. Tauri generates a separate
// bridge id and validates the corresponding operation and response in Rust.
function unconfirmedWrite(id) {
  return {
    ok: false,
    request_id: id,
    outcome: "uncertain",
    error: { state: "temporarily_unavailable" },
    message:
      "The coordinator receipt could not be verified. The outcome is uncertain. Inspect state before retrying. Request " +
      id,
  }
}
var api = async function (path, options) {
  var opts = options || {},
    method = opts.method || "GET",
    body = opts.body ? safeParse(opts.body) : {},
    key = projectEpoch + ":" + method + ":" + path + ":" + JSON.stringify(body),
    id = method !== "GET" && $("#modalForm") ? $("#modalForm").dataset.operationId : requestId()
  if (consoleLink.closed)
    return {
      ok: false,
      outcome: "not_executed",
      message: "Reload the workspace and inspect the project before continuing.",
    }
  if (method !== "GET") {
    const specified = body.request_id ?? body.operation_id ?? id
    if (
      typeof specified !== "string" ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(specified) ||
      (body.operation_id !== undefined && body.operation_id !== specified)
    )
      return { ok: false, message: "Use one public request ID for this operation." }
    body.request_id = id = specified
  }
  if (method !== "GET" && pendingWrites.has(key)) return pendingWrites.get(key)
  var run = (async function () {
    try {
      var result
      if (invokeNative) {
        if (path === "/api/workspace/browse" && method === "POST" && pickProjectNative) {
          var picked = await pickProjectNative()
          if (!picked) return { ok: false, message: "No project selected." }
          result = await invokeRoute("/api/workspace", "POST", {
            path: picked,
            operation_id: id,
            __workspace_epoch: consoleLink.epoch() || undefined,
          })
        } else
          result = await invokeRoute(
            path,
            method,
            Object.assign({}, body, { operation_id: id, __workspace_epoch: consoleLink.epoch() || undefined }),
          )
      } else {
        var headers = { "Content-Type": "application/json", "X-OpenComms-Operation-Id": id }
        var res = await consoleLink.request(
          path,
          Object.assign({}, opts, { headers: headers, body: method !== "GET" ? JSON.stringify(body) : undefined }),
        )
        result = await res.json()
        if (
          method !== "GET" &&
          (res.headers.get("X-OpenComms-Request-Id") !== id ||
            result?.request_id !== id ||
            typeof result.ok !== "boolean")
        )
          return unconfirmedWrite(id)
        if (!res.ok) result.ok = false
      }
      consoleLink.checkTarget(result, method === "POST" && path.startsWith("/api/workspace") && result.ok)
      setConnection(true)
      if (result.ok === false) {
        var state = (result.error && result.error.state) || result.code || "execution_failed"
        var rid = result.request_id || id
        result.message = (result.message || "Request failed") + " [" + state + " · request " + rid + "]"
      }
      return result
    } catch (error) {
      if (consoleLink.closed) {
        setConnection(false)
        if (result?.ok === false && result.data?.reason === "workspace_changed")
          return { ...result, outcome: "not_executed" }
        if (method !== "GET") return unconfirmedWrite(id)
        return { ok: false, message: "Reload the workspace and inspect the project before continuing." }
      }
      setConnection("reconnecting")
      if (error && typeof error === "object" && error.message && error.request_id)
        return Object.assign({ ok: false, error: { state: error.code || "temporarily_unavailable" } }, error, {
          message: error.message + " [request " + error.request_id + " · outcome " + (error.outcome || "unknown") + "]",
        })
      return {
        ok: false,
        request_id: id,
        outcome: method !== "GET" ? "uncertain" : "unknown",
        error: { state: "temporarily_unavailable" },
        message:
          "Coordinator connection lost. " +
          (method !== "GET"
            ? "The outcome may be uncertain. Inspect state before retrying. "
            : "Reconnect or check Diagnostics. ") +
          "Request " +
          id,
      }
    }
  })()
  if (method !== "GET") pendingWrites.set(key, run)
  try {
    return await run
  } finally {
    pendingWrites.delete(key)
  }
}
var invokeRoute = async function (path, method, body) {
  var action = resolveAction(path, method, body, ACTION_ROUTES)
  if (!action)
    return {
      ok: false,
      error: { state: "unsupported" },
      message:
        "This transport has no supported action for " + method + " " + path + ". Use the CLI for this operation.",
    }
  const reply = await invokeNative(action.command, action.args)
  if (
    method !== "GET" &&
    (!reply ||
      typeof reply.ok !== "boolean" ||
      (reply.operation !== undefined && reply.operation !== action.command) ||
      ((reply.id !== undefined || reply.request_id !== undefined) && (!reply.id || reply.id !== reply.request_id)))
  )
    return unconfirmedWrite(body.operation_id)
  return reply
}
var loadCapabilities = async function () {
  var epoch = projectEpoch,
    read = ++capabilityRead
  var x = await api("/api/capabilities")
  if (epoch !== projectEpoch || read !== capabilityRead) return x
  if (x.ok) {
    if (capabilityData.instance_id && capabilityData.instance_id !== x.data.instance_id) {
      clearActivity()
    }
    capabilityData = x.data
    renderShell()
  }
  return x
}
var allowed = function (command) {
  var c = capabilityData.actions && capabilityData.actions[command]
  return c && c.state === "supported"
}
var capabilityReason = function (command) {
  var c = capabilityData.actions && capabilityData.actions[command]
  return c
    ? (c.reason || c.state) + (c.recovery ? " " + c.recovery : "")
    : "Capability information unavailable. Reconnect and inspect Diagnostics."
}
var isolationAllowed = function () {
  return capabilityData.isolated_worktrees && capabilityData.isolated_worktrees.state === "supported"
}
var isolationReason = function () {
  var c = capabilityData.isolated_worktrees
  return c
    ? (c.reason || "Isolated worktree creation is " + String(c.state || "unavailable").replace(/_/g, " ") + ".") +
        (c.recovery ? " " + c.recovery : "")
    : "Worktree capability information unavailable. Reconnect and inspect Diagnostics."
}
var unavailable = function (label, result) {
  return (
    '<div class="surface-disabled" role="alert"><strong>' +
    esc(label) +
    " unavailable</strong><p>" +
    esc(result.message || "Request failed") +
    "</p><button data-retry>Retry read</button><button data-diagnostics>Diagnostics</button></div>"
  )
}
var wireRecovery = function (fn) {
  var r = $("[data-retry]")
  if (r) r.onclick = fn
  var d = $("[data-diagnostics]")
  if (d)
    d.onclick = function () {
      renderRoute("settings-diagnostics")
    }
}
`
