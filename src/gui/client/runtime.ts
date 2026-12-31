/** Native runtime console: conversation-first chat, agents, permissions, settings and usage. */
import { reworkReceipt, reworkView } from "../../runtime/rework-view.js"

export const RUNTIME =
  "var reworkView=" +
  reworkView.toString() +
  ";\nvar reworkReceipt=" +
  reworkReceipt.toString() +
  ";\n" +
  String.raw`
var runtimeSnap = null,
  runtimeSeq = 0,
  runtimeLoop = 0,
  runtimeDraft = "",
  runtimeDraftProject = "",
  rtSending = 0,
  runtimeSelectedAgent = null,
  runtimeSideOpen = true,
  runtimeStreamTimer = null,
  runtimeSideTimer = null,
  rtStarting = false
const RUNTIME_TICK = String.fromCharCode(96)
const RUNTIME_FENCE = RUNTIME_TICK + RUNTIME_TICK + RUNTIME_TICK
// What was typed for a project stays with that project, in memory only. It is never drawn in another project, and it is
// gone when the page is closed. At most a few are kept.
const runtimeDrafts = new Map()
const rtDraftKey = () => String((app.workspace && app.workspace.current_project) || "")
function rtKeepDraft() {
  if (runtimeDraft && runtimeDraftProject) {
    runtimeDrafts.delete(runtimeDraftProject)
    runtimeDrafts.set(runtimeDraftProject, runtimeDraft)
    while (runtimeDrafts.size > 8) runtimeDrafts.delete(runtimeDrafts.keys().next().value)
  } else if (runtimeDraftProject) runtimeDrafts.delete(runtimeDraftProject)
}
projectResets.add(() => {
  rtKeepDraft()
  rtSending = 0
  runtimeSnap = null
  runtimeSeq = 0
  runtimeLoop++
  runtimeDraft = ""
  runtimeDraftProject = ""
  runtimeSelectedAgent = null
  clearTimeout(runtimeStreamTimer)
  clearTimeout(runtimeSideTimer)
  rtStarting = false
  // A Start prompt and a rework belong to the project they were opened for.
  if ($("#rtStartPrompt") || $("#rtRework") || $("#rtStopPrompt")) closeModal()
})
const rtNum = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null)
// The same ranges the settings file is checked against, so a stored value never blocks its own form.
const rtRange = (name, unit = 1) => {
  const range = rtSettingRanges[name]
  return ' min="' + range[0] / unit + '" max="' + range[1] / unit + '" step="' + range[2] + '"'
}
const fmtInt = (value) => {
  const n = rtNum(value)
  return n === null ? "Unknown" : n.toLocaleString()
}
const fmtCost = (value) => {
  const n = rtNum(value)
  return n === null ? "unavailable" : "$" + (Math.round(n * 10000) / 10000).toString()
}
const fmtDur = (ms) => {
  const n = rtNum(ms)
  if (n === null) return "Unknown"
  const s = Math.round(n / 1000)
  if (s < 60) return s + "s"
  if (s < 3600) return Math.floor(s / 60) + "m " + (s % 60) + "s"
  return Math.floor(s / 3600) + "h " + Math.floor((s % 3600) / 60) + "m"
}
const rtSleep = (ms) =>
  new Promise(function (resolve) {
    setTimeout(resolve, ms)
  })
const rtStatusClass = (status) =>
  ["running", "idle", "waiting_message", "waiting_permission", "initializing", "paused", "blocked", "failed"].includes(
    status,
  )
    ? status
    : ""
const rtAgentName = (id) => {
  if (!id) return "Runtime"
  if (id === "master") return "Master"
  const found = ((runtimeSnap && runtimeSnap.agents) || []).find((a) => a.id === id)
  return found ? cleanDisplayLine(found.name) : id
}
// What the project's native runtime is, from the facts it reports and never from a bare ok. Only an idle project (the
// activation is exactly "inactive" and nothing is stopped) can be started; an absent or unrecognized activation is
// "unknown" and says nothing about it.
function rtFacts(d) {
  d = d || {}
  const settings = d.settings || {}
  const master = settings.master || {}
  const provider = (settings.providers || []).find((p) => p.id === master.provider)
  const stored =
    typeof master.provider === "string" &&
    !!master.provider &&
    (!!master.model || !!(provider && provider.default_model))
  const base = {
    retry: rtStartupRetry(d),
    waiting: typeof d.queued_messages === "number" ? d.queued_messages : 0,
    waitingUnknown: d.queued_unknown === true,
    reason: cleanDisplayLine(String(d.reason || "")),
    target: cleanDisplayLine(String(d.project || "")),
    settingsUnavailable: d.settings_unavailable !== undefined,
    revision: typeof d.settings_revision === "string" ? d.settings_revision : "",
  }
  if (rtWithheldRuntime(d)) return Object.assign({ kind: "withheld", configured: false }, base)
  if (d.available === true) return Object.assign({ kind: "active", configured: d.configured === true }, base)
  const stopped = d.emergency_stopped === true || d.project_stop === true
  if (d.activation === "owned_elsewhere") return Object.assign({ kind: "owned", configured: stored }, base)
  if (d.activation === "unreadable") return Object.assign({ kind: "unreadable", configured: stored }, base)
  if (d.activation !== "inactive") return Object.assign({ kind: "unknown", configured: stored }, base)
  return Object.assign({ kind: stopped ? "stopped" : "idle", configured: stored }, base)
}
const rtWaitingText = (facts) =>
  facts.retry
    ? facts.waiting
      ? facts.waiting + " queued message" + (facts.waiting === 1 ? "" : "s")
      : ""
    : facts.waitingUnknown
      ? "Some stored messages from an earlier run (the count is not known)"
      : facts.waiting
        ? facts.waiting + " stored message" + (facts.waiting === 1 ? "" : "s") + " from an earlier run"
        : ""
const rtStatusTitle = {
  idle: "The native runtime is not running in this project",
  stopped: "This project is stopped",
  owned: "Another OpenComms process holds this project's native runtime",
  unreadable: "The native runtime's stored state cannot be read safely",
  unknown: "The native runtime is unavailable",
  withheld: "Runtime details withheld",
}
// Clear counts and old details. Never put a provider setup form on a
// withheld snapshot. A chat draft stays with its project in memory.
function rtRenderWithheld(d, settingsRecovery) {
  const hidden = rtWithheldRuntime(d)
  if (!hidden) return false
  const epoch = projectEpoch
  runtimeLoop++
  clearTimeout(runtimeStreamTimer)
  clearTimeout(runtimeSideTimer)
  rtStreaming = null
  runtimeSelectedAgent = null
  const keep = settingsRecovery && (settingsRecovery.edits.size || settingsRecovery.keep)
  const message =
    hidden.signal +
    ". " +
    hidden.action +
    (keep ? " Unsaved edits are kept until you leave this page. Re-enter any password after recovery." : "")
  const id = settingsRecovery ? "rtSettingsRetry" : "rtHiddenRefresh"
  $("#view").innerHTML =
    '<section class="panel" id="rtWithheld" role="status">' +
    notice(
      hidden.title,
      message,
      '<button type="button" id="' +
        id +
        '">Refresh</button>' +
        (hidden.canStop ? '<button type="button" class="danger" id="rtHiddenStop">Emergency stop…</button>' : ""),
    ) +
    "</section>"
  const retry = $("#" + id)
  if (settingsRecovery) rtRetryEdits.set(retry, settingsRecovery)
  retry.onclick = () => {
    if (epoch === projectEpoch && retry.isConnected) return views[app.route]()
  }
  if (hidden.canStop) $("#rtHiddenStop").onclick = openRuntimeStop
  return true
}
const rtPending = () => {
  const list = runtimeSnap && runtimeSnap.permissions && runtimeSnap.permissions.pending
  return Array.isArray(list) ? list : []
}
async function rtLoad() {
  const epoch = projectEpoch
  const r = await api("/api/runtime")
  // An answer for another project is not this project's snapshot.
  if (epoch !== projectEpoch) return { ok: false, message: "The project changed while this was loading.", stale: true }
  if (r.ok && r.data && typeof r.data === "object") {
    runtimeSnap = r.data
    if (r.data.available && r.data.settings && r.data.settings.ui)
      runtimeSideOpen = r.data.settings.ui.side_panel !== false
    updateCounter("runtime-permissions", rtPending().length)
  }
  return r
}

// ---- safe minimal markdown (escape first, then structural transforms) ----
function rtHighlight(code) {
  return code.replace(
    /\b(function|return|const|let|var|class|extends|new|if|else|for|while|import|export|from|async|await|try|catch|finally|throw|typeof|null|true|false|undefined|this|super|def|end|elif|do|then|local|with|begin|case|switch|match|struct|enum|interface|type|public|private|static|void|int|string|bool|float|bytes)\b/g,
    '<span class="kw">$1</span>',
  )
}
function rtInline(text) {
  let out = text
  out = out.replace(new RegExp(RUNTIME_TICK + "([^" + RUNTIME_TICK + "]+)" + RUNTIME_TICK, "g"), function (m, inner) {
    return '<code class="md-inline-code">' + inner + "</code>"
  })
  out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
  return out
}
function rtTextBlock(block) {
  const lines = block.split("\n")
  const html = []
  let list = null
  const closeList = () => {
    if (list) {
      html.push("</ul>")
      list = null
    }
  }
  for (const raw of lines) {
    const line = raw.trim()
    if (!line) {
      closeList()
      continue
    }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line)
    if (heading) {
      closeList()
      html.push('<strong class="md-h">' + rtInline(heading[2]) + "</strong>")
      continue
    }
    const item = /^[-*]\s+(.+)$/.exec(line)
    if (item) {
      if (!list) {
        html.push('<ul class="md-list">')
        list = true
      }
      html.push("<li>" + rtInline(item[1]) + "</li>")
      continue
    }
    closeList()
    html.push('<p class="md-p">' + rtInline(line) + "</p>")
  }
  closeList()
  return html.join("")
}
function rtMarkdown(source) {
  const escaped = esc(source == null ? "" : String(source))
  const fences = escaped.split(RUNTIME_FENCE)
  const out = []
  for (let i = 0; i < fences.length; i++) {
    if (i % 2 === 1) {
      let code = fences[i]
      let lang = ""
      const nl = code.indexOf("\n")
      const firstLine = (nl === -1 ? code : code.slice(0, nl)).trim()
      if (nl !== -1 && /^[A-Za-z0-9+#._-]{1,20}$/.test(firstLine)) {
        lang = firstLine
        code = code.slice(nl + 1)
      }
      const body = rtHighlight(code.replace(/\n$/, ""))
      out.push('<pre class="md-code"' + (lang ? ' data-lang="' + esc(lang) + '"' : "") + ">" + body + "</pre>")
    } else out.push(rtTextBlock(fences[i]))
  }
  return out.join("")
}

// ---- chat events long-poll loop ----
function rtIsMaster(ev) {
  const master = runtimeSnap && runtimeSnap.master
  return !ev.agent_id || ev.agent_id === "master" || (!!master && ev.agent_id === master.id)
}
function rtSchedule(fn, ms) {
  const key = fn === rtRefreshStream ? "stream" : "side"
  const timer = key === "stream" ? runtimeStreamTimer : runtimeSideTimer
  clearTimeout(timer)
  const handle = setTimeout(function () {
    if (key === "stream") runtimeStreamTimer = null
    else runtimeSideTimer = null
    fn()
  }, ms)
  if (key === "stream") runtimeStreamTimer = handle
  else runtimeSideTimer = handle
}
async function rtRefreshStream() {
  const token = viewToken,
    epoch = projectEpoch
  if (app.route !== "chat") return
  const r = await rtLoad()
  if (token !== viewToken || epoch !== projectEpoch || app.route !== "chat") return
  if (r.ok && rtRenderWithheld(r.data)) return
  const tr =
    r.ok && r.data && r.data.available && r.data.configured
      ? await api("/api/runtime/transcript?agent_id=master&limit=400")
      : null
  if (token !== viewToken || epoch !== projectEpoch || app.route !== "chat") return
  const stream = $("#rtStream")
  if (!stream) return
  stream.innerHTML = tr && tr.ok ? rtRenderItems((tr.data && tr.data.items) || []) : stream.innerHTML
  rtStreaming = null
  stream.scrollTop = stream.scrollHeight
}
function rtApplyEvents(events) {
  for (const ev of events) {
    const data = ev.data || {}
    if (ev.type === "text_delta" && rtIsMaster(ev)) {
      const stream = $("#rtStream")
      if (stream) rtAppendDelta(stream, String(data.delta || ""))
    } else if (ev.type === "tool_call" && rtIsMaster(ev)) {
      const stream = $("#rtStream")
      if (stream) rtAddToolRow(stream, data, null)
    } else if (ev.type === "tool_result" && rtIsMaster(ev)) {
      const stream = $("#rtStream")
      if (stream) rtFinishToolRow(stream, data)
    } else if (ev.type === "turn_completed" && rtIsMaster(ev)) rtSchedule(rtRefreshStream, 250)
    else if (ev.type === "runtime_state" || ev.type === "settings_changed") rtSchedule(rtRefreshStream, 400)
    else rtSchedule(rtRefreshSide, 1200)
  }
}
let rtStreaming = null
function rtAppendDelta(stream, delta) {
  if (!delta) return
  const near = stream.scrollHeight - stream.scrollTop - stream.clientHeight < 140
  if (!rtStreaming || !rtStreaming.isConnected) {
    const bubble = document.createElement("div")
    bubble.className = "bubble assistant streamed"
    bubble.setAttribute("role", "log")
    bubble.innerHTML = '<div class="who">' + icon("message") + '<span>Master AI</span></div><div class="md"></div>'
    stream.append(bubble)
    rtStreaming = bubble.querySelector(".md")
    bubble.dataset.raw = ""
    rtStreaming.parentElement.dataset.raw = ""
  }
  const bubble = rtStreaming.parentElement
  bubble.dataset.raw = (bubble.dataset.raw || "") + delta
  rtStreaming.innerHTML = rtMarkdown(bubble.dataset.raw)
  if (near) stream.scrollTop = stream.scrollHeight
}
function rtToolId(callId) {
  const safe = String(callId || "").replace(/[^A-Za-z0-9_-]/g, "")
  return "rttool_" + (safe || String(Date.now()) + "_" + Math.floor(Math.random() * 1e6))
}
function rtAddToolRow(stream, data, result) {
  const near = stream.scrollHeight - stream.scrollTop - stream.clientHeight < 140
  const row = document.createElement("details")
  row.className = "tool-row"
  row.id = rtToolId(data.call_id)
  rtRenderToolRow(row, data, result)
  // The streaming anchor may have been replaced by a transcript refresh; only
  // insert before it while it is still a child of this stream.
  const anchor =
    rtStreaming && rtStreaming.isConnected && rtStreaming.parentElement === stream ? rtStreaming.parentElement : null
  if (anchor) stream.insertBefore(row, anchor)
  else stream.append(row)
  if (near) stream.scrollTop = stream.scrollHeight
  return row
}
function rtRenderToolRow(row, data, result) {
  const failed = result ? result.ok === false : false
  const head =
    '<summary><span class="' +
    (failed ? "bad-mark" : "good-mark") +
    '">' +
    (result ? (failed ? icon("warn") : icon("check")) : icon("clock")) +
    '</span><span class="tool-name">' +
    esc(cleanDisplayLine(String(data.tool || "tool"))) +
    "</span><span>" +
    esc(cleanDisplayLine(String(data.summary || ""))) +
    "</span></summary>"
  const args = String(data.arguments || "")
  const body = result ? String(result.content || "") : ""
  row.innerHTML =
    head +
    (args ? '<pre aria-label="Tool arguments">' + esc(args) + "</pre>" : "") +
    (result ? '<pre aria-label="Tool result">' + esc(body) + "</pre>" : "")
}
function rtFinishToolRow(stream, data) {
  const row = data.call_id ? document.getElementById(rtToolId(data.call_id)) : null
  if (row && !row.dataset.done) {
    row.dataset.done = "true"
    rtRenderToolRow(row, { tool: data.tool || "", summary: "", arguments: "" }, data)
    row.dataset.done = "true"
    return
  }
  const created = rtAddToolRow(stream, data, data)
  created.dataset.done = "true"
}
// An empty reply faster than this was not a held long poll; the next poll waits this long, so idle polling is at
// most about five requests a second and an event still reaches the screen well inside half a second.
const RT_QUICK_EMPTY_MS = 1000
const RT_IDLE_PACE_MS = 200
function startRuntimeLoop(token, epoch) {
  const gen = ++runtimeLoop
  ;(async function () {
    while (gen === runtimeLoop && token === viewToken && epoch === projectEpoch && app.route === "chat") {
      const polled = Date.now()
      const r = await api("/api/runtime/events?since=" + runtimeSeq + "&wait_ms=20000&limit=800")
      if (gen !== runtimeLoop || token !== viewToken || epoch !== projectEpoch || app.route !== "chat") return
      if (!r.ok) {
        await rtSleep(2000)
        continue
      }
      const data = r.data || {}
      if (data.reset) {
        runtimeSeq = 0
        await rtRefreshStream()
        continue
      }
      if (typeof data.seq === "number") runtimeSeq = data.seq
      const events = Array.isArray(data.events) ? data.events : []
      rtApplyEvents(events)
      // A long poll that held for its wait paces itself. An empty answer that came straight back (the serialized
      // desktop bridge reads immediately so a stop is never queued behind a wait) must not turn into a busy loop.
      if (!events.length && Date.now() - polled < RT_QUICK_EMPTY_MS) await rtSleep(RT_IDLE_PACE_MS)
    }
  })()
}

// ---- chat view ----
function rtRenderItems(items) {
  const rows = []
  for (const item of items) {
    const kind = item.kind
    if (kind === "user")
      rows.push(
        '<div class="bubble user"><div class="who"><span>You</span><span>' +
          esc(ago(item.at)) +
          "</span></div>" +
          rtMarkdown(item.text) +
          "</div>",
      )
    else if (kind === "assistant")
      rows.push(
        '<div class="bubble assistant"><div class="who">' +
          icon("message") +
          "<span>Master AI</span><span>" +
          esc(ago(item.at)) +
          "</span></div>" +
          rtMarkdown(item.text) +
          "</div>",
      )
    else if (kind === "peer" || kind === "summary")
      rows.push(
        '<div class="bubble ' +
          kind +
          '"><div class="who">' +
          icon("inbox") +
          "<span>" +
          esc(kind === "summary" ? "Context summary" : "From " + rtAgentName(item.from)) +
          "</span><span>" +
          esc(ago(item.at)) +
          '</span></div><p class="md-p" style="white-space:pre-wrap">' +
          esc(String(item.text || "").slice(0, 6000)) +
          "</p></div>",
      )
    else if (kind === "tool_call" || kind === "tool_result") {
      const rowId = rtToolId(item.call_id) + "_" + rows.length
      rows.push(
        '<details class="tool-row" id="' +
          rowId +
          '"><summary><span class="' +
          (kind === "tool_result" && item.ok === false ? "bad-mark" : "good-mark") +
          '">' +
          (kind === "tool_call" ? icon("clock") : item.ok === false ? icon("warn") : icon("check")) +
          '</span><span class="tool-name">' +
          esc(cleanDisplayLine(String(item.tool || "tool"))) +
          "</span><span>" +
          esc(ago(item.at)) +
          "</span></summary><pre>" +
          esc(String(item.text || "")) +
          "</pre></details>",
      )
    }
  }
  return rows.join("")
}
async function renderRuntimeChat() {
  const token = viewToken,
    epoch = projectEpoch
  runtimeLoop++
  rtStreaming = null
  const r = await rtLoad()
  if (token !== viewToken || epoch !== projectEpoch || app.route !== "chat") return
  if (!r.ok) {
    if (refreshQueued) return toast(r.message)
    $("#view").innerHTML = unavailable("Runtime chat", r)
    wireRecovery(renderRuntimeChat)
    return
  }
  const d = r.data || {}
  if (rtRenderWithheld(d)) return
  const facts = rtFacts(d)
  if (facts.kind === "unknown") {
    $("#view").innerHTML =
      '<div class="panel"><div class="empty"><strong>' +
      icon("warn") +
      " The native runtime is unavailable</strong><p>" +
      esc(cleanDisplayLine(d.reason || "The runtime could not start.")) +
      '</p><button id="rtRetry">Retry</button><button id="rtDiag">Diagnostics</button></div></div>'
    $("#rtRetry").onclick = () => renderRuntimeChat()
    $("#rtDiag").onclick = () => renderRoute("settings-diagnostics")
    return
  }
  if (
    facts.kind === "owned" ||
    facts.kind === "unreadable" ||
    (facts.kind === "stopped" && facts.configured) ||
    (facts.kind !== "active" && facts.settingsUnavailable)
  ) {
    // Said plainly, with the fixed reason, and nothing here can start it: the next step is outside this view.
    $("#view").innerHTML =
      '<div class="panel"><div class="empty" id="rtStatus"><strong>' +
      icon("warn") +
      " " +
      esc(rtStatusTitle[facts.kind]) +
      "</strong><p>" +
      esc(
        facts.settingsUnavailable && facts.kind !== "owned" && facts.kind !== "unreadable"
          ? "The runtime settings cannot be read safely, so nothing can be started or configured from here. Inspect them, then refresh."
          : facts.reason || "Nothing was started.",
      ) +
      "</p>" +
      (facts.target ? '<p class="muted">Project · ' + esc(facts.target) + "</p>" : "") +
      (facts.kind === "stopped"
        ? '<p class="muted">Resume the project from its emergency stop first. Nothing was started.</p>'
        : "") +
      '<button id="rtRetry">Refresh</button><button id="rtDiag">Diagnostics</button></div></div>'
    $("#rtRetry").onclick = () => renderRuntimeChat()
    $("#rtDiag").onclick = () => renderRoute("settings-diagnostics")
    return
  }
  if (!facts.configured) {
    $("#view").innerHTML =
      '<div class="panel"><div class="start"><div class="start-emblem">' +
      icon("message") +
      '</div><div class="eyebrow">Native runtime</div><h2>Start a conversation</h2><p>The master AI is the single point of contact for this runtime. Configure a provider and credential, then return here to talk.</p>' +
      (facts.kind === "active"
        ? ""
        : '<p class="muted" id="rtIdleNote">' +
          esc(rtStatusTitle[facts.kind] || "") +
          (facts.target ? " · Project · " + esc(facts.target) : "") +
          "</p>") +
      '<button class="primary" id="rtSetup">' +
      icon("settings") +
      " Open runtime settings</button></div></div>"
    $("#rtSetup").onclick = () => renderRoute("runtime-settings")
    return
  }
  const idle = facts.kind === "idle"
  // A stored history is read without starting anything; with no master stored there is none to read.
  const tr =
    !idle || (d.master && d.master.id)
      ? await api("/api/runtime/transcript?agent_id=master&limit=400")
      : { ok: true, data: { items: [] } }
  if (token !== viewToken || epoch !== projectEpoch || app.route !== "chat") return
  const items = tr.ok && tr.data ? tr.data.items || [] : null
  const waitingText = rtWaitingText(facts)
  const interrupted = d.startup_pending === true && !facts.retry
  const banner = interrupted
    ? '<div class="rt-banner" id="rtIdle" role="status"><div><strong>Startup incomplete</strong><br>' +
      (d.emergency_stopped || d.project_stop
        ? "Resume the stopped project or agents, then review the queue."
        : "Check runtime settings and refresh before trying again.") +
      "</div></div>"
    : facts.retry
      ? '<div class="rt-banner" id="rtIdle" role="status"><div><strong>Startup incomplete</strong> · ' +
        esc(facts.target || "this project") +
        "<br>Check workers before retrying. " +
        (waitingText ? esc(waitingText) + " may be delivered." : "Nothing is queued.") +
        '</div><button class="primary" id="rtStart">Retry startup…</button></div>'
      : idle
        ? '<div class="rt-banner" id="rtIdle" role="status"><div><strong>Not running</strong> · Project · ' +
          esc(facts.target || "this project") +
          (waitingText
            ? "<br>" +
              esc(waitingText) +
              " will be delivered to its agents when it starts. Start it deliberately to send them."
            : "<br>Sending a message starts it for this project.") +
          '</div><button class="primary" id="rtStart">Start native runtime…</button></div>'
        : ""
  const blocked = interrupted || ((idle || !!facts.retry) && !!waitingText)
  // Everything below runs for an active runtime, and for an idle one with its stored history and a composer.
  rtRenderChat(d, idle, banner, blocked, items, token, epoch)
}
function rtRenderChat(d, idle, banner, blocked, items, token, epoch) {
  $("#view").innerHTML =
    '<div class="chat-grid' +
    (runtimeSideOpen ? " with-side" : "") +
    '"><section class="chat-main" aria-label="Conversation">' +
    '<div class="toolbar"><div><h2>Chat with the master AI</h2><p class="chat-note">' +
    esc(
      ((d.agents || []).length === 0
        ? "No workers deployed yet."
        : plural((d.agents || []).filter((a) => !a.is_master).length, "worker") + " online") +
        " · model " +
        cleanDisplayLine(String((d.master && d.master.model) || "unknown")),
    ) +
    '</p></div><button id="rtSideToggle" aria-expanded="' +
    runtimeSideOpen +
    '" aria-controls="rtSide">' +
    icon("list") +
    " Status panel</button></div>" +
    banner +
    '<div class="chat-stream" id="rtStream" role="log" aria-live="polite">' +
    (items === null
      ? notice("History unavailable", "The transcript could not be read. New replies still appear here.")
      : items.length
        ? rtRenderItems(items)
        : notice("No conversation yet", "Say something to the master AI below.")) +
    "</div>" +
    '<div class="chat-composer"><label class="sr-only" for="rtInput">Message the master AI</label>' +
    '<textarea id="rtInput" rows="3" maxlength="20000" placeholder="Ask the master AI to plan, deploy agents or check work. Enter sends, Shift+Enter adds a line."></textarea>' +
    '<button class="primary" id="rtSend"' +
    (blocked ? ' disabled title="Check the startup notice before sending."' : "") +
    ">" +
    icon("send") +
    " Send</button></div></section>" +
    '<aside class="chat-side" id="rtSide"' +
    (runtimeSideOpen ? "" : " hidden") +
    ' aria-label="Runtime status"></aside></div>'
  const input = $("#rtInput")
  // The draft shown is this project's own. A stored one is taken back exactly once, when this project is shown again
  // after another; from then on the live draft is the only one, so edits and clearing are never overruled.
  if (runtimeDraftProject !== rtDraftKey()) {
    runtimeDraftProject = rtDraftKey()
    runtimeDraft = runtimeDrafts.get(runtimeDraftProject) || ""
    runtimeDrafts.delete(runtimeDraftProject)
  }
  input.value = runtimeDraft
  const send = async function () {
    const snapshot = input.value
    const content = snapshot.trim()
    if (!content) return
    if (blocked)
      return toast(
        d.startup_pending === true
          ? "Review the startup notice first. Your draft is kept."
          : "Stored messages are waiting. Start the native runtime first. Your draft is kept.",
      )
    // One send at a time per project, whichever view the operator moves to meanwhile.
    if (rtSending === epoch + 1) return toast("The previous message is still being sent.")
    rtSending = epoch + 1
    $("#rtSend").disabled = true
    const reply = await api("/api/runtime/chat", { method: "POST", body: JSON.stringify({ content: content }) })
    if (rtSending === epoch + 1) rtSending = 0
    // A reply belongs to the project it was sent from. If the project changed, nothing of it is applied here: not its
    // text, not clearing a draft, not a bubble. The operator is told only that it did not land in this view.
    if (epoch !== projectEpoch) {
      toast("A message was sent from the previous project. Open it there to check.")
      return
    }
    // The sent snapshot is settled and nothing else: text typed while it was sending is the newer draft and stays,
    // and a sent draft is not brought back by a later view or project change.
    const settle = (now) => (now === snapshot ? "" : now.startsWith(snapshot) ? now.slice(snapshot.length) : now)
    if (reply.ok) {
      runtimeDraft = settle(runtimeDraft)
      if (input.isConnected) {
        input.value = settle(input.value)
        runtimeDraft = input.value
      }
    }
    if (token !== viewToken || app.route !== "chat" || !input.isConnected) return
    $("#rtSend").disabled = blocked
    if (!reply.ok) {
      const refused = reply.data && reply.data.reason === "activation_required"
      // The draft stays exactly as it was, whatever the refusal says.
      toast(
        cleanDisplayLine(reply.message || "The message was not accepted.") +
          (refused ? " Nothing was started. Use Start native runtime to deliver them deliberately." : ""),
      )
      if (refused) renderRuntimeChat()
      return
    }
    const stream = $("#rtStream")
    if (stream) {
      const empty = stream.querySelector(".empty")
      if (empty) empty.remove()
      const bubble = document.createElement("div")
      bubble.className = "bubble user"
      bubble.innerHTML = '<div class="who"><span>You</span><span>' + esc(stamp(Date.now())) + "</span></div>"
      bubble.append(rtMarkdownNode(content))
      stream.append(bubble)
      stream.scrollTop = stream.scrollHeight
    }
    // The first message to an idle project started it: show it as the running chat it now is.
    if (idle) return renderRuntimeChat()
    rtSchedule(rtRefreshStream, 1200)
  }
  input.oninput = () => {
    runtimeDraft = input.value
    runtimeDraftProject = rtDraftKey()
  }
  input.onkeydown = function (e) {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault()
      send()
    }
  }
  $("#rtSend").onclick = send
  $("#rtSideToggle").onclick = function () {
    runtimeSideOpen = !runtimeSideOpen
    const grid = $(".chat-grid")
    const side = $("#rtSide")
    if (grid) grid.classList.toggle("with-side", runtimeSideOpen)
    if (side) side.hidden = !runtimeSideOpen
    $("#rtSideToggle").setAttribute("aria-expanded", String(runtimeSideOpen))
    if (runtimeSideOpen) renderRuntimeSide()
  }
  const start = $("#rtStart")
  if (start) start.onclick = () => rtConfirmStart(d)
  renderRuntimeSide()
  // Nothing polls an idle project: events exist only once the runtime runs.
  if (!idle) startRuntimeLoop(token, epoch)
}
// ---- starting the runtime: an operator's deliberate request, confirmed against the current target ----
function rtConfirmStart(shown) {
  const facts = rtFacts(shown)
  const waitingText = rtWaitingText(facts)
  const epoch = projectEpoch
  modal(
    facts.retry ? "Retry runtime startup?" : "Start the native runtime?",
    '<div id="rtStartPrompt"><p>Project · <strong>' +
      esc(facts.target || "this project") +
      (facts.retry
        ? "</strong></p><p>Startup incomplete. Check existing workers before retrying. "
        : "</strong></p><p>Status · not running. ") +
      (waitingText
        ? esc(waitingText) +
          (facts.retry
            ? " may be delivered when startup finishes."
            : " will be delivered to its agents the moment it starts.")
        : "Nothing is waiting to be delivered.") +
      " Provider charges may apply once the master AI works.</p></div>",
    facts.retry ? "Retry startup" : "Start native runtime",
    async function () {
      if (rtStarting) return
      rtStarting = true
      try {
        // Recheck the same idle project or exactly the interrupted startup the operator reviewed.
        const current = await api("/api/runtime")
        if (epoch !== projectEpoch) return
        const now = current.ok ? rtFacts(current.data) : null
        if (
          !now ||
          now.kind !== (facts.retry ? "active" : "idle") ||
          now.retry !== facts.retry ||
          now.target !== facts.target ||
          now.waiting !== facts.waiting ||
          now.waitingUnknown !== facts.waitingUnknown ||
          now.revision !== facts.revision ||
          now.settingsUnavailable
        ) {
          // The target, the waiting messages or the reviewed settings are not what the prompt showed.
          closeModal()
          toast(
            "The project, its stored messages or its settings changed. Nothing was started. Review it and try again.",
          )
          return renderRuntimeChat()
        }
        // Exactly one request, never repeated by this view.
        const r = await api("/api/runtime/control", {
          method: "POST",
          body: JSON.stringify(
            facts.retry ? { action: "activate", expected_startup: facts.retry } : { action: "activate" },
          ),
        })
        if (epoch !== projectEpoch) return
        closeModal()
        toast(cleanDisplayLine(r.message || (r.ok ? "The native runtime is active." : "The runtime was not started.")))
        await renderRuntimeChat()
      } finally {
        rtStarting = false
      }
    },
  )
}
function rtMarkdownNode(text) {
  const holder = document.createElement("div")
  holder.innerHTML = rtMarkdown(text)
  return holder
}

// ---- shared side panel ----
// Native permission cards and their decision dialogs live in runtime-permissions.
function rtRenderPanels() {
  if (
    (app.route === "chat" || app.route === "runtime-agents" || app.route === "runtime-permissions") &&
    rtRenderWithheld(runtimeSnap)
  )
    return
  if (app.route === "chat") renderRuntimeSide()
  else if (app.route === "runtime-permissions") renderRuntimePermissions()
  else if (app.route === "runtime-agents") renderRuntimeAgents()
  else updateCounter("runtime-permissions", rtPending().length)
}
async function rtRefreshSide() {
  const token = viewToken,
    epoch = projectEpoch
  if (app.route !== "chat") return
  const r = await rtLoad()
  if (token !== viewToken || epoch !== projectEpoch || app.route !== "chat") return
  if (r.ok && !rtRenderWithheld(r.data)) renderRuntimeSide()
}
function rtMiniRow(label, value, extra, tone = "") {
  return (
    '<div class="mini-row"><span class="' +
    esc(tone) +
    '">' +
    esc(label) +
    "</span><span>" +
    value +
    (extra || "") +
    "</span></div>"
  )
}
function renderRuntimeSide() {
  const side = $("#rtSide")
  if (!side) return
  const d = runtimeSnap || {}
  const agents = (d.agents || []).filter(function (a) {
    return !a.is_master
  })
  const openTasks = (d.tasks || []).filter(function (t) {
    return ["queued", "active", "blocked"].includes(t.status)
  })
  const pending = rtPending()
  const usage = d.usage || {}
  const notes = (d.notifications || []).slice(0, 6)
  const levelClass = { info: "", success: "good", warning: "warn", error: "bad" }
  side.innerHTML =
    '<div class="panel-block"><h3>Agents</h3>' +
    (agents.length
      ? agents
          .slice(0, 8)
          .map(function (a) {
            return rtMiniRow(
              cleanDisplayLine(a.name) + " · " + cleanDisplayLine(a.role || "worker"),
              '<span class="pill">' + esc(rtAgentStatus(a)) + "</span>",
            )
          })
          .join("")
      : '<p class="muted">No workers deployed.</p>') +
    "</div>" +
    '<div class="panel-block"><h3>Open tasks</h3>' +
    (openTasks.length
      ? openTasks
          .slice(0, 8)
          .map(function (t) {
            return rtMiniRow(
              cleanDisplayLine(String(t.title || "").slice(0, 60)),
              '<span class="pill">' + esc(words(t.status)) + "</span>",
            )
          })
          .join("")
      : '<p class="muted">Nothing queued or active.</p>') +
    "</div>" +
    '<div class="panel-block"><h3>Pending permissions' +
    (pending.length ? " · " + pending.length : "") +
    "</h3>" +
    rtPolicyNotice(runtimeSnap?.permissions, true) +
    (pending.length
      ? pending
          .slice(0, 5)
          .map(function (req) {
            return rtPermissionCard(req, true)
          })
          .join("")
      : '<p class="muted">Nothing waiting.</p>') +
    "</div>" +
    '<div class="panel-block"><h3>Token usage</h3>' +
    rtMiniRow("Input", fmtInt(usage.input_tokens)) +
    rtMiniRow("Output", fmtInt(usage.output_tokens)) +
    rtMiniRow(
      "Cost",
      '<span class="' +
        (usage.cost === null || usage.cost === undefined ? "usage-null" : "") +
        '">' +
        fmtCost(usage.cost ?? null) +
        "</span>",
      usage.estimated === true ? '<span class="est-badge">estimated</span>' : "",
    ) +
    "</div>" +
    '<div class="panel-block"><h3>Notifications</h3>' +
    (notes.length
      ? notes
          .map(function (n) {
            return rtMiniRow(
              cleanDisplayLine(String(n.title || "").slice(0, 60)),
              '<span class="muted">' + esc(ago(n.at)) + "</span>",
              "",
              Object.hasOwn(levelClass, n.level) ? levelClass[n.level] : "",
            )
          })
          .join("")
      : '<p class="muted">No recent notifications.</p>') +
    "</div>"
  rtWirePermissionActions(side)
}

// ---- agents view ----
function rtAgentStatus(agent) {
  if (agent.control_pending === "stop") return "Stop pending"
  if (agent.control_pending === "restart") return "Restart pending"
  if (agent.command_exit_unconfirmed) return "Paused · Command exit unconfirmed"
  return words(agent.status)
}
async function runtimeAgentAction(agentId, action) {
  const r = await api("/api/runtime/agents", {
    method: "POST",
    body: JSON.stringify({ action: action, agent_id: agentId }),
  })
  toast(cleanDisplayLine(r.message || "Action failed."))
  await rtLoad()
  if (app.route === "runtime-agents") renderRuntimeAgents()
}
function rtNetworkSvg(snap) {
  const master = snap.master || { id: "master", name: "Master", status: "unknown" }
  const workers = (snap.agents || []).filter(function (a) {
    return !a.is_master
  })
  const cx = 150,
    cy = 115,
    radius = workers.length > 6 ? 92 : 80
  const edges = []
  const nodes = [
    '<circle class="net-node master" cx="' + cx + '" cy="' + cy + '" r="16"></circle>',
    '<text class="net-text" x="' +
      cx +
      '" y="' +
      (cy + 3) +
      '">' +
      esc(String(master.name || "Master").slice(0, 12)) +
      "</text>",
  ]
  for (let i = 0; i < workers.length && i < 14; i++) {
    const a = workers[i]
    const angle = (2 * Math.PI * i) / Math.max(workers.length, 1) - Math.PI / 2
    const x = Math.round(cx + radius * Math.cos(angle))
    const y = Math.round(cy + radius * Math.sin(angle))
    let count = 0
    for (const m of snap.messages || [])
      if ((m.from === a.id && m.to === master.id) || (m.from === master.id && m.to === a.id)) count++
    const lx = Math.round((cx + x) / 2)
    const ly = Math.round((cy + y) / 2)
    edges.push('<line class="net-edge" x1="' + cx + '" y1="' + cy + '" x2="' + x + '" y2="' + y + '"></line>')
    edges.push('<text class="net-label" x="' + lx + '" y="' + (ly - 3) + '">' + count + "</text>")
    nodes.push(
      '<circle class="net-node ' +
        rtStatusClass(a.status) +
        '" cx="' +
        x +
        '" cy="' +
        y +
        '" r="12"></circle><text class="net-text" x="' +
        x +
        '" y="' +
        (y + 24 > 224 ? y - 16 : y + 3 + 10) +
        '">' +
        esc(String(a.name || "").slice(0, 12)) +
        "</text>",
    )
  }
  return (
    '<svg class="rt-net" viewBox="0 0 300 230" role="img" aria-label="Agent network diagram">' +
    edges.join("") +
    nodes.join("") +
    "</svg>"
  )
}
async function renderRuntimeAgents() {
  const token = viewToken,
    epoch = projectEpoch
  runtimeLoop++
  const r = await rtLoad()
  if (token !== viewToken || epoch !== projectEpoch || app.route !== "runtime-agents") return
  if (!r.ok) {
    if (refreshQueued) return toast(r.message)
    $("#view").innerHTML = unavailable("Runtime agents", r)
    wireRecovery(renderRuntimeAgents)
    return
  }
  const d = r.data || {}
  if (rtRenderWithheld(d)) return
  if (!d.available || !d.configured) {
    const facts = rtFacts(d)
    const issue = rtDeploymentIssue(d)
    const start = facts.kind === "idle" && facts.configured && !facts.settingsUnavailable
    $("#view").innerHTML =
      '<div class="panel"><div class="empty"><strong>' +
      esc(d.available ? "No master yet" : rtStatusTitle[facts.kind] || "Runtime unavailable") +
      "</strong><p>" +
      esc(issue || "Review a worker before starting. You can also start the runtime from Chat.") +
      "</p>" +
      (!issue ? '<button class="primary" id="rtDeploy">' + icon("add") + " Deploy agent</button>" : "") +
      (start ? '<button id="rtGoChat">Open Chat</button>' : "") +
      '<button id="rtGoSettings">' +
      icon("settings") +
      " Open runtime settings</button></div></div>"
    $("#rtGoSettings").onclick = () => renderRoute("runtime-settings")
    if ($("#rtDeploy")) $("#rtDeploy").onclick = openRuntimeDeploy
    if ($("#rtGoChat")) $("#rtGoChat").onclick = () => renderRoute("chat")
    return
  }
  const agents = d.agents || []
  const masterId = (d.master && d.master.id) || "master"
  if (
    !runtimeSelectedAgent ||
    !agents.some(function (a) {
      return a.id === runtimeSelectedAgent
    })
  )
    runtimeSelectedAgent = masterId
  $("#view").innerHTML =
    '<div class="toolbar"><div><h2>Runtime agents</h2><p>' +
    esc(
      plural(
        agents.filter(function (a) {
          return !a.is_master
        }).length,
        "worker",
      ),
    ) +
    " · master " +
    esc(words((d.master && d.master.status) || "unknown")) +
    "</p></div><div>" +
    (d.settings_unavailable !== undefined
      ? '<button id="rtGoSettings">Check runtime settings</button>'
      : '<button id="rtDeploy">' + icon("add") + " Deploy agent</button>") +
    '<button id="rtStopAll" class="danger">Emergency stop</button></div></div>' +
    (d.settings_unavailable !== undefined
      ? '<p class="warn">Runtime settings cannot be read. Repair the settings file before deploying an agent.</p>'
      : "") +
    '<div class="rt-layout"><div><div class="panel">' +
    rtNetworkSvg(d) +
    '</div><div class="rt-agent-grid" style="margin-top:12px">' +
    agents
      .map(function (a) {
        return (
          '<button type="button" class="rt-agent-card' +
          (a.id === runtimeSelectedAgent ? " selected" : "") +
          '" data-agent-ref="' +
          esc(a.id) +
          '"><h3>' +
          esc(cleanDisplayLine(a.name)) +
          (a.is_master ? ' <span class="pill">master</span>' : "") +
          "</h3><p>" +
          esc(cleanDisplayLine(a.role || "worker")) +
          " · " +
          esc(rtAgentStatus(a)) +
          "</p><p>" +
          esc(cleanDisplayLine(a.model || "model unknown")) +
          " · " +
          fmtInt(a.usage && a.usage.input_tokens) +
          " in / " +
          fmtInt(a.usage && a.usage.output_tokens) +
          " out</p></button>"
        )
      })
      .join("") +
    "</div>" +
    rtReworkPanel(d) +
    "</div>" +
    '<div class="rt-inspector panel" id="rtInspector"><p class="muted">Loading inspector…</p></div></div>'
  if ($("#rtDeploy")) $("#rtDeploy").onclick = openRuntimeDeploy
  if ($("#rtGoSettings")) $("#rtGoSettings").onclick = () => renderRoute("runtime-settings")
  $("#rtStopAll").onclick = openRuntimeStop
  bindAll("[data-rework]", function (el) {
    if (!openRuntimeRework(el.dataset.rework))
      toast("This task can no longer be redone. Refresh to see the current state.")
  })
  bindAll("[data-agent-ref]", function (el) {
    runtimeSelectedAgent = el.dataset.agentRef
    qAll(".rt-agent-card").forEach(function (card) {
      card.classList.toggle("selected", card.dataset.agentRef === runtimeSelectedAgent)
    })
    rtRenderInspector()
  })
  rtRenderInspector()
}
async function rtRenderInspector() {
  const box = $("#rtInspector")
  if (!box) return
  const id = runtimeSelectedAgent
  const agent = ((runtimeSnap && runtimeSnap.agents) || []).find(function (a) {
    return a.id === id
  })
  const token = viewToken,
    epoch = projectEpoch
  if (!agent) {
    box.innerHTML = notice(
      "Agent unavailable",
      "It was removed or the runtime changed. Refresh to see the current roster.",
    )
    return
  }
  const tr = await api("/api/runtime/transcript?agent_id=" + encodeURIComponent(id) + "&limit=60")
  if (token !== viewToken || epoch !== projectEpoch || app.route !== "runtime-agents" || runtimeSelectedAgent !== id)
    return
  const pending = rtPending().filter(function (p) {
    return p.agent_id === id
  })
  const tasks = ((runtimeSnap && runtimeSnap.tasks) || []).filter(function (t) {
    return t.assignee === id && ["queued", "active", "blocked"].includes(t.status)
  })
  const usage = agent.usage || {}
  const limits = agent.limits || {}
  const line = (label, value) =>
    '<div class="mini-row" style="display:flex;justify-content:space-between;gap:8px;font-size:12.5px;padding:2px 0"><span class="muted">' +
    esc(label) +
    "</span><span>" +
    value +
    "</span></div>"
  const items = tr.ok && tr.data ? tr.data.items || [] : null
  box.innerHTML =
    "<h2>" +
    esc(cleanDisplayLine(agent.name)) +
    ' <span class="pill">' +
    esc(rtAgentStatus(agent)) +
    "</span></h2>" +
    (agent.status_detail
      ? '<p class="muted">' + esc(cleanDisplayLine(String(agent.status_detail).slice(0, 300))) + "</p>"
      : "") +
    line("Objective", esc(cleanDisplayLine(String(agent.objective || "—").slice(0, 300)))) +
    line(
      "Provider / model",
      esc(cleanDisplayLine(agent.provider || "default")) + " / " + esc(cleanDisplayLine(agent.model || "default")),
    ) +
    line(
      "Profile",
      esc(words(agent.permission_profile)) +
        " · " +
        esc(words(agent.execution_mode)) +
        " · " +
        esc(words(agent.communication)),
    ) +
    line(
      "Tokens",
      fmtInt(usage.input_tokens) +
        " / " +
        fmtInt(usage.output_tokens) +
        (usage.estimated ? ' <span class="est-badge">estimated</span>' : ""),
    ) +
    line("Cost", fmtCost(usage.cost ?? null)) +
    line(
      "Tools",
      fmtInt(usage.tool_calls) +
        " calls · " +
        fmtInt(usage.tool_failures) +
        " failures (limit " +
        (rtNum(limits.max_tool_calls) ?? "none") +
        ")",
    ) +
    line(
      "Runtime",
      fmtDur(usage.runtime_ms) +
        " (limit " +
        (rtNum(limits.max_runtime_ms) !== null ? fmtDur(limits.max_runtime_ms) : "none") +
        ")",
    ) +
    line(
      "Turns",
      fmtInt(usage.turns) +
        " · model calls " +
        fmtInt(usage.model_calls) +
        " · restarts " +
        fmtInt(agent.restart_count),
    ) +
    (tasks.length
      ? '<h3 style="margin-top:10px">Tasks</h3>' +
        tasks
          .slice(0, 6)
          .map(function (t) {
            return line(cleanDisplayLine(String(t.title || "").slice(0, 50)), esc(words(t.status)))
          })
          .join("")
      : "") +
    rtPolicyNotice(runtimeSnap?.permissions, true) +
    (pending.length
      ? '<h3 style="margin-top:10px">Waiting on permission</h3>' +
        pending
          .slice(0, 4)
          .map(function (req) {
            return rtPermissionCard(req, true)
          })
          .join("")
      : "") +
    '<h3 style="margin-top:12px">Recent history (read-only)</h3>' +
    (items === null
      ? '<p class="muted">' + esc(cleanDisplayLine(tr.message || "Transcript unavailable.")) + "</p>"
      : items.length
        ? '<div class="rt-lines">' +
          items
            .slice()
            .reverse()
            .slice(0, 30)
            .map(function (item) {
              const tag =
                item.kind === "assistant"
                  ? "assistant"
                  : item.kind === "tool_call"
                    ? "tool " + cleanDisplayLine(String(item.tool || ""))
                    : item.kind === "tool_result"
                      ? "result " + (item.ok === false ? "(failed)" : "")
                      : item.kind
              return (
                '<div class="line"><span class="who">' +
                esc(tag) +
                " · " +
                esc(ago(item.at)) +
                "</span><p>" +
                esc(String(item.text || "").slice(0, 1500)) +
                "</p></div>"
              )
            })
            .join("") +
          "</div>"
        : '<p class="muted">No recorded turns yet.</p>') +
    '<div class="detail-actions" style="margin-top:12px">' +
    '<button data-agent-action="pause"' +
    (agent.status === "paused" ? " disabled" : "") +
    ">Pause</button>" +
    '<button data-agent-action="resume"' +
    (agent.status === "paused" && !agent.control_pending ? "" : " disabled") +
    ">Resume</button>" +
    '<button data-agent-action="restart"' +
    (agent.control_pending || agent.command_exit_unconfirmed ? " disabled" : "") +
    ">Restart</button>" +
    (agent.is_master
      ? ""
      : '<button class="danger" data-agent-action="stop"' +
        (agent.control_pending === "stop" ? " disabled" : "") +
        ">Stop</button>") +
    "</div>"
  rtWirePermissionActions(box)
  bindAll("[data-agent-action]", function (el) {
    const action = el.dataset.agentAction
    if (action === "resume" && agent.command_exit_unconfirmed) {
      const epoch = projectEpoch
      const confirm = modal(
        "Resume after checking the workspace?",
        "<p>A command may still be running. Check the workspace for unfinished work before resuming this agent.</p>",
        "Resume agent",
        async function () {
          if (epoch !== projectEpoch) return
          await runtimeAgentAction(id, "resume")
          closeModal()
        },
      )
      confirm.form.querySelector("#modalCancel").focus()
      return
    }
    if (action === "stop") {
      const confirm = modal(
        "Stop this agent?",
        "<p>The agent is terminated and cannot resume its current turn. Its history stays for review.</p>",
        "Stop agent",
        async function () {
          await runtimeAgentAction(id, "stop")
          closeModal()
        },
      )
      confirm.form.querySelector("#modalCancel").focus()
      return
    }
    el.disabled = true
    runtimeAgentAction(id, action)
  })
}

// ---- redo failed, cancelled or rejected work ----
// The runtime decides what may be redone. This view sends one reviewed request, and it reports an assignment or a refusal only
// when the answer or the saved task proves it.
const RT_REWORK_NOTE = 4000
const rtSavedTask = (id) => {
  const found = ((runtimeSnap && runtimeSnap.tasks) || []).filter((t) => t && t.id === id)
  return found.length === 1 ? found[0] : null
}
const rtReworkOf = (id) => {
  const task = rtSavedTask(id)
  return task ? reworkView(task, runtimeSnap.agents) : null
}
function rtReworkPanel(d) {
  const views = (Array.isArray(d.tasks) ? d.tasks : [])
    .map((t) => reworkView(t, d.agents))
    .filter(Boolean)
    .reverse()
  if (!views.length) return ""
  const idle = !views[0].workers.length
  return (
    '<div class="panel" id="rtReworkPanel" style="margin-top:12px"><h2>Work to redo</h2><p class="muted">' +
    (idle
      ? "Deploy a worker before assigning any of this work again."
      : "Failed, cancelled or rejected tasks without a replacement, among the latest 500 the runtime reports.") +
    '</p><div class="rt-lines" data-scroll="rt-rework">' +
    views
      .map(function (view) {
        const title = cleanDisplayLine(view.title)
        return (
          '<div class="line"><span class="who">' +
          esc(view.state) +
          " · " +
          esc(view.id) +
          "</span><p>" +
          esc(title) +
          '</p><button type="button" class="small" id="rtRedo_' +
          esc(view.id) +
          '" data-rework="' +
          esc(view.id) +
          '" aria-label="' +
          esc("Rework: " + title) +
          '"' +
          (idle ? " disabled" : "") +
          ">Rework</button></div>"
        )
      })
      .join("") +
    "</div></div>"
  )
}
const rtWorkerLabel = (worker) =>
  [worker.name, worker.note, worker.role, words(worker.status), worker.id]
    .map(cleanDisplayLine)
    .filter(Boolean)
    .join(" · ")
const rtReworkEvidence = (view) =>
  view.evidence.length
    ? '<p class="field-label" style="margin-top:14px">Original task and earlier evidence · untrusted</p>' +
      '<div class="rt-lines" tabindex="0" role="region" aria-label="Original task and earlier evidence">' +
      view.evidence
        .map(
          (item) =>
            '<div class="line"><span class="who">' +
            esc(cleanDisplayLine(item.label)) +
            "</span><p>" +
            esc(cleanDisplayLine(item.text)) +
            "</p></div>",
        )
        .join("") +
      "</div>"
    : '<p class="muted">No earlier evidence was recorded.</p>'
const rtReworkEffects = (view) =>
  view.effects === "none"
    ? "The earlier work was stopped before it started."
    : view.effects
      ? "The earlier work was stopped. What it already did is not confirmed or undone."
      : ""
const rtReworkBox = (lines) => '<div class="review-box" tabindex="0">' + esc(lines.join("\n")) + "</div>"
// False when the runtime no longer reports this as work that can be redone. A draft keeps what the operator typed.
function openRuntimeRework(id, draft) {
  const view = rtReworkOf(id)
  if (!view || !view.workers.length) return false
  const revision = rtSavedTask(id).rework_revision
  if (typeof revision !== "string" || !/^rt1_[0-9a-f]{32}$/.test(revision)) return false
  const epoch = projectEpoch
  const effects = rtReworkEffects(view)
  const handle = modal(
    "Redo this task",
    '<div id="rtRework">' +
      rtReworkBox([cleanDisplayLine(view.title), view.state + " · " + view.id]) +
      rtReworkEvidence(view) +
      '<label class="field" style="display:block;margin-top:14px">Worker<select name="worker">' +
      view.workers
        .map((worker) => '<option value="' + esc(worker.id) + '">' + esc(rtWorkerLabel(worker)) + "</option>")
        .join("") +
      '</select></label><label class="field" style="display:block">What needs to change<textarea name="note" rows="5" required aria-describedby="rtReworkHelp"></textarea></label>' +
      '<p class="field-help" id="rtReworkHelp">Up to ' +
      RT_REWORK_NOTE.toLocaleString() +
      " characters. A longer note is refused, never shortened.</p>" +
      (effects
        ? '<p class="notice warning">' +
          esc(effects) +
          '</p><label class="check"><input type="checkbox" name="reviewed" required> I checked what the earlier work already did</label>'
        : "") +
      '</div><p class="form-error"></p>',
    "Review",
    function () {
      const fields = handle.form.elements
      const note = fields.note.value
      const worker = view.workers.find((w) => w.id === fields.worker.value)
      const refuse = (message, field) => {
        formError(message)
        return field
      }
      if (!worker) return refuse("Choose a worker.", fields.worker)
      if (!note.trim()) return refuse("Write what needs to change.", fields.note)
      if (note.length > RT_REWORK_NOTE)
        return refuse("The note is " + note.length + " characters. Shorten it to " + RT_REWORK_NOTE + ".", fields.note)
      if (view.effects && !fields.reviewed.checked)
        return refuse("Check what the earlier work already did, then tick the box.", fields.reviewed)
      // Built once. A retry sends exactly this again, so the runtime can recognise it by its operation ID.
      const payload = {
        action: "rework",
        task_id: view.id,
        expected_task: revision,
        agent_id: worker.id,
        note: note,
        operation_id: "gui_rework_" + requestId(),
      }
      if (view.effects) payload.confirm_stopped = true
      rtReviewRework({ view: view, worker: worker, payload: payload, epoch: epoch })
    },
  )
  if (draft) {
    const fields = handle.form.elements
    fields.note.value = draft.note
    if (view.workers.some((w) => w.id === draft.agent_id)) fields.worker.value = draft.agent_id
    handle.form.dataset.edited = "true"
  }
  return true
}
// The last look before sending or, after an answer that proves nothing, before sending the same request again.
function rtReviewRework(request, unclear) {
  const view = request.view,
    payload = request.payload
  const handle = modal(
    unclear ? "Rework not confirmed" : "Review rework",
    '<div id="rtRework">' +
      (unclear
        ? '<p class="notice warning" role="alert">The answer was lost or unclear, so a replacement may already exist. Retry sends the same request with the same operation ID and cannot assign the work twice. Closing sends nothing.</p><p class="muted" style="overflow-wrap:anywhere">' +
          esc(unclear) +
          "</p>"
        : "<p>This creates a new task. The earlier task and its evidence stay closed. Waiting tasks move to the new one only if they have not started. The new result needs an independent review. " +
          esc(rtReworkEffects(view)) +
          " Provider charges may apply.</p>") +
      rtReworkBox([
        "Task · " + cleanDisplayLine(view.title),
        "Task ID · " + view.id + " (" + view.state + ")",
        "Worker · " + rtWorkerLabel(request.worker),
        "Operation ID · " + payload.operation_id,
      ]) +
      '<p class="field-label" style="margin-top:14px">What needs to change</p>' +
      rtReworkBox([payload.note]) +
      rtReworkEvidence(view) +
      '</div><p class="form-error"></p>',
    unclear ? "Retry the same request" : "Assign rework",
    () => rtSendRework(request, !!unclear),
  )
  // Closing would lose the note or, after an unclear answer, the only request that is safe to repeat.
  handle.form.dataset.edited = "true"
  if (unclear) {
    // The first request may have been saved. The page behind must show what is true now, whatever the operator does next.
    if (app.route === "runtime-agents") renderRuntimeAgents()
    return
  }
  const back = document.createElement("button")
  back.type = "button"
  back.id = "rtReworkBack"
  back.textContent = "Back"
  back.onclick = () => {
    if (!openRuntimeRework(payload.task_id, payload))
      formError("This task can no longer be redone here. Nothing was sent. Copy your note if you still need it.")
  }
  $("#modalCancel").before(back)
}
function rtReworkResult(title, lines, note) {
  modal(
    title,
    '<div id="rtRework">' +
      rtReworkBox(lines) +
      (note ? '<p class="field-label" style="margin-top:14px">Your note</p>' + rtReworkBox([note]) : "") +
      "</div>",
    "",
    null,
  )
  if (app.route === "runtime-agents") renderRuntimeAgents()
}
async function rtSendRework(request, again) {
  const payload = request.payload
  const moved = () => request.epoch !== projectEpoch
  if (moved()) return
  // A retry skips this: if the first request was saved the task has changed, and the runtime repeats its recorded answer.
  if (!again) {
    const read = await rtLoad()
    if (moved()) return
    const known = read.ok && read.data && read.data.available === true
    const now = known ? rtReworkOf(payload.task_id) : null
    const issue = !known
      ? "The task could not be checked."
      : !now ||
          now.version !== request.view.version ||
          rtSavedTask(payload.task_id).rework_revision !== payload.expected_task
        ? "The task changed since this was prepared."
        : now.workers.some((w) => w.id === payload.agent_id)
          ? ""
          : "The chosen worker is no longer running."
    if (issue) return formError(issue + " Nothing was sent. Go back to review it again.")
  }
  const r = await api("/api/runtime/tasks", { method: "POST", body: JSON.stringify(payload) })
  if (moved())
    return toast(
      "The project changed while the rework was being assigned. Open the earlier project to check the result.",
    )
  const message = cleanDisplayLine(r.message || "")
  const made = reworkReceipt(payload.task_id, r)
  if (made)
    return rtReworkResult("Rework assigned", [
      "New task · " + made,
      "Earlier task · " + payload.task_id + " · closed, evidence kept",
      "Worker · " + rtWorkerLabel(request.worker),
      "The new result needs an independent review before waiting tasks can start.",
    ])
  // The error state is not evidence: the transports fill it in for lost answers too. Only a code the runtime sent, with no
  // outcome attached, is an answer. On a retry, a request that was never looked at says nothing about the first one.
  const answered = r.ok === false && r.outcome === undefined
  let refused =
    !again &&
    ((r.ok === false && r.outcome === "not_executed") ||
      (answered && ["permission_denied", "not_configured"].includes(r.code)))
  // The runtime uses one code for a refusal and an unexpected error, and the console can say "unavailable" after the work was
  // saved. The saved task tells them apart.
  if (
    answered &&
    (r.code === "execution_failed" || (!again && ["temporarily_unavailable", "stopping"].includes(r.code)))
  ) {
    const read = await rtLoad()
    if (moved()) return
    const saved = read.ok && read.data && read.data.available === true ? rtSavedTask(payload.task_id) : null
    const replacement = saved && saved.verification ? saved.verification.replaced_by : null
    if (replacement)
      return rtReworkResult(
        "Rework not confirmed",
        [
          message,
          "This task now has a replacement · " + cleanDisplayLine(String(replacement)),
          "Check its worker and instructions before doing anything else.",
        ],
        payload.note,
      )
    refused = !!saved
  }
  if (!refused) return rtReviewRework(request, message || "No usable answer arrived.")
  if (again) rtReviewRework(request)
  formError(message + " No work was assigned.")
}

// ---- deploy wizard ----
// What the form copies from a template. An entry that differs from the copy belongs to the operator.
const RT_DEPLOY_FILLED = ["role", "model", "reasoning_effort", "permission_profile", "communication", "execution_mode"]
const rtDeployFilled = (t) => ({
  role: t.role || "",
  model: t.model || "",
  reasoning_effort: t.reasoning_effort || "",
  permission_profile: t.permission_profile || "standard",
  communication: t.communication || "master_only",
  execution_mode: t.execution_mode || "autonomous",
  tools: t.tools,
})
// The operator's own entries, by field and by single tool. An earlier one stays theirs even when a template now agrees.
function rtDeployKept(values, filled, held) {
  const kept = new Map()
  const compare = (key, value, was) => {
    if (value !== was || held.get(key) === value) kept.set(key, value)
  }
  for (const key of RT_DEPLOY_FILLED) compare(key, values[key], filled[key])
  const tools = Array.from(held.keys()).filter((key) => key.startsWith("tool_"))
  for (const name of new Set([...values.tools, ...filled.tools, ...tools.map((key) => key.slice(5))]))
    compare("tool_" + name, values.tools.includes(name), filled.tools.includes(name))
  return kept
}
// The operator's entries over another template, or over the same one after it changed.
function rtDeployMerge(values, kept, next) {
  const merged = { ...values }
  for (const key of RT_DEPLOY_FILLED) merged[key] = kept.has(key) ? kept.get(key) : next[key]
  merged.tools = Array.from(new Set([...next.tools, ...values.tools])).filter((name) =>
    kept.has("tool_" + name) ? kept.get("tool_" + name) : next.tools.includes(name),
  )
  return merged
}
function rtDeployPayload(values, kept) {
  // Omission inherits the template and reporting tools. An empty list is a
  // deliberate text-only worker. Preserve that decision through a stale review.
  const selected = values.tools_mode === "listed" || Array.from(kept.keys()).some((key) => key.startsWith("tool_"))
  const limits = {}
  if (values.max_tokens) limits.max_tokens = Number(values.max_tokens)
  if (values.max_cost) limits.max_cost = Number(values.max_cost)
  if (values.max_tool_calls) limits.max_tool_calls = Number(values.max_tool_calls)
  if (values.max_runtime_min) limits.max_runtime_ms = Number(values.max_runtime_min) * 60000
  const payload = {
    action: "deploy",
    name: values.name.trim(),
    template: values.template,
    role: values.role,
    instructions: values.instructions,
    permission_profile: values.permission_profile || "standard",
    communication: values.communication || "master_only",
    execution_mode: values.execution_mode || "autonomous",
    ...(selected ? { tools: values.tools } : {}),
    ...(values.tools_mode === "listed" ? { tools_mode: "listed" } : {}),
  }
  if (values.provider) payload.provider = values.provider
  if (values.model) payload.model = values.model
  if (values.reasoning_effort) payload.reasoning_effort = values.reasoning_effort
  if (values.workspace === "isolated") payload.isolated = true
  if (Object.keys(limits).length) payload.limits = limits
  return payload
}
// Stored agents describe the last run. A new project can already have a configured master.
function rtDeploymentIssue(d) {
  if (rtWithheldRuntime(d)) return "Runtime details are withheld. Refresh before deploying."
  const facts = rtFacts(d)
  if (!facts.target) return "Choose a project before deploying an agent."
  if (facts.settingsUnavailable || !facts.revision) return "Refresh and check the runtime settings before deploying."
  if (d.emergency_stopped || d.project_stop) return "This project is stopped. Check its status before deploying."
  if (facts.kind !== "active" && facts.kind !== "idle")
    return rtStatusTitle[facts.kind] || "Check the runtime status before deploying."
  if (!facts.configured) return "Configure the master AI in runtime settings first."
  if (facts.kind === "idle" && (facts.waiting || facts.waitingUnknown))
    return rtWaitingText(facts) + " may run at startup. Open Chat and review Start native runtime before deploying."
  return ""
}
// One settings snapshot that a deployment can be based on, or the reason it cannot.
function rtDeployView(d) {
  const issue = rtDeploymentIssue(d)
  if (issue) return { issue }
  const available = d.templates || []
  if (!Array.isArray(available) || !available.length || available.some((t) => !t?.id || !Array.isArray(t.tools)))
    return { issue: "The runtime did not return complete template settings. Refresh before deploying." }
  const hidden = available.filter(
    (t) => rtHidden(t) || deploymentTextIssue(t, {}, null, null, showFormatting, rtMaskedDeployment),
  )
  const templates = available.filter((t) => !hidden.includes(t))
  if (!templates.length)
    return { issue: "All templates contain hidden text. Import an original in Runtime settings before deploying." }
  return {
    settings: d.settings || {},
    project: d.project,
    idle: d.available !== true,
    revision: d.settings_revision,
    templates: templates,
    hidden: hidden.map((t) => t.id),
    providers: ((d.settings && d.settings.providers) || []).map((p) => p.id),
  }
}
async function openRuntimeDeploy() {
  if (!hasProject()) return toast("Choose a project before deploying an agent.")
  const token = viewToken,
    epoch = projectEpoch
  const read = await rtLoad()
  if (epoch !== projectEpoch || token !== viewToken || $("#modalForm")) return
  if (!read.ok) return toast("The current settings could not be read. Refresh before deploying.")
  const view = rtDeployView(read.data)
  if (view.issue) return toast(view.issue)
  rtDeployForm(view, null, "")
}
// A draft is an earlier request of this project. It lives only in the open dialog.
function rtDeployForm(view, draft, note) {
  const templates = view.templates
  const epoch = projectEpoch
  const chosen = draft ? templates.find((t) => t.id === draft.values.template) : templates[0]
  let filled = draft ? draft.filled : rtDeployFilled(chosen)
  let held = draft ? draft.kept : new Map()
  const start = draft ? draft.values : { ...filled, workspace: "shared" }
  const lostProvider = start.provider && !view.providers.includes(start.provider) ? start.provider : ""
  const options = function (values, selected) {
    return values
      .map(function (v) {
        const value = Array.isArray(v) ? v[0] : v
        const label = Array.isArray(v) ? v[1] : v
        return (
          '<option value="' +
          esc(value) +
          '"' +
          (value === selected ? " selected" : "") +
          ">" +
          esc(label) +
          "</option>"
        )
      })
      .join("")
  }
  const toolChecks = function (tools) {
    const names = Array.from(new Set(rtToolNames.workspace.concat(filled.tools, tools)))
    return names
      .map(function (name) {
        return (
          '<label class="rt-tool-check"><input type="checkbox" name="tool_' +
          esc(name) +
          '"' +
          (tools.includes(name) ? " checked" : "") +
          "> " +
          esc(name) +
          "</label>"
        )
      })
      .join("")
  }
  const typed = (key) => ' value="' + esc(start[key] || "") + '"'
  const html =
    (note ? '<p class="notice warning" role="alert" style="margin:0 0 12px">' + esc(note) + "</p>" : "") +
    (view.hidden.length
      ? '<p class="field-help">Templates with hidden text are unavailable for review, including ' +
        esc(view.hidden.join(", ")) +
        ". Remove invisible formatting or rephrase text that resembles credentials, then import a complete copy in Runtime settings.</p>"
      : "") +
    '<div class="rt-form">' +
    '<label>Name<input type="text" name="name" required placeholder="e.g. refactor-bot"' +
    typed("name") +
    "></label>" +
    '<label>Template<select name="template" id="rtTpl" required>' +
    (chosen ? "" : '<option value="" selected>Choose a template</option>') +
    options(
      templates.map(function (t) {
        return [t.id, cleanDisplayLine(t.name) + (t.builtin ? " (built-in)" : "")]
      }),
      chosen ? chosen.id : "",
    ) +
    "</select></label>" +
    '<label>Role<input type="text" name="role"' +
    typed("role") +
    "></label>" +
    '<label>Provider<select name="provider"><option value="">Runtime default</option>' +
    (lostProvider ? options([[lostProvider, lostProvider + " (not available)"]], lostProvider) : "") +
    options(view.providers, start.provider || "") +
    "</select></label>" +
    '<label>Model<input type="text" name="model"' +
    typed("model") +
    "></label>" +
    '<label>Reasoning effort<select name="reasoning_effort">' +
    options(
      [
        ["", "inherit"],
        ["low", "low"],
        ["medium", "medium"],
        ["high", "high"],
      ],
      start.reasoning_effort,
    ) +
    "</select></label>" +
    "</div>" +
    '<p class="field-help" id="rtDeployKept" role="status"></p>' +
    '<label style="display:block;margin-top:10px">Template instructions<textarea id="rtTemplateInstructions" rows="4" readonly>' +
    esc((chosen && chosen.instructions) || "") +
    '</textarea></label><label style="display:block;margin-top:10px">Additional instructions<textarea name="instructions" rows="3" placeholder="Optional. Appended to the selected template.">' +
    esc(start.instructions || "") +
    '</textarea><span class="field-help" id="rtAddedCount"></span></label>' +
    '<div class="rt-form" style="margin-top:10px">' +
    '<label>Workspace<select name="workspace">' +
    options(
      [
        ["shared", "Shared project"],
        ["isolated", "Isolated copy"],
      ],
      start.workspace,
    ) +
    "</select></label>" +
    "</div>" +
    '<p style="margin:10px 0 4px"><strong>Workspace tools</strong> <span class="muted">(from the selected template)</span></p>' +
    '<div class="rt-checks" id="rtToolChecks">' +
    toolChecks(start.tools) +
    "</div>" +
    '<label class="check"><input type="checkbox" name="tools_mode" value="listed"' +
    (start.tools_mode === "listed" ? " checked" : "") +
    '> Grant only the selected tools</label><p class="field-help">Template defaults include reporting, memory and communication tools. For text only, clear the tools and check this box. Review the full list before deploying.</p>' +
    '<div class="rt-form" style="margin-top:10px">' +
    '<label>Permission profile<select name="permission_profile">' +
    options(["read_only", "standard", "trusted", "supervised"], start.permission_profile) +
    "</select></label>" +
    '<label>Communication<select name="communication">' +
    options(
      [
        ["master_only", "Master only"],
        ["team", "Whole team"],
        ["none", "None"],
      ],
      start.communication,
    ) +
    "</select></label>" +
    "</div>" +
    '<div class="rt-form" style="margin-top:10px">' +
    '<label>Max tokens<input type="number" name="max_tokens"' +
    rtRange("max_tokens") +
    typed("max_tokens") +
    ' placeholder="template"></label>' +
    '<label>Max cost (USD)<input type="number" name="max_cost"' +
    rtRange("max_cost") +
    typed("max_cost") +
    ' placeholder="template"></label>' +
    '<label>Max tool calls<input type="number" name="max_tool_calls"' +
    rtRange("max_tool_calls") +
    typed("max_tool_calls") +
    ' placeholder="template"></label>' +
    '<label>Max runtime minutes<input type="number" name="max_runtime_min"' +
    rtRange("max_runtime_ms", 60000) +
    typed("max_runtime_min") +
    ' placeholder="template" title="Minimum 1 second. For 30 seconds, enter 0.5."></label>' +
    "</div>" +
    '<div class="rt-form" style="margin-top:10px">' +
    '<label>Execution mode<select name="execution_mode">' +
    options(["autonomous", "supervised"], start.execution_mode) +
    "</select></label>" +
    '</div><p class="form-error"></p>'
  const read = function (fd) {
    const values = { tools: [] }
    for (const [key, value] of fd.entries())
      if (!key.startsWith("tool_")) values[key] = String(value)
      else if (value === "on") values.tools.push(key.slice(5))
    return values
  }
  const handle = modal("Deploy a runtime agent", html, "Review", async function (fd) {
    if (epoch !== projectEpoch) return
    const values = read(fd)
    if (!values.name.trim()) return formError("Give the agent a name.")
    for (const [key, limit] of Object.entries(rtWorkerTextLimits)) {
      if (values[key]?.length > limit) {
        formError(words(key) + " exceeds " + limit + " UTF-16 units. Shorten the entry. Nothing was sent.")
        return form.elements[key]
      }
    }
    const kept = rtDeployKept(values, filled, held)
    const payload = rtDeployPayload(values, kept)
    if (!templates.some((t) => t.id === payload.template) || rtHidden(payload))
      return formError(
        "The deployment includes hidden text. Choose a visible template and enter your additions without redaction markers.",
      )
    if (values.provider && !view.providers.includes(values.provider)) {
      formError("Provider " + cleanDisplayLine(values.provider) + " is not available. Choose another one.")
      return form.elements.provider
    }
    const issue = rtDeployTextIssue(view, payload)
    if (issue) return formError(issue)
    rtReviewDeploy({
      view: view,
      epoch: epoch,
      values: values,
      filled: filled,
      kept: kept,
      payload: payload,
      // After a refusal every later review of these entries still shows what moved and asks for a new decision.
      refused: draft ? draft.refused : null,
      edited: !!(draft && draft.refused),
    })
  })
  const form = handle.form
  const countAdded = () => {
    const size = form.elements.instructions.value.length
    const over = size > rtWorkerTextLimits.instructions
    const label = form.querySelector("#rtAddedCount")
    label.textContent =
      size + " / " + rtWorkerTextLimits.instructions + " UTF-16 units" + (over ? " · Shorten before review" : "")
    form.elements.instructions.setAttribute("aria-invalid", String(over))
    form.elements.instructions.setAttribute("aria-describedby", "rtAddedCount")
  }
  form.elements.instructions.addEventListener("input", countAdded)
  countAdded()
  form.elements.template.onchange = function () {
    const pick = templates.find((t) => t.id === form.elements.template.value)
    if (!pick) return
    const values = read(new FormData(form))
    held = rtDeployKept(values, filled, held)
    filled = rtDeployFilled(pick)
    const merged = rtDeployMerge(values, held, filled)
    for (const key of RT_DEPLOY_FILLED) form.elements[key].value = merged[key]
    $("#rtTemplateInstructions").value = pick.instructions || ""
    $("#rtToolChecks").innerHTML = toolChecks(merged.tools)
    const kept = Array.from(new Set(Array.from(held.keys()).map((key) => (key.startsWith("tool_") ? "tools" : key))))
    $("#rtDeployKept").textContent = kept.length ? "Your own choices stay: " + kept.map(words).join(", ") + "." : ""
  }
  if (draft) form.dataset.edited = "true"
  if (!chosen) form.elements.template.focus()
  else if (lostProvider) form.elements.provider.focus()
}
const rtMaskedDeployment = (value) => rtHidden(cleanDisplayText(value, true))
function rtDeployTarget(view, payload) {
  const template = view.templates.find((t) => t.id === payload.template) || {}
  const providers = view.settings.providers || []
  const plan = deploymentDefaults(
    payload,
    template,
    view.settings.master || {},
    providers,
    view.settings.defaults?.worker_limits,
  )
  return { template, plan, provider: providers.find((p) => p.id === plan.provider) || {} }
}
function rtDeployTextIssue(view, payload) {
  const { template, plan, provider } = rtDeployTarget(view, payload)
  if (rtHidden(plan.provider)) return "Cannot show the provider. Check Runtime settings."
  const destination = provider.id
    ? { address: provider.base_url, source: provider.credential?.source, validate: rtProviderAddress }
    : null
  return deploymentTextIssue(template, payload, plan.model, destination, showFormatting, rtMaskedDeployment)
}
// What the runtime resolves for this request: each value with where it comes from.
function rtDeployFacts(view, payload) {
  const { template, plan, provider } = rtDeployTarget(view, payload)
  const facts = new Map()
  const add = (label, text, from) => facts.set(label, { text: cleanDisplayLine(String(text)), from: from || "" })
  const from = { request: "your choice", template: "template", master: "runtime default", provider: "provider default" }
  add("Name", payload.name)
  add("Template", (template.name || payload.template) + " · " + payload.template)
  add("Role", payload.role || template.role || "Not set")
  add("Provider", plan.provider || "Not set", plan.provider && from[plan.providerSource])
  add("Provider address", provider.base_url || "Not available")
  add(
    "Model",
    plan.model || "Not set",
    plan.model && (plan.model === template.model ? "template" : from[plan.modelSource]),
  )
  add("Reasoning effort", payload.reasoning_effort || template.reasoning_effort || "Not set")
  add("Workspace", payload.isolated ? "Isolated copy" : "Shared project")
  add("Permission profile", words(payload.permission_profile))
  add("Communication", words(payload.communication))
  add("Execution mode", words(payload.execution_mode))
  const grant = rtToolGrant(rtToolNames, {
    tools: payload.tools ?? template.tools,
    ...(payload.tools === undefined ? { exact: false } : { mode: payload.tools_mode }),
    communication: payload.communication,
  })
  add("Workspace tools", grant.workspace.join(", ") || "None")
  add(
    "Reporting, memory and messages",
    (grant.baseline.join(", ") || "None") +
      (grant.baseline.includes("report_task") ? "" : ". This worker cannot submit a task report."),
  )
  const sources = { request: "your limit", template: "template", defaults: "worker default" }
  const precise = (value) => (Number.isInteger(value) ? fmtInt(value) : String(value))
  const duration = (ms) => (ms % 1000 || (ms >= 3600000 && ms % 60000) ? precise(ms) + " ms" : fmtDur(ms))
  for (const key of RT_WORKER_KEYS) {
    const value = plan.limits[key]
    const unset = value === null ? "No limit" : "Not reported"
    add(
      key === "max_cost"
        ? "Max cost (USD)"
        : key === "max_runtime_ms"
          ? "Max runtime"
          : words(key).replace("max", "Max"),
      typeof value !== "number"
        ? unset
        : key === "max_runtime_ms"
          ? duration(value)
          : key === "max_cost"
            ? value
            : precise(value),
      typeof value === "number" ? sources[plan.sources[key]] : "",
    )
  }
  const notice = workerBudgetNotice(
    plan.limits.max_cost,
    typeof plan.model === "string" && !!rtCompletePrice(provider, plan.model),
  )
  if (notice) add("Cost warning", notice)
  return facts
}
const rtDeployBox = (text) => '<div class="rt-template-preview" tabindex="0">' + esc(text) + "</div>"
// What moved since the refused review, from the values each of the two requests would deploy.
function rtDeployChanges(before, request) {
  const was = rtDeployFacts(before.view, before.payload)
  const now = rtDeployFacts(request.view, request.payload)
  const rows = []
  for (const label of new Set([...now.keys(), ...was.keys()])) {
    // A warning can appear or clear when the price, model or limit changes.
    const old = was.get(label)?.text ?? "None"
    const next = now.get(label)?.text ?? "None"
    if (old !== next) rows.push([label, old, next])
  }
  // The template moved under a choice of the operator's. The choice is still what will be sent.
  for (const key of RT_DEPLOY_FILLED)
    if (request.kept.has(key) && before.filled[key] !== request.filled[key])
      rows.push([
        "Template " + words(key),
        words(before.filled[key] || "not set"),
        words(request.filled[key] || "not set") + ". Your choice stays: " + words(request.kept.get(key) || "inherit"),
      ])
  const provider = (r) => {
    const id = rtDeployFacts(r.view, r.payload).get("Provider").text
    return (r.view.settings.providers || []).find((p) => p.id === id) || {}
  }
  const [from, to] = [provider(before), provider(request)]
  const differs = (a, b) => (key) => JSON.stringify(a[key]) !== JSON.stringify(b[key])
  const details = Object.keys({ ...from, ...to }).filter((key) => key !== "base_url" && differs(from, to)(key))
  if (from.id === to.id && details.length)
    rows.push(["Provider " + to.id, "", "Other connection settings changed: " + details.map(words).join(", ")])
  const text = (r) => (r.view.templates.find((t) => t.id === r.payload.template) || {}).instructions || ""
  const instructions = text(before) !== text(request)
  const [a, b] = [before.view.settings, request.view.settings]
  const names = { runtime: "runtime limits", defaults: "worker defaults", master: "master AI", ui: "interface" }
  const areas = Object.keys({ ...a, ...b })
    .filter(differs(a, b))
    .map((key) => names[key] || key)
  return (
    '<div id="rtDeployChanges"><strong>Changed since the refused review</strong>' +
    (request.edited ? '<p class="field-help">This includes your own edits after it.</p>' : "") +
    (rows.length
      ? '<dl class="rt-facts">' +
        rows
          .map(
            ([label, old, next]) =>
              "<dt>" +
              esc(label) +
              "</dt><dd>" +
              (old ? "<del>" + esc(old) + '</del> <span aria-hidden="true">→</span> ' : "") +
              "<ins>" +
              esc(next) +
              "</ins></dd>",
          )
          .join("") +
        "</dl>"
      : "") +
    (instructions
      ? '<p>The template instructions changed. The current text is below.</p><details style="margin-bottom:12px"><summary>Earlier template instructions</summary>' +
        rtDeployBox(text(before)) +
        "</details>"
      : "") +
    (rows.length || instructions
      ? ""
      : "<p>Nothing shown in this review changed." +
        (areas.length ? " Other settings did: " + esc(areas.map(words).join(", ")) + "." : "") +
        "</p>") +
    "</div>"
  )
}
// The last look before sending. After a refusal the settings moved, so this review needs its own decision.
function rtReviewDeploy(request) {
  const payload = request.payload
  const before = request.refused
  const template = request.view.templates.find((t) => t.id === payload.template)
  const handle = modal(
    "Review deployment",
    (before
      ? '<p class="notice warning" id="rtDeployStale" role="alert" tabindex="-1" style="margin:0 0 12px">The runtime settings changed, so nothing was deployed. Your entries are kept. Check the current settings before you deploy.</p>' +
        rtDeployChanges(before, request)
      : "<p>Check the template instructions and your changes before deploying.</p>") +
      '<p class="notice">Project · ' +
      esc(cleanDisplayLine(request.view.project)) +
      "<br>" +
      esc(deploymentEffect(request.view.idle)) +
      "</p>" +
      "<strong>Template instructions</strong>" +
      rtDeployBox(template.instructions || "None") +
      "<strong>Your additional instructions</strong>" +
      rtDeployBox(payload.instructions.trim() ? payload.instructions : "None") +
      '<strong>Settings and limits</strong><dl class="rt-facts" id="rtDeployFacts">' +
      Array.from(rtDeployFacts(request.view, payload))
        .map(
          ([label, fact]) =>
            "<dt>" +
            esc(label) +
            "</dt><dd>" +
            esc(fact.text) +
            (fact.from ? ' <span class="muted">(' + esc(fact.from) + ")</span>" : "") +
            "</dd>",
        )
        .join("") +
      "</dl><strong>Deployment request</strong>" +
      '<div class="review-box rt-request" tabindex="0">' +
      esc(JSON.stringify(payload, null, 2)) +
      "</div>" +
      (before
        ? '<label class="check"><input type="checkbox" name="reviewed" required> I checked the current settings for this deployment</label>'
        : "") +
      '<p class="form-error"></p>',
    "Deploy",
    () => (request.stale ? rtRecoverDeploy(request, handle) : rtSendDeploy(request, handle)),
  )
  handle.form.dataset.edited = "true"
  const back = document.createElement("button")
  back.type = "button"
  back.id = "rtDeployBack"
  back.textContent = "Back"
  back.onclick = () => {
    if (request.epoch === projectEpoch) rtDeployForm(request.view, request, "")
  }
  $("#modalCancel").before(back)
  if (before) $("#rtDeployStale").focus()
}
async function rtSendDeploy(request, handle) {
  const moved = () => request.epoch !== projectEpoch
  if (moved()) return
  let r
  try {
    r = await api("/api/runtime/agents", {
      method: "POST",
      body: JSON.stringify({ ...request.payload, expected_revision: request.view.revision }),
    })
  } catch {
    r = { ok: false, outcome: "uncertain", message: "The answer was lost." }
  }
  if (moved())
    return toast(
      "The project changed during the deployment. Open the earlier project to check whether it was deployed.",
    )
  const outcome = deploymentOutcome(request.payload, r)
  const message = cleanDisplayLine(r?.message || "")
  const open = handle.form.isConnected
  const redraw = async () => {
    await rtLoad()
    if (!moved() && app.route === "runtime-agents") renderRuntimeAgents()
  }
  if (outcome === "deployed") {
    if (open) closeModal()
    toast(message || "Agent deployed.")
    return redraw()
  }
  if (outcome === "uncertain") {
    // The worker may exist already. This request cannot be sent again from here.
    if (!open) return toast("Deployment unconfirmed. Check Runtime agents before trying again.")
    handle.form.dataset.requiresRefresh = "true"
    formError(
      "Deployment unconfirmed. The agent may already be deployed. Close this and check Runtime agents before trying again.",
    )
    return redraw()
  }
  if (!open) return toast(message || "The deployment failed.")
  if (outcome === "changed") return rtRecoverDeploy(request, handle)
  formError(message || "The deployment failed.")
}
// The runtime refused an outdated review. Read the settings again and show them. This never sends the request.
async function rtRecoverDeploy(request, handle) {
  const read = await rtLoad()
  if (request.epoch !== projectEpoch || !handle.form.isConnected) return
  const view = read.ok ? rtDeployView(read.data) : { issue: "The current settings could not be read." }
  if (view.issue) {
    request.stale = true
    handle.form.querySelector('[type="submit"]').textContent = "Check settings again"
    // Going back from here would lead to a first review of settings that are known to be outdated.
    $("#rtDeployBack")?.remove()
    return formError("The runtime settings changed, so nothing was deployed. Your entries are kept. " + view.issue)
  }
  const template = view.templates.find((t) => t.id === request.values.template)
  const lost = []
  if (!template)
    lost.push(
      "Template " +
        request.values.template +
        (view.hidden.includes(request.values.template) ? " now contains hidden text." : " is no longer available."),
    )
  if (request.values.provider && !view.providers.includes(request.values.provider))
    lost.push("Provider " + request.values.provider + " is no longer available.")
  const filled = template ? rtDeployFilled(template) : request.filled
  const values = template ? rtDeployMerge(request.values, request.kept, filled) : request.values
  const next = {
    ...request,
    view: view,
    values: values,
    filled: filled,
    payload: rtDeployPayload(values, request.kept),
    refused: { ...request, refused: null },
    edited: false,
    stale: false,
  }
  const issue = rtDeployTextIssue(view, next.payload)
  if (lost.length || issue || rtHidden(next.payload))
    return rtDeployForm(
      view,
      next,
      "The runtime settings changed, so nothing was deployed. Your entries are kept. " +
        cleanDisplayLine(lost.join(" ") || issue || "The request now contains hidden text.") +
        " Choose a replacement and review again.",
    )
  rtReviewDeploy(next)
}

// ---- runtime settings view ----
// A form keeps the settings revision it was opened at, and the stored values it started from, until it is saved or
// discarded (OC21-A15-C). Nothing re-bases a draft behind the operator: a stale draft is refused by the coordinator and
// compared, never silently sent against a newer revision. Only the fields the operator changed are sent.
const rtDrafts = new Map()
projectResets.add(() => rtDrafts.clear())
let rtShown = { revision: "", epoch: 0 }
const RT_LIMIT_KEYS = [
  "max_agents",
  "max_concurrent_turns",
  "max_deploy_depth",
  "max_message_hops",
  "max_messages_per_turn",
]
const RT_WORKER_KEYS = ["max_tokens", "max_cost", "max_tool_calls", "max_runtime_ms", "max_steps_per_turn"]
const RT_FIELD_FORMS = ["rtMasterForm", "rtMasterPromptForm", "rtDefaultsForm", "rtLimitsForm", "rtUiForm"]
const RT_WHOLE_FORMS = ["rtProviderForm", "rtTemplateImportForm"]
const rtLabel = (name) => name.replace("worker_limits.", "").replace(/_/g, " ")
function rtStoredValues(id, settings) {
  const s = settings || {}
  const m = s.master || {}
  const df = s.defaults || {}
  const wl = df.worker_limits || {}
  const lim = s.runtime || {}
  const ui = s.ui || {}
  if (id === "rtMasterForm")
    return { provider: m.provider || null, model: m.model || null, reasoning_effort: m.reasoning_effort || null }
  if (id === "rtMasterPromptForm") return { instructions: m.instructions || "" }
  if (id === "rtDefaultsForm") {
    const out = {
      permission_profile: df.permission_profile || "standard",
      communication: df.communication || "master_only",
      execution_mode: df.execution_mode || "autonomous",
      context_window: rtNum(df.context_window),
    }
    for (const k of RT_WORKER_KEYS) out["worker_limits." + k] = rtNum(wl[k])
    return out
  }
  if (id === "rtLimitsForm") {
    const out = {}
    for (const k of RT_LIMIT_KEYS) out[k] = rtNum(lim[k])
    return out
  }
  if (id === "rtUiForm")
    return {
      theme: ui.theme || "system",
      side_panel: ui.side_panel !== false,
      show_reasoning: ui.show_reasoning === true,
    }
  return null
}
// The values a form shows now, in the same shape as the stored ones.
function rtFormValues(id) {
  const form = document.getElementById(id)
  if (!form) return null
  const fd = new FormData(form)
  const text = (k) => String(fd.get(k) || "")
  const num = (k) => (fd.get(k) ? Number(fd.get(k)) : null)
  if (id === "rtMasterForm")
    return {
      provider: text("provider") || null,
      model: text("model") || null,
      reasoning_effort: text("reasoning_effort") || null,
    }
  if (id === "rtMasterPromptForm") return { instructions: text("instructions") }
  if (id === "rtDefaultsForm") {
    const out = {
      permission_profile: text("permission_profile"),
      communication: text("communication"),
      execution_mode: text("execution_mode"),
      context_window: num("context_window"),
    }
    for (const k of RT_WORKER_KEYS) out["worker_limits." + k] = num(k)
    return out
  }
  if (id === "rtLimitsForm") {
    const out = {}
    for (const k of RT_LIMIT_KEYS) out[k] = num(k)
    return out
  }
  if (id === "rtUiForm")
    return {
      theme: text("theme") || "system",
      side_panel: text("side_panel") === "true",
      show_reasoning: text("show_reasoning") === "true",
    }
  return null
}
const rtSame = (a, b) => JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b)
// What the operator changed, and only that. A number that was cleared is not a change this form can make.
// The operator's intent: only fields the operator edited, and only where they now differ from what the form started with. A
// field that merely shows a newer stored value (a redraw after another client's save) is not an edit and is never sent.
function rtChanged(draft, mine) {
  const out = {}
  for (const key of Object.keys(mine))
    if (
      draft.touched.has(key) &&
      !rtSame(draft.base[key], mine[key]) &&
      !(mine[key] === null && typeof draft.base[key] === "number")
    )
      out[key] = mine[key]
  return out
}
// The value key a control edits (the defaults form keeps its worker limits under one prefix).
const rtKeyOf = (id, name) =>
  id === "rtDefaultsForm" && RT_WORKER_KEYS.includes(name) ? "worker_limits." + name : name
function rtWatch(id) {
  const form = document.getElementById(id)
  if (!form) return
  const note = (event) => {
    const draft = rtDrafts.get(id)
    if (draft && event.target && event.target.name) draft.touched.add(rtKeyOf(id, event.target.name))
  }
  form.addEventListener("input", note)
  form.addEventListener("change", note)
}
function rtSetField(id, key, value) {
  const form = document.getElementById(id)
  const name = key.startsWith("worker_limits.") ? key.slice(14) : key
  const el = form && form.elements.namedItem(name)
  if (!el || el instanceof RadioNodeList) return
  el.value = value === null || value === undefined ? "" : String(value)
}
function rtPayload(id, values) {
  if (!Object.keys(values).length) return null
  if (id === "rtMasterForm" || id === "rtMasterPromptForm") return { master: values }
  if (id === "rtLimitsForm") return { runtime: values }
  if (id === "rtUiForm") return { ui: values }
  if (id === "rtDefaultsForm") {
    const top = {}
    const limits = {}
    for (const key of Object.keys(values))
      if (key.startsWith("worker_limits.")) limits[key.slice(14)] = values[key]
      else top[key] = values[key]
    if (Object.keys(limits).length) top.worker_limits = limits
    return { defaults: top }
  }
  return null
}
const rtShow = (value) =>
  value === null || value === undefined || value === "" ? "—" : cleanDisplayLine(String(value)).slice(0, 160)
// What a whole-record form would send right now, or why it cannot be sent. The comparison, a reload after an unknown
// outcome and the save itself all read the form the same way, so what is reviewed is what is sent.
function rtWholeEntry(id) {
  const form = document.getElementById(id)
  if (!form) return null
  if (id === "rtProviderForm" && rtUnbindProvider(form))
    return { error: "Connection changed. Check the credential source and review again." }
  const fd = new FormData(form)
  if (id === "rtProviderForm") {
    const credName = String(fd.get("credential") || "").trim()
    const source = fd.get("credential_source")
    if (!["", "env", "store"].includes(source)) return { error: "Select a credential source." }
    if (source && !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(credName))
      return { error: "Enter a name beginning with a letter or underscore. Use only letters, digits and underscores." }
    const provider = {
      id: String(fd.get("id") || "").trim(),
      kind: String(fd.get("kind") || "openai-compatible"),
      base_url: String(fd.get("base_url") || "").trim(),
      credential: source ? { source, name: credName } : { source: "none" },
    }
    if (fd.get("default_model")) provider.default_model = String(fd.get("default_model")).trim()
    if (fd.get("timeout_ms")) provider.timeout_ms = Number(fd.get("timeout_ms"))
    if (!provider.id || !provider.base_url) return { error: "A provider ID and base URL are required." }
    const address = rtProviderAddress(provider.base_url, !!source)
    if (typeof address === "string") return { error: address }
    return { payload: { provider: provider } }
  }
  if (id === "rtTemplateImportForm") {
    let parsed
    try {
      parsed = JSON.parse(String(fd.get("templates") || ""))
    } catch {
      return { error: "The import text is not valid JSON." }
    }
    if (!Array.isArray(parsed)) return { error: "Import a JSON array of templates." }
    if (!parsed.length) return { error: "There are no templates to import." }
    return { payload: { import_templates: parsed } }
  }
  return null
}
// Whether what is stored already holds every value an entry would write (the write landed, or someone made the same one).
function rtCovers(stored, mine) {
  if (Array.isArray(mine) || Array.isArray(stored) || typeof mine !== "object" || mine === null)
    return JSON.stringify(stored === undefined ? null : stored) === JSON.stringify(mine === undefined ? null : mine)
  if (typeof stored !== "object" || stored === null) return false
  return Object.keys(mine).every((key) => rtCovers(stored[key], mine[key]))
}
function rtOpenDrafts(settings, revision, edits) {
  const dirty = (id) => Array.from(edits.keys()).some((key) => key.startsWith(id + "/"))
  for (const id of RT_FIELD_FORMS.concat(RT_WHOLE_FORMS)) {
    const kept = rtDrafts.get(id)
    // A form with unsaved edits keeps the revision and the values it was opened with; every other form starts afresh.
    if (kept && kept.epoch === projectEpoch && !kept.settling && (kept.sending || dirty(id))) {
      if (kept.revision !== revision) rtMarkStale(id)
      rtWatch(id)
      continue
    }
    rtDrafts.set(id, {
      revision: revision,
      epoch: projectEpoch,
      base: rtStoredValues(id, settings),
      touched: new Set(),
      sending: false,
      blocked: false,
    })
    rtWatch(id)
  }
  rtShown = { revision: revision, epoch: projectEpoch }
}
function rtKeepNewer(keep, current) {
  const draft = rtDrafts.get(keep.id)
  if (!draft) return
  draft.revision = keep.revision
  if (!keep.whole) {
    for (const key of keep.names) {
      rtSetField(keep.id, key, keep.typed[key])
      draft.base[key] = keep.sent[key]
      draft.touched.add(key)
    }
  }
  if (keep.revision !== current) rtMarkStale(keep.id)
}
function rtMarkStale(id) {
  const form = document.getElementById(id)
  if (!form || form.querySelector(".rt-stale")) return
  const note = document.createElement("p")
  note.className = "field-help rt-stale"
  note.setAttribute("role", "status")
  note.textContent =
    "The settings changed since you started this edit. Saving will show a comparison first; nothing is sent against a newer revision."
  form.append(note)
}
function rtBusy(id, on) {
  const form = document.getElementById(id)
  if (!form) return
  for (const el of form.querySelectorAll('button[type="submit"]')) el.disabled = on
  if (on) form.setAttribute("aria-busy", "true")
  else form.removeAttribute("aria-busy")
}
const rtUnknownText =
  "The outcome of the last save is not known. Nothing was sent again. Reload the settings and compare before saving."
// One save of one form: the revision it was opened at, only its changed fields, one request, never repeated by itself.
async function rtSubmitForm(id, label) {
  const draft = rtDrafts.get(id)
  if (!draft || draft.epoch !== projectEpoch) return toast("Refresh the settings before saving.")
  if (!draft.revision) return toast("The settings revision is not known. Refresh before saving.")
  if (draft.sending) return
  if (draft.blocked) return rtReload(id)
  let payload
  const mine = RT_FIELD_FORMS.includes(id) ? rtFormValues(id) : null
  if (mine) {
    const changed = rtChanged(draft, mine)
    payload = rtPayload(id, changed)
    if (!payload) return toast("Nothing changed.")
  } else {
    const entry = rtWholeEntry(id)
    if (!entry || entry.error) return toast((entry && entry.error) || "Nothing to save.")
    payload = entry.payload
  }
  if (!payload) return
  if (rtHidden(payload))
    return toast("This edit includes hidden text. Enter the original values without redaction markers.")
  if (
    id === "rtProviderForm" &&
    runtimeSnap?.settings_revision === draft.revision &&
    rtProviderSaved(payload.provider.id)
  )
    return rtReviewWhole(id, draft, payload, runtimeSnap, draft.revision, true)
  draft.sending = true
  rtBusy(id, true)
  const epoch = projectEpoch
  const r = await api("/api/runtime/settings", {
    method: "POST",
    body: JSON.stringify(Object.assign({ expected_revision: draft.revision }, payload)),
  })
  // An answer for another project belongs to none of this page.
  if (epoch !== projectEpoch) return r
  if (!r.ok) {
    draft.sending = false
    rtBusy(id, false)
  } else draft.settling = true // sending stays on until the view is replaced, so this form cannot be sent twice meanwhile
  return rtOutcome(id, label, draft, mine, payload, r)
}
async function rtOutcome(id, label, draft, mine, payload, r) {
  // A receipt belongs to the draft that sent it. If the settings were reloaded since, a newer draft of this form is
  // not touched: nothing here consumes, compares or blocks it.
  const own = rtDrafts.get(id) === draft
  if (r.ok) {
    toast(cleanDisplayLine(r.message || label + " saved."))
    if (app.route !== "runtime-settings") {
      if (own) rtDrafts.delete(id)
      return r
    }
    // The read, the comparison with what was typed since, and the redraw are all part of this save: what was typed AFTER it
    // was sent is a new intent, found at the instant the view is replaced (see renderRuntimeSettings), based on this save's own
    // result and compared on its next save with whatever has been stored since. What was sent is no longer an edit: the form
    // shows what is stored now, never the value that was just saved.
    const revision = r.data && typeof r.data.settings_revision === "string" ? r.data.settings_revision : ""
    renderRuntimeSettings(own ? { settled: { id: id, mine: mine, payload: payload, revision: revision } } : undefined)
    return r
  }
  const reason = r.data && r.data.settings_reason
  if (!own) {
    toast("A save from before the settings were reloaded did not apply. The current form was not touched.")
    return r
  }
  if (reason === "conflict") return rtCompare(id, draft, mine, payload)
  if (reason === "uncertain" || r.outcome === "uncertain" || r.outcome === "unknown") {
    draft.blocked = true
    toast(rtUnknownText)
    rtShowUnknown(id)
    return r
  }
  // Refused or not executed: nothing was saved, and the draft stays exactly as it was typed.
  toast(cleanDisplayLine(r.message || label + " failed."))
  return r
}
function rtShowUnknown(id) {
  const form = document.getElementById(id)
  if (!form || form.querySelector(".rt-unknown")) return
  const note = document.createElement("p")
  note.className = "form-error rt-unknown"
  note.setAttribute("role", "alert")
  note.textContent = rtUnknownText
  const button = document.createElement("button")
  button.type = "button"
  button.className = "small"
  button.textContent = "Reload and compare"
  button.onclick = () => rtReload(id)
  note.append(" ", button)
  form.append(note)
}
// After an unknown outcome: read the stored settings and show where this draft stands. Never a second write by itself.
async function rtReload(id) {
  const draft = rtDrafts.get(id)
  if (!draft) return
  const r = await rtLoad()
  if (!r.ok || !r.data || r.data.settings_unavailable !== undefined)
    return toast(cleanDisplayLine(r.message || "The settings could not be read."))
  const form = document.getElementById(id)
  if (r.data.settings_revision === draft.revision) {
    // Nothing changed since this was opened: the earlier save did not land. The operator may save again, deliberately.
    draft.blocked = false
    if (form) for (const el of form.querySelectorAll(".rt-unknown")) el.remove()
    return toast("The settings are unchanged since you opened this form. Your edits are kept; save again when ready.")
  }
  return rtCompare(id, draft, RT_FIELD_FORMS.includes(id) ? {} : null, null)
}
// A resolved form is redrawn alone, once, and what was typed since (including during the read that precedes the redraw) is read
// at the instant the view is replaced: it stays, based on the revision that was reviewed or just written.
function rtSettle(id, draft, mine, payload, revision, message) {
  draft.sending = true
  draft.settling = true // no second send from this form until the view is replaced
  toast(message)
  if (app.route === "runtime-settings")
    renderRuntimeSettings({ settled: { id: id, mine: mine, payload: payload, revision: revision } })
  else rtDrafts.delete(id)
}
// The comparison: when opened, mine, stored now. Per field, only what needs a decision is a decision.
async function rtCompare(id, draft, mine, payload) {
  const fieldForm = !!mine
  const r = await rtLoad()
  if (!r.ok || !r.data || r.data.settings_unavailable !== undefined) {
    draft.blocked = true
    return toast(cleanDisplayLine((r && r.message) || "The settings could not be read."))
  }
  const revision = typeof r.data.settings_revision === "string" ? r.data.settings_revision : ""
  if (!revision) return toast("The current settings revision is not known. Refresh and try again.")
  // The comparison is of the operator's latest intent: what the form holds at this instant, after the read, and never the
  // copy that was sent (typing goes on while a reply or a read is on its way).
  if (fieldForm) mine = rtFormValues(id) || mine
  if (!fieldForm) {
    // A whole record: the entry as the form holds it now (never a copy from before), against what is stored now.
    const entry = rtWholeEntry(id)
    if (!entry || entry.error) {
      draft.blocked = false
      return toast((entry && entry.error) || "Nothing to compare.")
    }
    const settings = r.data.settings || {}
    const covered = entry.payload.provider
      ? rtCovers(
          (settings.providers || []).find((p) => p.id === entry.payload.provider.id),
          entry.payload.provider,
        )
      : entry.payload.import_templates.every((t) =>
          rtCovers(
            (r.data.templates || []).find((x) => t && x.id === t.id),
            t,
          ),
        )
    if (covered)
      return rtSettle(
        id,
        draft,
        null,
        entry.payload,
        revision,
        "Your entry is already in the stored settings. Nothing was sent.",
      )
    return rtReviewWhole(id, draft, entry.payload, r.data, revision)
  }
  const stored = rtStoredValues(id, r.data.settings)
  const rows = []
  for (const key of Object.keys(mine)) {
    const mineChanged =
      draft.touched.has(key) &&
      !rtSame(draft.base[key], mine[key]) &&
      !(mine[key] === null && typeof draft.base[key] === "number")
    const storedChanged = !rtSame(draft.base[key], stored[key])
    if (!mineChanged && !storedChanged) continue
    const kind =
      mineChanged && storedChanged
        ? rtSame(mine[key], stored[key])
          ? "same"
          : "both"
        : mineChanged
          ? "mine"
          : "stored"
    rows.push({ key: key, kind: kind })
  }
  const pending = rows.filter((row) => row.kind === "mine" || row.kind === "both")
  if (!pending.some((row) => row.kind === "mine" || row.kind === "both")) {
    // Everything this form changed is already stored (or nothing was changed): there is nothing left to save.
    return rtSettle(id, draft, mine, null, revision, "Your edits are already in the stored settings.")
  }
  const kinds = {
    mine: "My change is applied on top",
    stored: "The stored value is kept",
    same: "Already the same",
  }
  const body =
    '<p role="alert">The settings changed after you started this edit. Nothing was saved. Your edits are kept in the form behind this window.</p>' +
    '<div class="table-wrap"><table class="rt-table"><thead><tr><th>Setting</th><th>When you started</th><th>Mine</th><th>Stored now</th><th>Use</th></tr></thead><tbody>' +
    rows
      .map(function (row) {
        return (
          "<tr><td>" +
          esc(rtLabel(row.key)) +
          "</td><td>" +
          esc(rtShow(draft.base[row.key])) +
          "</td><td>" +
          esc(rtShow(mine[row.key])) +
          "</td><td>" +
          esc(rtShow(stored[row.key])) +
          "</td><td>" +
          (row.kind === "both"
            ? '<select name="pick_' +
              esc(row.key) +
              '" aria-label="Value for ' +
              esc(rtLabel(row.key)) +
              '"><option value="stored" selected>Stored now</option><option value="mine">Mine</option></select>'
            : esc(kinds[row.kind])) +
          "</td></tr>"
        )
      })
      .join("") +
    '</tbody></table></div><p class="field-help">Applying sends only the settings you chose, once, against the revision shown here.</p><p class="form-error"></p>'
  modal("Settings changed", body, "Apply my choices", async function (fd) {
    const chosen = {}
    for (const row of rows)
      if (row.kind === "mine" || (row.kind === "both" && fd.get("pick_" + row.key) === "mine"))
        chosen[row.key] = mine[row.key]
    const send = rtPayload(id, chosen)
    if (!send) {
      closeModal()
      return rtSettle(id, draft, mine, null, revision, "The stored values were kept.")
    }
    const epoch = projectEpoch
    const again = await api("/api/runtime/settings", {
      method: "POST",
      body: JSON.stringify(Object.assign({ expected_revision: revision }, send)),
    })
    if (epoch !== projectEpoch) return
    if (again.ok) {
      closeModal()
      const written = again.data && typeof again.data.settings_revision === "string" ? again.data.settings_revision : ""
      return rtSettle(id, draft, mine, send, written, cleanDisplayLine(again.message || "Settings saved."))
    }
    const why = again.data && again.data.settings_reason
    if (why === "conflict") {
      closeModal()
      return rtCompare(id, draft, mine, send)
    }
    if (why === "uncertain" || again.outcome === "uncertain" || again.outcome === "unknown") {
      draft.blocked = true
      closeModal()
      toast(rtUnknownText)
      return rtShowUnknown(id)
    }
    return formError(cleanDisplayLine(again.message || "The settings were not saved."))
  })
}
// A provider or an import has no per-field base: the stored record under the same identifier is shown beside the entry.
function rtReviewWhole(id, draft, payload, data, revision, replacing = false) {
  const settings = data.settings || {}
  let stored = ""
  let mineText = ""
  let cleared = ""
  if (id === "rtProviderForm" && payload && payload.provider) {
    const found = (settings.providers || []).find((p) => p.id === payload.provider.id)
    if (found?.credential) cleared = rtProviderReplacementNote(found, payload.provider, true)
    stored = found ? JSON.stringify(found, null, 2) : "No provider with this ID is stored now."
    mineText = JSON.stringify(payload.provider, null, 2)
  } else {
    const ids = ((payload && payload.import_templates) || []).map((t) => t && t.id)
    const found = (data.templates || []).filter((t) => ids.includes(t.id))
    stored = found.length ? JSON.stringify(found, null, 2) : "None of these template IDs is stored now."
    mineText = JSON.stringify((payload && payload.import_templates) || [], null, 2)
  }
  modal(
    replacing ? "Replace saved provider?" : "Settings changed",
    (replacing
      ? '<p role="alert">This ID is already saved. Replacing it affects all projects. Check the address, model and credential source.</p>'
      : '<p role="alert">The settings changed after you started this entry. Nothing was saved. Your entry is kept in the form behind this window.</p>') +
      (cleared ? '<p class="notice warning" role="alert">' + esc(cleared) + "</p>" : "") +
      '<label>Stored now<textarea class="rt-json" rows="8" readonly>' +
      esc(stored) +
      '</textarea></label><label>My entry<textarea class="rt-json" rows="8" readonly>' +
      esc(mineText) +
      '</textarea></label><p class="field-help">Saving sends my entry once against the revision shown here, replacing the stored record with the same ID.</p><p class="form-error"></p>',
    replacing ? "Replace provider" : "Save my entry",
    async function () {
      if (draft.epoch !== projectEpoch || rtDrafts.get(id) !== draft) {
        closeModal()
        return toast("The form changed. Review the current settings again.")
      }
      const epoch = projectEpoch
      const again = await api("/api/runtime/settings", {
        method: "POST",
        body: JSON.stringify(Object.assign({ expected_revision: revision }, payload)),
      })
      if (epoch !== projectEpoch) return
      if (again.ok) {
        closeModal()
        const written =
          again.data && typeof again.data.settings_revision === "string" ? again.data.settings_revision : ""
        return rtSettle(id, draft, null, payload, written, cleanDisplayLine(again.message || "Settings saved."))
      }
      const why = again.data && again.data.settings_reason
      if (why === "conflict") {
        closeModal()
        return rtCompare(id, draft, null, payload)
      }
      if (why === "uncertain" || again.outcome === "uncertain" || again.outcome === "unknown") {
        draft.blocked = true
        closeModal()
        toast(rtUnknownText)
        return rtShowUnknown(id)
      }
      return formError(cleanDisplayLine(again.message || "The settings were not saved."))
    },
  )
}
// A removal acts on what is on screen: the revision of the view it was shown in. If anything changed since, nothing is
// removed and the operator reviews the current records first.
async function rtRemove(field, id, label, refused) {
  if (!rtShown.revision || rtShown.epoch !== projectEpoch)
    return toast("Refresh the settings before removing anything.")
  const body = { expected_revision: rtShown.revision }
  body[field] = id
  const epoch = projectEpoch
  const r = await api("/api/runtime/settings", { method: "POST", body: JSON.stringify(body) })
  if (epoch !== projectEpoch) return
  if (r.ok) {
    toast(cleanDisplayLine(r.message || label + " removed."))
    await rtLoad()
    if (app.route === "runtime-settings") renderRuntimeSettings()
    return
  }
  const reason = r.data && r.data.settings_reason
  if (reason === "conflict") {
    toast(
      "The settings changed since you looked. Nothing was removed. Review the current " + refused + " and try again.",
    )
    await rtLoad()
    if (app.route === "runtime-settings") renderRuntimeSettings()
    return
  }
  toast(cleanDisplayLine(r.message || label + " could not be removed."))
}
// A provider check's result, kept while its target is unchanged so that a background refresh of this view (passive reads
// that re-draw it) does not wipe a pending or finished answer. It holds only the text the page already shows.
const rtTests = new Map()
projectResets.add(() => rtTests.clear())
const rtTestSignature = (provider, revision) => JSON.stringify([projectEpoch, provider || null, revision || ""])
const rtTestTarget = (id) => {
  const snap = runtimeSnap || {}
  const provider = ((snap.settings && snap.settings.providers) || []).find((p) => p.id === id)
  return rtTestSignature(provider, snap.settings_revision)
}
function rtDrawTest(id) {
  const entry = rtTests.get(id)
  const slot = document.getElementById("rt-ptest-result-" + id)
  if (!entry || !slot) return
  slot.innerHTML = entry.html + (entry.models ? rtModelPicker(id, entry) : "")
  const button = document.querySelector('[data-rt-ptest="' + CSS.escape(id) + '"]')
  if (button) button.disabled = entry.pending
  const pick = document.getElementById("rt-pick-" + id)
  if (!pick) return
  pick.onchange = () => (entry.choice = pick.value)
  document.getElementById("rt-use-" + id).onclick = () => rtUseModel(id, pick.value)
}
// The names a check returned, for the master AI. Only the server's exact name can be chosen: one that was redacted,
// cleaned for display or is too long to store would name another model.
const RT_MODELS_LISTED = 200 // The check itself stops here, so a full list may be incomplete.
function rtTestedModels(listed) {
  const names = Array.from(new Set(Array.isArray(listed) ? listed : []))
  const exact = names.filter(
    (name) =>
      typeof name === "string" &&
      name !== "" &&
      name.length <= 200 &&
      name.trim() === name &&
      cleanDisplayLine(name) === name &&
      !name.includes("[REDACTED]"),
  )
  return {
    names: exact,
    hidden: names.filter((name) => !exact.includes(name)).map((name) => rtShow(name)),
    full: Array.isArray(listed) && listed.length >= RT_MODELS_LISTED,
  }
}
function rtModelPicker(id, entry) {
  const { names, hidden, full } = entry.models
  const master = runtimeSnap?.settings?.master || {}
  const chosen = entry.choice ?? (master.provider === id ? master.model : "")
  const notes = []
  if (!names.length && !hidden.length) notes.push("The server listed no models. Type a name in Master AI.")
  if (hidden.length)
    notes.push(
      (hidden.length === 1 ? "1 listed name" : fmtInt(hidden.length) + " listed names") +
        " cannot be shown exactly, so type it in Master AI if you need it: " +
        hidden.slice(0, 3).join(", ") +
        (hidden.length > 3 ? " …" : ""),
    )
  if (full) notes.push("Only the first " + RT_MODELS_LISTED + " are shown. Type another name in Master AI.")
  return (
    (names.length
      ? '<div class="rt-pick"><label>Models listed by ' +
        esc(cleanDisplayLine(id)) +
        '<select id="rt-pick-' +
        esc(id) +
        '"><option value="">Choose a model</option>' +
        names
          .map(
            (name) =>
              '<option value="' +
              esc(name) +
              '"' +
              (name === chosen ? " selected" : "") +
              ">" +
              esc(name) +
              "</option>",
          )
          .join("") +
        '</select></label><button type="button" class="small" id="rt-use-' +
        esc(id) +
        '">Use for master AI</button></div>'
      : "") + notes.map((note) => '<p class="muted">' + esc(note) + "</p>").join("")
  )
}
// Copies a tested name into the Master AI form as an unsaved edit. It saves nothing and asks no server. The name must come
// from a check of the settings revision that the form is based on, and another unsaved entry is replaced only when agreed.
function rtUseModel(id, name, agreed) {
  const form = "rtMasterForm"
  const entry = rtTests.get(id)
  if (!entry || !entry.models || entry.signature !== rtTestTarget(id))
    return toast("The settings changed since this check. Test the provider again.")
  if (!entry.models.names.includes(name)) return toast("Choose a model first.")
  const draft = rtDrafts.get(form)
  const typed = rtFormValues(form)
  if (!draft || !typed || draft.epoch !== projectEpoch) return toast("Refresh the settings first.")
  if (draft.sending) return toast("The master settings are being saved. Try again in a moment.")
  if (draft.blocked) return toast("The outcome of the last save is not known. Reload and compare it first.")
  if (draft.revision !== runtimeSnap.settings_revision)
    return toast("Master AI has an unsaved entry from earlier settings. Save it, or choose Refresh to discard it.")
  const changed = rtChanged(draft, typed)
  const other = ("provider" in changed && typed.provider !== id) || ("model" in changed && typed.model !== name)
  if (other && !agreed)
    return modal(
      "Replace your unsaved entry?",
      "<p>Master AI has an entry that is not saved yet.</p><p>Yours · <code>" +
        esc(rtShow(typed.provider) + " / " + (typed.model ? cleanDisplayLine(typed.model) : "(cleared)")) +
        "</code></p><p>New · <code>" +
        esc(id + " / " + name) +
        '</code></p><p class="field-help">Nothing is saved until you choose Save master model.</p>',
      "Replace entry",
      () => {
        closeModal()
        const latest = rtFormValues(form)
        // Never apply an earlier answer to different unsaved text.
        rtUseModel(id, name, !!latest && latest.provider === typed.provider && latest.model === typed.model)
      },
    )
  for (const [key, value] of [
    ["provider", id],
    ["model", name],
  ]) {
    rtSetField(form, key, value)
    draft.touched.add(key)
  }
  document.getElementById(form).elements.namedItem("model").focus()
  const left = rtChanged(draft, rtFormValues(form))
  toast(
    "provider" in left || "model" in left
      ? "Not saved yet. Choose Save master model."
      : "This is already the saved master model.",
  )
}
// Starting points for local model servers. The chosen one stays through a background redraw, and its advice with it.
let rtPresetChoice = ""
projectResets.add(() => (rtPresetChoice = ""))
const rtProviderSaved = (id) => (runtimeSnap?.settings?.providers || []).some((p) => p.id === id)
function rtProviderRow(p) {
  const id = esc(p.id)
  const credential = p.credential?.source
  const source = credential === "env" ? "Environment" : credential === "store" ? "Saved credential" : "Credential"
  return (
    '<article class="rt-provider" aria-labelledby="rt-provider-' +
    id +
    '"><div class="rt-provider-row">' +
    '<div class="rt-provider-name"><strong id="rt-provider-' +
    id +
    '">' +
    esc(cleanDisplayLine(p.id)) +
    "</strong><span>" +
    esc(words(p.kind)) +
    "</span></div>" +
    '<div class="rt-provider-connection"><code>' +
    esc(cleanDisplayLine(p.base_url)) +
    "</code>" +
    "<div><span>Model · " +
    esc(cleanDisplayLine(p.default_model || "Not set")) +
    "</span><span>" +
    source +
    " · " +
    esc(cleanDisplayLine(credential && credential !== "none" ? p.credential.name : "None")) +
    "</span></div></div>" +
    '<div class="rt-provider-actions"><button type="button" class="small" data-rt-ptest="' +
    id +
    '">Test</button>' +
    '<button type="button" class="small" id="rtProviderEdit-' +
    id +
    '" data-rt-pedit="' +
    id +
    '">Edit</button>' +
    '<button type="button" class="small" data-rt-prices="' +
    id +
    '">Prices</button>' +
    '<button type="button" class="small" data-rt-pdel="' +
    id +
    '">Remove</button></div></div>' +
    '<div id="rt-ptest-result-' +
    id +
    '"></div></article>'
  )
}
// Refer to an existing credential by name only. No environment values are read here.
function rtCredentialChoice(changed = false) {
  const form = $("#rtProviderForm")
  const source = form.elements.credential_source.value
  const field = form.elements.credential
  const env = source === "env"
  if (changed || !source) field.value = ""
  $("#rtProviderReference").hidden = !source
  field.required = !!source
  field.disabled = !source
  if (env) field.removeAttribute("list")
  else field.setAttribute("list", "rtCredNames")
  $("#rtReferenceLabel").textContent = env ? "Variable name" : "Credential name"
  field.placeholder = env ? "MODEL_API_KEY" : "Choose a saved name"
  const hint = $("#rtReferenceHint")
  hint.hidden = !source
  hint.textContent = env
    ? "Enter only the name. The OpenComms process must have this environment variable."
    : "Choose a name from Credentials below. Enter a secret only in the Secret field."
}
function rtDrawPreset() {
  const slot = document.getElementById("rtPresetNote")
  const preset = rtPresets.find((p) => p.id === rtPresetChoice)
  if (!slot) return
  slot.innerHTML = preset
    ? "<p>Usual address: <code>" +
      esc(preset.values.base_url) +
      "</code></p>" +
      (rtProviderSaved(preset.values.id)
        ? "<p>A provider named " +
          esc(preset.values.id) +
          " is already saved. Choose another ID to add a second one. If you reuse the ID, check the credential source and default model before replacing it.</p>"
        : "") +
      preset.advice.map((text) => "<p>" + esc(text) + "</p>").join("") +
      "<p>Guide: <code>" +
      esc(preset.source) +
      "</code></p>"
    : ""
}
// Presets and existing connections use the same editor. Filling it never contacts a provider.
// An unchanged automatic fill may be replaced without a prompt. Even a partly typed field is an edit.
function rtFillProvider(choice, agreed) {
  const id = "rtProviderForm"
  const form = document.getElementById(id)
  const draft = rtDrafts.get(id)
  if (!form || !draft || draft.epoch !== projectEpoch || !rtShown.revision) return toast("Refresh the settings first.")
  if (draft.sending) return toast("The provider is being saved. Try again in a moment.")
  if (draft.blocked) return toast("The outcome of the last save is not known. Reload and compare it first.")
  const { preset, existing } = choice
  const cancel = !preset && !existing
  const next = existing || preset?.values
  const hidden = next && typeof rtProviderAddress(next.base_url) === "string"
  if (existing && (rtHidden(existing.id) || rtHidden(existing.default_model) || rtHidden(existing.credential)))
    return toast("Some saved fields are hidden. Enter the original values in a new provider form.")
  const typed = new FormData(form)
  const before = JSON.stringify(Array.from(typed))
  const empty = Array.from(typed).every(([name, value]) => value === (name === "kind" ? "openai-compatible" : ""))
  const address = typed.get("base_url")
  const visible = address && typeof rtProviderAddress(address) === "string" ? "(address hidden)" : rtShow(address)
  if (agreed !== before && !empty && draft.lastFill !== before)
    return modal(
      cancel ? "Discard these provider edits?" : "Replace your unsaved entry?",
      "<p>The provider form has an unsaved entry. This clears the form.</p><p>Yours · <code>" +
        esc(rtShow(typed.get("id")) + " / " + visible) +
        "</code></p>" +
        (cancel
          ? ""
          : "<p>New · <code>" + esc(next.id + " / " + (hidden ? "(address hidden)" : next.base_url)) + "</code></p>") +
        '<p class="field-help">Saved settings stay unchanged until you choose Save provider.</p>',
      cancel ? "Discard edits" : "Replace entry",
      () => {
        closeModal()
        if (!form.isConnected || rtDrafts.get(id) !== draft || (preset && preset.id !== rtPresetChoice))
          return toast("The form changed. Choose a connection again.")
        rtFillProvider(choice, before)
      },
    )
  form.reset()
  draft.revision = rtShown.revision
  draft.editing = null
  form.querySelector(".rt-stale")?.remove()
  const occupied = preset && rtProviderSaved(preset.values.id)
  if (!preset) {
    rtPresetChoice = ""
    $("#rtPreset").value = ""
    rtDrawPreset()
  }
  if (next) {
    if (!occupied) rtSetField(id, "id", next.id)
    rtSetField(id, "kind", next.kind)
    rtSetField(id, "base_url", hidden ? "" : next.base_url)
  }
  if (existing) {
    const key = existing.credential
    const bound = !hidden && (key?.source === "env" || key?.source === "store")
    draft.editing = {
      id: existing.id,
      kind: existing.kind,
      address: hidden ? "" : existing.base_url,
      bound,
      hidden,
      cleared: false,
    }
    rtSetField(id, "default_model", existing.default_model)
    rtSetField(id, "timeout_ms", existing.timeout_ms)
    if (bound) {
      rtSetField(id, "credential_source", key.source)
      rtSetField(id, "credential", key.name)
    }
  }
  rtCredentialChoice()
  rtProviderEditor()
  draft.lastFill = JSON.stringify(Array.from(new FormData(form)))
  if (cancel) return form.elements.namedItem("id").focus()
  form.elements.namedItem(occupied ? "id" : "base_url").focus()
  if (!existing)
    toast(
      occupied
        ? "Not saved yet. " + preset.values.id + " is already in use, so type another ID."
        : "Not saved yet. Check the address, then choose Save provider.",
    )
}
function rtProviderEditor() {
  const editing = rtDrafts.get("rtProviderForm")?.editing
  const form = $("#rtProviderForm")
  form.elements.namedItem("id").readOnly = !!editing
  $("#rtProviderEditBar").hidden = !editing
  if (!editing) return
  $("#rtProviderEditStatus").textContent =
    "Editing " +
    editing.id +
    ". " +
    (editing.hidden
      ? "The stored address is hidden. Enter a clean URL and choose the credential source again."
      : editing.cleared
        ? "Connection changed. The prefilled credential was cleared. Choose a source if needed."
        : "Review your changes before replacing this connection.")
}
// Changing a destination must never silently carry a prefilled credential reference to it.
// Recheck when serialising too, in case the control changed without an input event.
function rtUnbindProvider(form) {
  const edit = rtDrafts.get("rtProviderForm")?.editing
  if (
    !edit?.bound ||
    (form.elements.base_url.value === edit.address &&
      form.elements.kind.value === edit.kind &&
      form.elements.namedItem("id").value === edit.id)
  )
    return false
  edit.bound = false
  edit.cleared = true
  form.elements.credential_source.value = ""
  rtCredentialChoice(true)
  rtProviderEditor()
  return true
}
// Unsaved edits survive a background redraw. Never read password fields. While the file is
// unavailable, keep ordinary edits only as long as this view's retry button is present.
const rtRetryEdits = new WeakMap()
function rtCaptureEdits() {
  const edits = new Map()
  for (const el of document.querySelectorAll("#view form[id] input, #view form[id] select, #view form[id] textarea")) {
    if (!el.name || el.type === "password" || el.type === "hidden" || el.type === "file") continue
    // A control named "id" shadows the form's own id property, so the attribute is read.
    const key = el.form.getAttribute("id") + "/" + el.name
    if (el.type === "checkbox" || el.type === "radio") {
      if (el.checked !== el.defaultChecked) edits.set(key, { checked: el.checked })
    } else if (el.tagName === "SELECT") {
      const fallback = Array.from(el.options).find((o) => o.defaultSelected) || el.options[0]
      if (el.value !== (fallback ? fallback.value : "")) edits.set(key, { value: el.value })
    } else if (el.value !== el.defaultValue) edits.set(key, { value: el.value })
  }
  return edits
}
function rtRestoreEdits(edits) {
  for (const [key, edit] of edits) {
    const at = key.indexOf("/")
    const form = document.getElementById(key.slice(0, at))
    const el = form && form.elements.namedItem(key.slice(at + 1))
    if (!el || el instanceof RadioNodeList) continue
    if ("checked" in edit) el.checked = edit.checked
    else el.value = edit.value
  }
}
async function renderRuntimeSettings(options) {
  const token = viewToken,
    epoch = projectEpoch
  runtimeLoop++
  const r = await rtLoad()
  if (token !== viewToken || epoch !== projectEpoch || app.route !== "runtime-settings") return
  const retry = $("#rtSettingsRetry")
  const retryFocused = retry && document.activeElement === retry
  const prior = rtRetryEdits.get(retry)
  const held = prior?.epoch === epoch && !options?.fresh ? prior : null
  // Without a project an unreadable settings file is the whole answer; with one it is a field of it. Both show the same notice.
  const unreadable = r.ok ? r.data?.settings_unavailable !== undefined : !!r.data?.settings_reason
  if (!r.ok && !unreadable && !options?.settled && !options?.discard) {
    // A brief service interruption on retry must not replace the edited view with an empty one.
    if (held || refreshQueued) return toast(r.message)
    $("#view").innerHTML = unavailable("Runtime settings", r)
    wireRecovery(renderRuntimeSettings)
    return
  }
  const d = r.data || {}
  // From here to the replacement of the view nothing waits: what is typed is read at this instant, so nothing typed while the
  // read was in flight is lost. A background redraw keeps what was typed; one that follows an explicit refresh starts afresh.
  const edits = options?.fresh || rtShown.epoch !== epoch ? new Map() : held?.edits || rtCaptureEdits()
  let keep = held?.keep || null
  // A form that was just resolved starts afresh from the stored values; every other form keeps what was typed in it, and the
  // revision and values it was opened with.
  for (const id of (options && options.discard) || []) {
    for (const key of Array.from(edits.keys())) if (key.startsWith(id + "/")) edits.delete(key)
    if (keep?.id === id) keep = null
    rtDrafts.delete(id)
  }
  const settled = options && options.settled
  if (settled) {
    if (keep?.id === settled.id) keep = null
    const sentDraft = rtDrafts.get(settled.id)
    if (settled.mine) {
      const latest = rtFormValues(settled.id)
      const names = latest ? Object.keys(latest).filter((key) => !rtSame(latest[key], settled.mine[key])) : []
      if (names.length && settled.revision)
        keep = { id: settled.id, names: names, typed: latest, sent: settled.mine, revision: settled.revision }
      for (const key of Array.from(edits.keys())) if (key.startsWith(settled.id + "/")) edits.delete(key)
    } else {
      const entry = rtWholeEntry(settled.id)
      if (
        entry &&
        entry.payload &&
        settled.revision &&
        JSON.stringify(entry.payload) !== JSON.stringify(settled.payload)
      )
        keep = { id: settled.id, whole: true, revision: settled.revision }
      else for (const key of Array.from(edits.keys())) if (key.startsWith(settled.id + "/")) edits.delete(key)
    }
    if (sentDraft) rtDrafts.delete(settled.id)
  }
  // Settle receipts before showing recovery. Only edits made after a successful save
  // should return, and their comparison must use the revision from that receipt.
  if (r.ok && rtRenderWithheld(d, { epoch, edits, keep })) {
    if (retryFocused) $("#rtSettingsRetry").focus()
    return
  }
  if (unreadable || !r.ok) {
    const issue = unreadable
      ? "The runtime settings cannot be read safely. Check runtime-settings.json in your OpenComms configuration folder, then refresh."
      : "The latest settings could not be read. Refresh before making another change."
    $("#view").innerHTML = notice(
      "Runtime settings unavailable",
      issue +
        (edits.size || keep
          ? " Unsaved edits are kept until you leave this page. Re-enter any password after recovery."
          : ""),
      '<button id="rtSettingsRetry">Refresh</button>',
    )
    const next = $("#rtSettingsRetry")
    rtRetryEdits.set(next, { epoch, edits, keep })
    next.onclick = () => renderRuntimeSettings()
    if (retryFocused) next.focus()
    return
  }
  const settings = d.settings || {}
  const providers = settings.providers || []
  const master = settings.master || {}
  const defaults = settings.defaults || {}
  const limits = settings.runtime || {}
  const ui = settings.ui || {}
  const templates = d.templates || []
  const hiddenMaster = rtHidden(master.instructions)
  const hiddenTemplates = templates.filter(rtHidden).map((t) => t.id)
  // Stored credential names are listed only by a running runtime. For one that is not running the list is not empty, it
  // is unknown, and this view does not ask for it.
  const credentialsKnown = d.available === true && Array.isArray(d.credentials)
  const credentialNames = credentialsKnown ? d.credentials : []
  const opts = function (values, selected) {
    return values
      .map(function (v) {
        const value = Array.isArray(v) ? v[0] : v
        return (
          '<option value="' +
          esc(value) +
          '"' +
          (String(value) === String(selected) ? " selected" : "") +
          ">" +
          esc(value === "" ? "—" : String(value)) +
          "</option>"
        )
      })
      .join("")
  }
  const numField = function (name, value) {
    return (
      "<label>" +
      esc(name.replace(/_/g, " ")) +
      '<input type="number" name="' +
      esc(name) +
      '"' +
      rtRange(name) +
      ' value="' +
      (rtNum(value) === null ? "" : rtNum(value)) +
      '" placeholder="none"></label>'
    )
  }
  $("#view").innerHTML =
    '<div class="toolbar"><div><h2>Runtime settings</h2><p id="rtSettingsScope">Saved for your user account and used by the native runtime in every project. ' +
    (hasProject() ? "" : "No project is selected. Choose one to start a runtime. ") +
    'Saved credentials use the operating system’s protected store. Secret values stay hidden.</p></div><button id="rtSetRefresh">Refresh</button></div>' +
    '<div class="rt-settings">' +
    '<div class="panel-block" id="rtProviderPanel"><h3>Providers</h3>' +
    (providers.length
      ? '<div class="table-wrap rt-provider-list">' + providers.map(rtProviderRow).join("") + "</div>"
      : '<p class="muted">No providers configured. Add one below to enable the master AI.</p>') +
    '<div class="rt-pick rt-preset"><label>Start from a local server<select id="rtPreset"><option value="">Choose a server</option>' +
    rtPresets
      .map(function (p) {
        return (
          '<option value="' +
          esc(p.id) +
          '"' +
          (p.id === rtPresetChoice ? " selected" : "") +
          ">" +
          esc(p.label) +
          "</option>"
        )
      })
      .join("") +
    '</select></label><button type="button" class="small" id="rtPresetUse">Fill in the form</button></div>' +
    '<div id="rtPresetNote" class="field-help" role="status"></div>' +
    '<form id="rtProviderForm" class="rt-form" style="margin-top:10px">' +
    '<div id="rtProviderEditBar" hidden><span id="rtProviderEditStatus" class="field-help" role="status"></span><button class="small" type="button" id="rtProviderCancel">Cancel edit</button></div>' +
    // Browsers ignore the whole pattern unless the hyphen is escaped.
    '<label>ID<input type="text" name="id" maxlength="48" required pattern="[a-z0-9][a-z0-9_\\-]{0,47}" title="Lowercase letters, digits, hyphens and underscores, starting with a letter or digit" placeholder="my-server"></label>' +
    '<label>Kind<select name="kind"><option value="openai-compatible">openai-compatible</option><option value="anthropic">anthropic</option></select></label>' +
    '<label class="rt-provider-url">Base URL<input type="text" name="base_url" maxlength="512" required placeholder="https://api.example.com/v1"></label>' +
    '<label>Default model<input type="text" name="default_model" maxlength="200"></label>' +
    '<label>Credential source<select name="credential_source"><option value="">No credential</option><option value="store">Saved credential</option><option value="env">Environment variable</option></select></label>' +
    '<label id="rtProviderReference" hidden><span id="rtReferenceLabel">Credential name</span><input type="text" name="credential" maxlength="128" pattern="[A-Za-z_][A-Za-z0-9_]{0,127}" title="Start with a letter or underscore. Use letters, digits and underscores only." autocomplete="off" spellcheck="false" aria-describedby="rtReferenceHint" disabled></label>' +
    '<label>Timeout ms<input type="number" name="timeout_ms"' +
    rtRange("timeout_ms") +
    ' placeholder="60000"></label>' +
    '<button class="primary" type="submit">Save provider</button>' +
    '<p class="field-help" style="grid-column:1/-1;margin:0" role="status" id="rtReferenceHint" hidden></p>' +
    '</form><datalist id="rtCredNames">' +
    credentialNames
      .map(function (n) {
        return '<option value="' + esc(cleanDisplayLine(n)) + '"></option>'
      })
      .join("") +
    "</datalist></div>" +
    '<div class="panel-block"><h3>Credentials · backend ' +
    esc(cleanDisplayLine(String(d.credential_backend || "unknown"))) +
    "</h3>" +
    '<form id="rtCredForm" class="rt-form">' +
    '<label>Name<input type="text" name="name" maxlength="128" required list="rtCredNames"></label>' +
    '<label>Secret<input type="password" name="secret" maxlength="16384" required autocomplete="off"></label>' +
    '<button class="primary" type="submit">Save secret</button>' +
    "</form>" +
    (credentialNames.length
      ? '<div class="table-wrap" style="margin-top:8px"><table class="rt-table"><tbody>' +
        credentialNames
          .map(function (n) {
            return (
              "<tr><td>" +
              esc(cleanDisplayLine(n)) +
              '</td><td class="num"><button class="small" data-rt-credel="' +
              esc(cleanDisplayLine(n)) +
              '">Delete</button></td></tr>'
            )
          })
          .join("") +
        "</tbody></table></div>"
      : credentialsKnown
        ? '<p class="muted">No stored credentials.</p>'
        : '<p class="muted" id="rtCredUnknown">Stored credential names are listed while the native runtime is running. Saving a secret works either way.</p>') +
    "</div>" +
    '<div class="panel-block"><h3>Master AI</h3>' +
    '<form id="rtMasterForm" class="rt-form">' +
    '<label>Provider<select name="provider"><option value="">—</option>' +
    opts(
      providers.map(function (p) {
        return p.id
      }),
      master.provider || "",
    ) +
    "</select></label>" +
    '<label>Model<input type="text" name="model" maxlength="200" value="' +
    esc(cleanDisplayLine(master.model || "")) +
    '"></label>' +
    '<label>Reasoning effort<select name="reasoning_effort">' +
    opts([["", "default"], "low", "medium", "high"], master.reasoning_effort || "") +
    "</select></label>" +
    '<button class="primary" type="submit">Save master model</button>' +
    "</form>" +
    '<form id="rtMasterPromptForm"><label for="rtMasterInstructions">Master instructions</label>' +
    (hiddenMaster
      ? '<p class="field-help" id="rtHiddenMaster">The stored instructions contain hidden text. Leave this field blank to keep them. To replace all instructions, enter a complete copy without secrets.</p>'
      : "") +
    '<textarea id="rtMasterInstructions" name="instructions" rows="6" maxlength="32000" style="width:100%;margin-top:8px" required' +
    (hiddenMaster ? ' aria-describedby="rtHiddenMaster"' : "") +
    ">" +
    esc(hiddenMaster ? "" : master.instructions || "") +
    '</textarea><button type="submit" class="primary" style="margin-top:8px">' +
    (hiddenMaster ? "Replace all instructions" : "Save master settings") +
    "</button></form></div>" +
    '<div class="panel-block"><h3>Worker defaults and limits</h3>' +
    '<p class="muted">Context window applies to the master and workers when a model has no reported size. Leave room on the server for tool definitions and replies.</p>' +
    '<form id="rtDefaultsForm" class="rt-form">' +
    '<label>Permission profile<select name="permission_profile">' +
    opts(["read_only", "standard", "trusted", "supervised"], defaults.permission_profile || "standard") +
    "</select></label>" +
    '<label>Communication<select name="communication">' +
    opts(["master_only", "team", "none"], defaults.communication || "master_only") +
    "</select></label>" +
    '<label>Execution mode<select name="execution_mode">' +
    opts(["autonomous", "supervised"], defaults.execution_mode || "autonomous") +
    "</select></label>" +
    numField("context_window", defaults.context_window) +
    numField("max_tokens", (defaults.worker_limits || {}).max_tokens) +
    numField("max_cost", (defaults.worker_limits || {}).max_cost) +
    numField("max_tool_calls", (defaults.worker_limits || {}).max_tool_calls) +
    numField("max_runtime_ms", (defaults.worker_limits || {}).max_runtime_ms) +
    numField("max_steps_per_turn", (defaults.worker_limits || {}).max_steps_per_turn) +
    '<button class="primary" type="submit">Save defaults</button>' +
    "</form></div>" +
    '<div class="panel-block"><h3>Runtime limits</h3>' +
    '<form id="rtLimitsForm" class="rt-form">' +
    numField("max_agents", limits.max_agents) +
    numField("max_concurrent_turns", limits.max_concurrent_turns) +
    numField("max_deploy_depth", limits.max_deploy_depth) +
    numField("max_message_hops", limits.max_message_hops) +
    numField("max_messages_per_turn", limits.max_messages_per_turn) +
    '<button class="primary" type="submit">Save limits</button>' +
    "</form></div>" +
    '<div class="panel-block"><h3>Templates</h3><div class="table-wrap"><table class="rt-table"><thead><tr><th>ID</th><th>Name</th><th>Role</th><th>Profile</th><th>Source</th><th></th></tr></thead><tbody>' +
    templates
      .map(function (t) {
        const hidden = rtHidden(t)
        return (
          "<tr><td>" +
          esc(cleanDisplayLine(t.id)) +
          "</td><td>" +
          esc(cleanDisplayLine(t.name)) +
          "</td><td>" +
          esc(cleanDisplayLine(t.role || "—")) +
          "</td><td>" +
          esc(words(t.permission_profile || "standard")) +
          "</td><td>" +
          (t.builtin ? '<span class="pill">built-in</span>' : "custom") +
          "</td><td>" +
          (hidden
            ? '<span class="pill">Hidden text</span>'
            : '<button class="small" data-rt-tdup="' +
              esc(t.id) +
              '">Duplicate</button>' +
              (t.builtin ? "" : ' <button class="small" data-rt-tedit="' + esc(t.id) + '">Edit JSON</button>')) +
          (t.builtin || rtHidden(t.id)
            ? ""
            : ' <button class="small danger" data-rt-tdel="' + esc(t.id) + '">Delete</button>') +
          "</td></tr>"
        )
      })
      .join("") +
    "</tbody></table></div>" +
    '<details style="margin-top:10px"><summary>Import or export templates (JSON)</summary>' +
    (hiddenTemplates.length
      ? '<p class="field-help" role="status">Export excluded templates with hidden text (' +
        esc(hiddenTemplates.join(", ")) +
        "). Import a complete original without secrets to replace one.</p>"
      : "") +
    '<p class="field-help">Paste a JSON array to import. Custom templates replace entries with the same ID.</p>' +
    '<textarea class="rt-json" id="rtTemplatesExport" rows="8" readonly spellcheck="false">' +
    esc(
      JSON.stringify(
        templates.filter((t) => !rtHidden(t)),
        null,
        2,
      ),
    ) +
    '</textarea><form id="rtTemplateImportForm" style="margin-top:8px"><label>Import array<textarea class="rt-json" name="templates" rows="6" spellcheck="false" placeholder="[ { id, name, role, instructions, tools, ... } ]"></textarea></label><button class="primary" type="submit">Import</button></form></details>' +
    "</div>" +
    '<div class="panel-block"><h3>Appearance</h3>' +
    '<form id="rtUiForm" class="rt-form">' +
    '<label>Theme<select name="theme">' +
    opts(["system", "dark", "light"], ui.theme || "system") +
    "</select></label>" +
    '<label>Side panel<select name="side_panel"><option value="true"' +
    (ui.side_panel !== false ? " selected" : "") +
    '>Show by default</option><option value="false"' +
    (ui.side_panel === false ? " selected" : "") +
    ">Hidden by default</option></select></label>" +
    '<label>Reasoning<select name="show_reasoning"><option value="false"' +
    (ui.show_reasoning !== true ? " selected" : "") +
    '>Hide reasoning</option><option value="true"' +
    (ui.show_reasoning === true ? " selected" : "") +
    ">Mark shown</option></select></label>" +
    '<button class="primary" type="submit">Save appearance</button>' +
    "</form></div></div>"
  $("#rtSetRefresh").onclick = () => {
    rtPresetChoice = ""
    renderRuntimeSettings({ fresh: true })
  }
  if (retryFocused) $("#rtSetRefresh").focus()
  bindAll("[data-rt-pdel]", function (el) {
    return rtRemove("remove_provider", el.dataset.rtPdel, "Provider", "providers")
  })
  bindAll("[data-rt-credel]", async function (el) {
    const r = await api("/api/runtime/credentials", {
      method: "POST",
      body: JSON.stringify({ action: "delete", name: el.dataset.rtCredel }),
    })
    toast(cleanDisplayLine(r.message || "Delete failed."))
    if (r.ok) await rtLoad()
    if (app.route === "runtime-settings") renderRuntimeSettings()
  })
  rtOpenDrafts(settings, typeof d.settings_revision === "string" ? d.settings_revision : "", edits)
  rtRestoreEdits(edits)
  rtCredentialChoice()
  rtProviderEditor()
  const connection = $("#rtProviderForm")
  const unbind = () => rtUnbindProvider(connection)
  connection.elements.base_url.oninput = unbind
  connection.elements.base_url.onchange = unbind
  connection.elements.kind.onchange = unbind
  connection.elements.credential_source.onchange = () => {
    const edit = rtDrafts.get("rtProviderForm")?.editing
    if (edit) edit.bound = false
    rtCredentialChoice(true)
  }
  bindAll("[data-rt-prices]", (el) => rtPriceEditor(d, el.dataset.rtPrices))
  bindAll("[data-rt-pedit]", (el) => {
    const existing = providers.find((p) => p.id === el.dataset.rtPedit)
    if (existing) rtFillProvider({ existing })
  })
  $("#rtProviderCancel").onclick = () => rtFillProvider({})
  if (keep) rtKeepNewer(keep, typeof d.settings_revision === "string" ? d.settings_revision : "")
  for (const p of providers) {
    const entry = rtTests.get(p.id)
    if (entry && entry.signature !== rtTestSignature(p, d.settings_revision)) rtTests.delete(p.id)
    else rtDrawTest(p.id)
  }
  for (const id of Array.from(rtTests.keys())) if (!providers.some((p) => p.id === id)) rtTests.delete(id)
  bindAll("[data-rt-ptest]", async function (el) {
    const id = el.dataset.rtPtest
    const signature = rtTestSignature(
      providers.find((p) => p.id === id),
      d.settings_revision,
    )
    if (!d.settings_revision || signature !== rtTestTarget(id))
      return toast("The provider settings changed. Refresh settings and check the provider again.")
    const existing = rtTests.get(id)
    if (existing && existing.pending && existing.signature === signature) return
    rtTests.set(id, {
      signature: signature,
      pending: true,
      html: '<p class="muted" role="status">Checking ' + esc(cleanDisplayLine(id)) + "…</p>",
    })
    rtDrawTest(id)
    const r = await api("/api/runtime/providers", {
      method: "POST",
      body: JSON.stringify({ action: "test", provider_id: id, expected_revision: d.settings_revision }),
    })
    // The answer is for the target it was asked about. If the project, the provider or the settings moved on, it is
    // dropped; otherwise it is kept and drawn wherever the view is now.
    const current = rtTests.get(id)
    if (!current || current.signature !== signature || rtTestTarget(id) !== signature) {
      if (current && current.signature === signature) rtTests.delete(id)
      return
    }
    const data = (r && r.data) || {}
    rtTests.set(id, {
      signature: signature,
      pending: false,
      models: r.ok && data.ok ? rtTestedModels(data.models) : null,
      html: r.ok
        ? "<p>" +
          (data.ok
            ? '<span class="good">Answered in ' +
              fmtInt(data.latency_ms) +
              " ms · " +
              (data.models || []).length +
              " models</span>"
            : '<span class="usage-null">' + esc(cleanDisplayLine(String(data.error || "check failed"))) + "</span>") +
          "</p>" +
          (data.ok && typeof data.advice === "string"
            ? '<p class="usage-null">' + esc(cleanDisplayLine(data.advice)) + "</p>"
            : "")
        : "<p>" + esc(cleanDisplayLine(r.message || "The test request failed.")) + "</p>",
    })
    rtDrawTest(id)
  })
  rtDrawPreset()
  $("#rtPreset").onchange = function (e) {
    rtPresetChoice = e.target.value
    rtDrawPreset()
  }
  $("#rtPresetUse").onclick = () => {
    const preset = rtPresets.find((p) => p.id === rtPresetChoice)
    if (!preset) return toast("Choose a server first.")
    rtFillProvider({ preset })
  }
  $("#rtProviderForm").onsubmit = function (e) {
    e.preventDefault()
    return rtSubmitForm("rtProviderForm", "Provider")
  }
  $("#rtCredForm").onsubmit = async function (e) {
    e.preventDefault()
    const fd = new FormData(e.target)
    const name = String(fd.get("name") || "").trim()
    const secret = String(fd.get("secret") || "")
    if (!name || !secret) return toast("A credential name and value are required.")
    const r = await api("/api/runtime/credentials", {
      method: "POST",
      body: JSON.stringify({ action: "set", name: name, secret: secret }),
    })
    e.target.reset()
    toast(cleanDisplayLine(r.message || "The credential was not stored."))
    if (r.ok) await rtLoad()
    if (app.route === "runtime-settings") renderRuntimeSettings()
  }
  $("#rtMasterForm").onsubmit = function (e) {
    e.preventDefault()
    rtSubmitForm("rtMasterForm", "Master settings")
  }
  $("#rtMasterPromptForm").onsubmit = function (e) {
    e.preventDefault()
    rtSubmitForm("rtMasterPromptForm", "Master instructions")
  }
  $("#rtDefaultsForm").onsubmit = function (e) {
    e.preventDefault()
    rtSubmitForm("rtDefaultsForm", "Defaults")
  }
  $("#rtLimitsForm").onsubmit = function (e) {
    e.preventDefault()
    rtSubmitForm("rtLimitsForm", "Runtime limits")
  }
  bindAll("[data-rt-tdup]", function (el) {
    const tpl = (runtimeSnap.templates || []).find(function (t) {
      return t.id === el.dataset.rtTdup
    })
    if (!tpl) return
    openRuntimeTemplate(
      Object.assign({}, structuredClone(tpl), { id: tpl.id + "-copy", name: tpl.name + " (copy)", builtin: false }),
    )
  })
  bindAll("[data-rt-tedit]", function (el) {
    const tpl = (runtimeSnap.templates || []).find(function (t) {
      return t.id === el.dataset.rtTedit
    })
    if (!tpl) return
    openRuntimeTemplate(structuredClone(tpl))
  })
  bindAll("[data-rt-tdel]", function (el) {
    return rtRemove("remove_template", el.dataset.rtTdel, "Template", "templates")
  })
  $("#rtTemplateImportForm").onsubmit = function (e) {
    e.preventDefault()
    rtSubmitForm("rtTemplateImportForm", "Template import")
  }
  $("#rtUiForm").onsubmit = function (e) {
    e.preventDefault()
    rtSubmitForm("rtUiForm", "Appearance")
  }
}
function openRuntimeTemplate(tpl) {
  if (rtHidden(tpl)) return toast("This template contains hidden text. Import an original copy to replace it.")
  // The revision this was opened at is carried to its save. After a conflict the operator reviews the stored version,
  // and only then is the revision that was reviewed used, once, by an explicit second save.
  const opened = { revision: rtShown.epoch === projectEpoch ? rtShown.revision : "", reviewed: "", blocked: false }
  const shown = (data) => {
    const body = $(".modal-body")
    if (!body) return
    for (const el of body.querySelectorAll(".rt-stored")) el.remove()
    const found = ((data && data.templates) || []).find((t) => t.id === tpl.id || t.id === currentId())
    const box = document.createElement("div")
    box.className = "rt-stored"
    box.innerHTML =
      '<label>Stored now<textarea class="rt-json" rows="8" readonly spellcheck="false">' +
      esc(found ? JSON.stringify(found, null, 2) : "No template with this ID is stored now.") +
      "</textarea></label>"
    body.append(box)
    const submit = document.querySelector('#modalForm [type="submit"]')
    if (submit) submit.textContent = "Save my version"
  }
  const currentId = () => {
    try {
      return JSON.parse($("#rtTemplateJson").value).id
    } catch {
      return tpl.id
    }
  }
  modal(
    tpl.id.includes("-copy") ||
      !(runtimeSnap.templates || []).some(function (t) {
        return t.id === tpl.id && !t.builtin
      })
      ? "New template"
      : "Edit template",
    '<label class="sr-only" for="rtTemplateJson">Template JSON</label><textarea class="rt-json" id="rtTemplateJson" rows="16" spellcheck="false">' +
      esc(JSON.stringify(tpl, null, 2)) +
      '</textarea><p class="field-help">Fields: id, name, role, instructions, tools[], permission_profile, communication, execution_mode, provider, model, reasoning_effort, limits, mcp_servers. Built-ins can be duplicated, not edited.</p><p class="form-error"></p>',
    "Save template",
    async function () {
      let parsed
      try {
        parsed = JSON.parse($("#rtTemplateJson").value)
      } catch {
        return formError("Fix the JSON before saving.")
      }
      if (rtHidden(parsed))
        return formError("This template includes hidden text. Remove redaction markers before saving.")
      if (opened.blocked) {
        // After an unknown outcome: read what is stored and compare; a second write needs this review first.
        const now = await rtLoad()
        if (!now.ok || !now.data) return formError(cleanDisplayLine(now.message || "The settings could not be read."))
        if (now.data.settings_revision === opened.revision) {
          opened.blocked = false
          return formError(
            "The settings are unchanged since this was opened. Your version is kept; save again when ready.",
          )
        }
        opened.reviewed = now.data.settings_revision
        opened.blocked = false
        shown(now.data)
        return formError(
          "The settings changed since this was opened. The stored version is shown. Saving again replaces it with yours.",
        )
      }
      const revision = opened.reviewed || opened.revision
      if (!revision) return formError("Refresh the settings before saving.")
      const epoch = projectEpoch
      const r = await api("/api/runtime/settings", {
        method: "POST",
        body: JSON.stringify({ expected_revision: revision, template: parsed }),
      })
      if (epoch !== projectEpoch) return
      if (r.ok) {
        closeModal()
        toast(cleanDisplayLine(r.message || "Template saved."))
        await rtLoad()
        if (app.route === "runtime-settings") renderRuntimeSettings()
        return
      }
      const why = r.data && r.data.settings_reason
      if (why === "conflict") {
        const now = await rtLoad()
        opened.reviewed =
          now.ok && now.data && typeof now.data.settings_revision === "string" ? now.data.settings_revision : ""
        shown(now.data)
        return formError(
          "The settings changed after you opened this template. Nothing was saved. The stored version is shown below; saving again replaces it with yours.",
        )
      }
      if (why === "uncertain" || r.outcome === "uncertain" || r.outcome === "unknown") {
        opened.blocked = true
        return formError(rtUnknownText)
      }
      return formError(cleanDisplayLine(r.message || "The template was not saved."))
    },
  )
}

// ---- usage view ----
function rtTable(headers, rows) {
  if (!rows.length) return '<p class="muted">No data yet.</p>'
  return (
    '<div class="table-wrap"><table class="rt-table"><thead><tr>' +
    headers
      .map(function (h) {
        return "<th>" + esc(h) + "</th>"
      })
      .join("") +
    "</tr></thead><tbody>" +
    rows
      .map(function (row) {
        return (
          "<tr>" +
          row
            .map(function (cell) {
              return "<td>" + cell + "</td>"
            })
            .join("") +
          "</tr>"
        )
      })
      .join("") +
    "</tbody></table></div>"
  )
}
async function renderRuntimeUsage() {
  const token = viewToken,
    epoch = projectEpoch
  runtimeLoop++
  const r = await rtLoad()
  if (token !== viewToken || epoch !== projectEpoch || app.route !== "runtime-usage") return
  if (!r.ok) {
    if (refreshQueued) return toast(r.message)
    $("#view").innerHTML = unavailable("Runtime usage", r)
    wireRecovery(renderRuntimeUsage)
    return
  }
  const d = r.data || {}
  if (rtRenderWithheld(d)) return
  const usage = d.usage || {}
  const est = usage.estimated === true ? ' <span class="est-badge">estimated</span>' : ""
  const agentRows = (d.agents || [])
    .filter(function (a) {
      return a.usage
    })
    .map(function (a) {
      return [
        "<strong>" + esc(cleanDisplayLine(a.name)) + "</strong>",
        esc(words(a.status)),
        '<span class="num">' + fmtInt(a.usage.input_tokens) + "</span>",
        '<span class="num">' + fmtInt(a.usage.output_tokens) + "</span>",
        '<span class="num' +
          (a.usage.cost === null ? " usage-null" : "") +
          '">' +
          fmtCost(a.usage.cost ?? null) +
          "</span>",
        '<span class="num">' + fmtInt(a.usage.turns) + "</span>",
        '<span class="num">' + fmtInt(a.usage.tool_calls) + " / " + fmtInt(a.usage.tool_failures) + "</span>",
        '<span class="num">' + fmtDur(a.usage.runtime_ms) + "</span>",
      ]
    })
  const modelRows = Object.entries(usage.by_model || {}).map(function ([model, m]) {
    return [
      "<code>" + esc(cleanDisplayLine(model)) + "</code>",
      '<span class="num">' + fmtInt(m.calls) + "</span>",
      '<span class="num">' + fmtInt(m.input_tokens) + "</span>",
      '<span class="num">' + fmtInt(m.output_tokens) + "</span>",
      '<span class="num' + (m.cost === null ? " usage-null" : "") + '">' + fmtCost(m.cost ?? null) + "</span>",
    ]
  })
  const toolRows = Object.entries(usage.by_tool || {}).map(function ([tool, t]) {
    return [
      "<code>" + esc(cleanDisplayLine(tool)) + "</code>",
      '<span class="num">' + fmtInt(t.calls) + "</span>",
      '<span class="num">' + fmtInt(t.failures) + "</span>",
    ]
  })
  const providerRows = Object.entries(usage.providers || {}).map(function ([id, p]) {
    const okCount = rtNum(p.ok) ?? 0
    const failCount = rtNum(p.failures) ?? rtNum(p.errors) ?? rtNum(p.failed) ?? 0
    return [
      esc(cleanDisplayLine(id)),
      '<span class="num">' + fmtInt(okCount) + "</span>",
      '<span class="num">' + fmtInt(failCount) + "</span>",
      p.last_error
        ? '<span class="usage-null">' + esc(cleanDisplayLine(String(p.last_error).slice(0, 160))) + "</span>"
        : '<span class="muted">—</span>',
    ]
  })
  const byPriority = usage.messages_by_priority || {}
  const prioRows = Object.entries(byPriority).map(function ([priority, count]) {
    return [esc(words(priority)), '<span class="num">' + fmtInt(count) + "</span>"]
  })
  const tasks = usage.tasks || {}
  $("#view").innerHTML =
    '<div class="toolbar"><div><h2>Runtime usage</h2><p>Totals across every agent' +
    (usage.estimated === true ? " — some calls had no reported usage and were estimated" : "") +
    '.</p></div><button id="rtUsageRefresh">Refresh</button></div>' +
    '<div class="panel" style="margin-bottom:14px"><div class="inline-stats">' +
    "<p><strong>" +
    fmtInt(usage.input_tokens) +
    "</strong> input tokens" +
    est +
    "</p>" +
    "<p><strong>" +
    fmtInt(usage.output_tokens) +
    "</strong> output tokens" +
    est +
    "</p>" +
    "<p><strong" +
    (usage.cost === null ? ' class="usage-null"' : "") +
    ">" +
    fmtCost(usage.cost ?? null) +
    "</strong> cost</p>" +
    "<p><strong>" +
    fmtInt(usage.tool_calls) +
    "</strong> tool calls (" +
    fmtInt(usage.tool_failures) +
    " failed)</p>" +
    "<p><strong>" +
    fmtDur(usage.runtime_ms) +
    "</strong> runtime</p>" +
    "<p><strong>" +
    fmtInt(usage.messages_sent) +
    "</strong> messages sent</p>" +
    "</div></div>" +
    '<div class="rt-settings">' +
    '<div class="panel-block"><h3>By agent</h3>' +
    rtTable(["Agent", "Status", "In", "Out", "Cost", "Turns", "Tools (fail)", "Runtime"], agentRows) +
    "</div>" +
    '<div class="panel-block"><h3>By model</h3>' +
    rtTable(["Model", "Calls", "In", "Out", "Cost"], modelRows) +
    "</div>" +
    '<div class="panel-block"><h3>By tool</h3>' +
    rtTable(["Tool", "Calls", "Failures"], toolRows) +
    "</div>" +
    '<div class="panel-block"><h3>Providers</h3>' +
    rtTable(["Provider", "Ok", "Failures", "Last error"], providerRows) +
    "</div>" +
    '<div class="panel-block"><h3>Messages by priority</h3>' +
    rtTable(["Priority", "Count"], prioRows) +
    "</div>" +
    '<div class="panel-block"><h3>Tasks</h3>' +
    rtTable(
      ["Total", "Completed", "Completion rate", "Verification passed", "Verification failed", "Verification pending"],
      [
        [
          '<span class="num">' + fmtInt(tasks.total) + "</span>",
          '<span class="num">' + fmtInt(tasks.completed) + "</span>",
          '<span class="num' +
            (tasks.completion_rate === null ? " usage-null" : "") +
            '">' +
            (tasks.completion_rate === null || tasks.completion_rate === undefined
              ? "unavailable"
              : Math.round(tasks.completion_rate * 100) + "%") +
            "</span>",
          '<span class="num">' + fmtInt((tasks.verification || {}).passed) + "</span>",
          '<span class="num">' + fmtInt((tasks.verification || {}).failed) + "</span>",
          '<span class="num">' + fmtInt((tasks.verification || {}).pending) + "</span>",
        ],
      ],
    ) +
    "</div></div>"
  $("#rtUsageRefresh").onclick = () => renderRuntimeUsage()
}

// ---- emergency stop ----
function openRuntimeStop() {
  if (!runtimeSnap || !runtimeSnap.available || (!runtimeSnap.configured && !rtWithheldRuntime(runtimeSnap)?.canStop))
    return toast("The native runtime is not running for this project.")
  const epoch = projectEpoch
  let sent = false
  modal(
    "Stop the whole runtime?",
    '<p id="rtStopPrompt">Every agent is paused at its next safe point and the coordination loop halts. Model calls already accepted by a provider may still complete and bill. Deployed agents stay paused until you resume each one.</p>',
    "Confirm emergency stop",
    async function () {
      if (epoch !== projectEpoch || sent) return
      sent = true
      const prompt = $("#rtStopPrompt")
      const r = await api("/api/runtime/control", {
        method: "POST",
        body: JSON.stringify({ action: "emergency_stop" }),
      })
      if (epoch !== projectEpoch) return
      if (prompt && prompt.isConnected) closeModal()
      toast(cleanDisplayLine(r.message || "The stop request failed."))
      if (app.route === "chat" || app.route.startsWith("runtime-")) await views[app.route]()
      else await rtLoad()
    },
  )
}
`
