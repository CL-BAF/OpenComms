import { sessionGrantLabel } from "../runtime/permission-review.js"
import { withheldRuntime } from "../runtime/startup-view.js"
import type { TuiController } from "./controller.js"
import { chatPanelLines, chatTranscript } from "./chat.js"
import { chatHold, date, entries, object, pageInfo, runtimeFacts, text, views } from "./data.js"
import { peerReview } from "./network-activity.js"
import { unresolved } from "./recovery.js"
import { networkLabel, sections } from "./network.js"
import { clean, clusterEnd, clusterStart, fit, hints, tail, width, wrap } from "./text.js"
import { fileReviewLayout, incompleteReview, requestReview } from "./runtime-permissions.js"

export const minColumns = 36
export const minRows = 10
export const tooSmall = (columns: number, rows: number) => columns < minColumns || rows < minRows
type Tone = "normal" | "accent" | "muted" | "error" | "focus" | "warn" | "selected"
const codes: Record<Tone, string> = {
  normal: "",
  accent: "1;36",
  // Bright black reads as dimmer than normal text on light and dark themes.
  muted: "90",
  error: "1;31",
  focus: "1;30;46",
  warn: "1;33",
  // Inverse video keeps the selected row visible while focus is in another pane.
  selected: "7",
}
const offset = (index: number, count: number, space: number) =>
  Math.max(0, Math.min(index - Math.floor(space / 2), count - space))

function inputLine(value: string, columns: number, cursor = value.length) {
  const safe = clean(value)
  // Redact the entire value before clipping to the viewport, even mid-edit.
  const raw = value === safe ? Math.min(Math.max(0, cursor), safe.length) : safe.length
  // The cursor sits between clusters, never inside a joined emoji, a flag or a base with its marks.
  const at = raw >= safe.length ? safe.length : clusterStart(safe, clusterEnd(safe, raw))
  const before = safe.slice(0, at)
  const after = safe.slice(at)
  const budget = columns - 1 - Math.min(width(after), Math.floor(columns / 3))
  const left = width(before) > budget ? tail(before, budget) : before
  return left + "▏" + fit(after, columns - width(left) - 1)
}

/** All control sequences originate in this renderer or the terminal lifecycle. */
export function render(model: TuiController, columns: number, rows: number, color = true): string[] {
  const w = Math.max(1, Math.min(500, columns) - 1),
    h = Math.max(1, Math.min(180, rows))
  const tint = (s: string, tone: Tone = "normal") =>
    color && model.prefs.color && codes[tone] ? `\x1b[${codes[tone]}m${s}\x1b[0m` : s
  const cell = (s: string, n: number, tone: Tone = "normal") => tint(fit(clean(s), n, true), tone)
  const line = (s: string, tone: Tone = "normal") => cell(s, w, tone)
  if (tooSmall(columns, rows))
    return Array.from({ length: h }, (_, i) =>
      line(i === 0 ? "OpenComms · enlarge terminal" : i === 1 ? "36 × 10 minimum · Q quit" : ""),
    )
  const screen: string[] = []
  const stop = model.data.capabilities?.coordination_stopped
  const network = model.selection.view === "Network"
  const providers = model.selection.view === "Providers"
  const state = providers
    ? model.data.providers
      ? "User"
      : "Unavailable"
    : network
      ? networkLabel(model.data.network)
      : stop === true
        ? "STOPPED"
        : stop === false
          ? "LOCAL"
          : "UNKNOWN"
  const title = providers
    ? " PROVIDERS"
    : network
      ? " NETWORK"
      : " OPENCOMMS " + text(model.data.capabilities?.version, "")
  const brand = Math.min(width(title) + 1, 22)
  screen.push(
    cell(title, brand, "accent") +
      cell(network || providers ? " All projects" : " " + model.project, w - brand - state.length - 2) +
      cell(" " + state, state.length + 2, stop ? "error" : "accent"),
  )
  const current = network ? (model.data.network?.section ?? "Network") : model.selection.view
  const available = network ? (model.data.network?.status.initialized ? sections : ["Setup"]) : views
  const tabs = available.map(
    (view, i) => (current === view ? "[" : " ") + i + " " + view + (current === view ? "]" : " "),
  )
  const waiting = current === "Chat" && !model.modal ? model.pendingPermissions().length : 0
  const policies = current === "Chat" && !model.modal && model.data.runtime_state?.available === true
  const permissions = object(model.data.runtime_state?.permissions)
  const warning =
    policies &&
    (permissions.recording_issue === true || permissions.storage_unverified === true || !!permissions.unsaved_policy)
  const shortcut = waiting
    ? warning
      ? `  Ctrl+G ${waiting} permission${waiting === 1 ? "" : "s"} · alert`
      : `  Ctrl+G view ${waiting} permission${waiting === 1 ? "" : "s"}`
    : warning
      ? "  Ctrl+G policy alert"
      : policies
        ? w >= 80
          ? "  Ctrl+G permissions  Ctrl+N Network"
          : "  Ctrl+G permissions"
        : network
          ? model.networkOnly
            ? ""
            : "  Ctrl+N project"
          : "  Ctrl+N Network"
  const navigationTone = waiting || warning ? "warn" : "accent"
  if (model.modal?.kind === "policy") {
    const selected = model.modal.reader.section
    const sections = ["history", "grants", "rules"]
    const labels = ["1 Decisions", "2 Grants", "3 Rules"]
    screen.push(
      " " +
        labels
          .map((label, i) =>
            sections[i] === selected ? tint("[" + label + "]", "focus") : " " + tint(label, "muted") + " ",
          )
          .join(""),
    )
  } else if (providers) screen.push(line(" Esc back   Ctrl+N Network   ? help", "accent"))
  else if (tabs.join("").length + shortcut.length <= w)
    screen.push(
      tabs.map((tab, i) => cell(tab, tab.length, available[i] === current ? "focus" : "muted")).join("") +
        tint(shortcut, navigationTone),
    )
  else {
    const compact = available.map((view, i) => (view === current ? "[" + i + " " + view + "]" : " " + i + " ")).join("")
    screen.push(
      line(
        compact.length + shortcut.length <= w
          ? compact + shortcut
          : " " + current + (network ? "  Tab sections" : shortcut),
        navigationTone,
      ),
    )
  }

  const modal = model.modal
  const recovery = model.selection.timeline === unresolved
  const room = h - 5
  let footer = " A actions   / search   ↵ inspect   R refresh   ? help   Q quit"
  let permissionHints = ""
  const scrim = (title: string, tone: Tone = "accent") => screen.push(line(" " + title, tone))
  const body = (lines: string[], scroll: number, count = room) => {
    // draw() clears every changed row. Padding a reviewed value back to its
    // estimated glyph width can itself wrap onto the next line on Windows.
    for (let i = 0; i < count; i++) screen.push(fit(" " + clean(lines[scroll + i] ?? ""), w))
  }
  // Only for rows from wrap(), which already cleaned the complete values.
  // Rechecking a fragment in isolation can hide part of an approved command.
  const wrappedBody = (lines: string[], scroll: number) => {
    for (let i = 0; i < room; i++) screen.push(" " + (lines[scroll + i] ?? ""))
  }
  if (model.networkPending) {
    scrim(model.networkPending, "accent")
    const checking = model.networkPending === "Checking permission request"
    body(
      wrap(
        model.networkPending === "Reading runtime permissions"
          ? ["Checking the current project. No changes are being made."]
          : checking
            ? ["Reading the request. No decision has been sent."]
            : ["Request sent. Wait for the result.", "", "Leaving this terminal cannot undo a request."],
        w - 2,
      ),
      0,
    )
    screen.push(line(" Input paused until the result", "warn"), line(" Ctrl+C exits after this request", "muted"))
    return screen
  }
  if (model.inputIssue) {
    scrim("Input rejected", "error")
    body(wrap([model.inputIssue], w - 2), 0)
    screen.push(line(" Esc review input   Ctrl+C quit", "accent"), line(" Input is paused.", "warn"))
    return screen
  }
  if (modal?.kind === "connections") {
    const p = modal.picker
    if (p.profile) {
      const lines = wrap(p.lines, w - 2)
      p.scroll = Math.min(p.scroll, Math.max(0, lines.length - room))
      const counter =
        lines.length > room ? " " + (p.scroll + 1) + "–" + (p.scroll + room) + "/" + lines.length + " " : ""
      screen.push(
        cell(" " + p.status.clients[p.profile.client] + " · " + p.agent.name, w - counter.length, "accent") + counter,
      )
      body(lines, p.scroll)
      footer = w < 54 ? " C copy  End export  Esc back" : " C copy   ↑↓ scroll   Esc back   End export command"
    } else {
      const matches = p.choices
      const start = offset(p.index, matches.length, room)
      scrim("Connect " + p.agent.name + " · " + matches.length + " clients")
      for (let i = 0; i < room; i++) {
        const idx = i + start,
          choice = matches[idx]
        screen.push(
          line(
            choice ? (idx === p.index ? "> " : "  ") + choice[1] : !matches.length && !i ? " No matching client" : "",
            choice && idx === p.index ? "focus" : "normal",
          ),
        )
      }
      footer = " ↑↓ select   Enter view   Esc back"
    }
  } else if (modal?.kind === "comparison") {
    const copy = model.comparison
    const lines = copy?.page(w - 2, room, (line) => model.keepEvidence(line, copy.epoch)) ?? [
      "Project changed. Draft copy cleared.",
    ]
    scrim(copy?.heading ?? "Draft unavailable", "warn")
    body(lines, copy?.scroll ?? 0)
    footer = w < 60 ? " ←→ entry  ↑↓ scroll  D discard" : " ← → entry   ↑ ↓ scroll   PgUp / PgDn   D discard   Esc back"
  } else if (modal?.kind === "reader" || modal?.kind === "evidence") {
    const reader = modal.kind === "reader" ? modal.reader : modal.draft
    const lines = reader.page(w - 2, room)
    const position = lines.length > room ? " · " + (reader.scroll + 1) + "/" + lines.length : ""
    scrim(reader.heading + position)
    body(lines, reader.scroll)
    if (modal.kind === "reader") {
      const history = (modal.reader.hasOlder ? " O older" : "") + (modal.reader.hasNewer ? " N newest" : "")
      footer =
        history + (w < history.length + 53 ? " Tab ←→ ↑↓ Esc" : "  Tab section   ← → record   ↑ ↓ scroll   Esc close")
    } else footer = " Tab group  ←→ item  Ctrl+S review  ↑↓ scroll"
  } else if (modal?.kind === "commands") {
    const matches = model.palette
    const start = offset(modal.index, matches.length, room)
    scrim("Actions  /  " + inputLine(modal.input, w - 14))
    for (let i = 0; i < room; i++) {
      const n = i + start,
        item = matches[n]
      const prefix = (n === modal.index ? "> " : "  ") + (item?.key?.toUpperCase() ?? "") + "  "
      screen.push(
        line(
          item ? prefix + item.title : !matches.length && !i ? " No matching action" : "",
          item && n === modal.index ? "focus" : "normal",
        ),
      )
    }
    footer = " ↑↓ select   Enter open   Esc cancel"
  } else if (modal?.kind === "search") {
    scrim(recovery ? "Search this page of held deliveries" : "Search " + model.heading)
    body([inputLine(modal.input, w - 2), "", "Enter applies the filter. Esc keeps the previous search."], 0)
    footer = " Enter apply   Ctrl+U clear   Esc cancel"
  } else if (modal?.kind === "form") {
    const fields = modal.action.fields!
    const active = fields[modal.field]!
    const guide = modal.action.network?.guide || modal.action.provider
    const requirement = (field: typeof active) =>
      field.optional ? (modal.action.provider?.kind === "price" ? "required to save" : "optional") : "required"
    const hint = active.hints?.[active.options?.indexOf(modal.values[modal.field] ?? "") ?? -1] ?? active.help
    const help = hint ? wrap([hint], w - 2) : []
    const helpRows = guide ? Math.max(1, Math.min(3, help.length, room - 3)) : 1
    const slots = room - 1 - helpRows
    const start = offset(modal.field, fields.length, slots)
    scrim(modal.action.title + "  ·  " + (modal.field + 1) + " / " + fields.length)
    const labelWidth = Math.min(Math.floor(w * 0.45), 34)
    for (let i = 0; i < slots; i++) {
      const idx = i + start,
        field = fields[idx],
        focus = idx === modal.field
      if (!field) {
        screen.push(line(""))
        continue
      }
      const value = modal.values[idx] ?? ""
      const display =
        focus && !field.options
          ? inputLine(value, w - labelWidth - 2, modal.cursor)
          : (field.labels?.[field.options?.indexOf(value) ?? -1] ?? value) || requirement(field)
      screen.push(
        cell((focus ? "> " : "  ") + field.label, labelWidth, focus ? "accent" : "normal") +
          cell(" " + display, w - labelWidth, focus ? "focus" : "normal"),
      )
    }
    const choice = active.options?.indexOf(modal.values[modal.field] ?? "") ?? -1
    screen.push(
      line(
        (guide && active.options ? " ← → " + (choice + 1) + "/" + active.options.length + "  " : " ") +
          active.label +
          " · " +
          requirement(active),
        "accent",
      ),
    )
    if (guide) {
      const fallback = active.options
        ? "Use the left and right arrows to choose."
        : "Keep credentials out of this form."
      for (let i = 0; i < helpRows; i++) screen.push(line(" " + (help[i] ?? fallback), "muted"))
    } else
      screen.push(
        line(
          active.options
            ? " ← → choose  ·  " + active.options.join(" / ")
            : active.list
              ? " Enter comma-separated values"
              : active.numeric
                ? (active.numeric[2] === 1 ? " Whole number" : " Number") +
                  " · " +
                  active.numeric[0] +
                  "–" +
                  active.numeric[1]
                : " Enter plain text. Keep credentials out of this form.",
          "muted",
        ),
      )
    footer =
      modal.action.provider?.kind === "preset" ||
      modal.action.provider?.kind === "models" ||
      modal.action.provider?.kind === "price-list"
        ? " ← → choose  Enter use  Esc back"
        : modal.edit
          ? " Ctrl+S keep draft  Tab next  Esc back"
          : guide
            ? " Tab next   Ctrl+S review   Esc cancel   Ctrl+U clear"
            : " Tab next   Ctrl+U clear   Ctrl+S review   Esc cancel"
  } else if (modal?.kind === "policy") {
    const reader = modal.reader
    const lines = reader.lines(w - 2, room)
    const more = lines.length > room ? "  " + (reader.scroll + 1) + "/" + lines.length : ""
    scrim(reader.title + more, reader.warning.length || !reader.available ? "warn" : "accent")
    wrappedBody(lines, reader.scroll)
    footer =
      reader.editing !== undefined
        ? " Enter find  Ctrl+U clear  Esc back"
        : " " +
          [reader.canRevoke ? "X revoke" : "", reader.canSave ? "S save" : "", "R refresh"].filter(Boolean).join("  ")
  } else if (modal?.kind === "confirm" || modal?.kind === "info") {
    const confirm = modal.kind === "confirm"
    let skipped = false
    let incomplete = false
    const evidence = confirm
      ? modal.action.network?.guide.evidence?.map((item) => ({ ...item, ...peerReview(item.framed) }))
      : undefined
    // Prefix every wrapped peer line, including continuations. The confirmation verb stays
    // in the fixed header, outside anything a coordinator or a worker can supply.
    const reports = evidence
      ? [
          "",
          "Untrusted peer content",
          ...evidence.flatMap((item) => [
            item.label + (item.at === undefined ? "" : " · " + date(item.at)),
            ...wrap([item.text], w - 2, undefined, new Set([0]), true),
          ]),
          "End of peer content",
          "",
        ]
      : []
    const review = confirm
      ? modal.action.provider || modal.permission || modal.policy
        ? (modal.action.review ?? [])
        : modal.action.network
          ? [
              ...(modal.action.review ?? []),
              ...reports,
              ...(modal.action.network.guide.caution ? [modal.action.network.guide.caution] : []),
              "",
              modal.action.network.guide.description,
            ]
          : [
              modal.action.warning ?? "Review this operator action before applying it.",
              "Project · " + model.project,
              ...(model.row ? ["Selection · " + model.row.title + " / " + model.row.id] : []),
              ...(modal.action.fields ?? []).flatMap((field, i) =>
                modal.values[i] ? [field.label + " · " + modal.values[i]] : [],
              ),
              ...(modal.action.review ?? []),
            ]
      : modal.lines
    const quote = confirm ? modal.action.reviewQuote : undefined
    const file = confirm && modal.fileReview && quote ? fileReviewLayout(modal, w - 2, review, quote) : undefined
    const lines =
      file?.lines ??
      (quote
        ? wrap([...review, ...quote], w - 2, undefined, new Set(quote.map((_, i) => review.length + i)), true)
        : wrap(review, w - 2))
    modal.scroll = Math.min(modal.scroll, Math.max(0, lines.length - room))
    const count = lines.length > room ? `  ·  ${modal.scroll + 1}–${modal.scroll + room}/${lines.length}` : ""
    if (confirm && (modal.action.network || modal.coverage)) {
      const actionTitle = evidence
        ? modal.word[0]!.toUpperCase() + modal.word.slice(1) + " · Untrusted"
        : modal.action.title
      const title = "Confirm · " + actionTitle
      let counter = lines.length > room ? ` ${modal.scroll + 1}–${modal.scroll + room}/${lines.length} ` : ""
      if (evidence && counter && width(actionTitle) + 1 + width(counter) > w)
        counter = ` ${modal.scroll + room}/${lines.length}`
      const available = w - width(counter)
      const titleFits = width(title) < w - (counter ? String(lines.length).length * 3 + 4 : 0)
      screen.push(cell(" " + (titleFits ? title : actionTitle), available, "warn") + tint(counter, "accent"))
      modal.reviewNext = modal.scroll + room < lines.length ? modal.scroll + room - 1 : undefined
      if (modal.coverage) {
        // End and page jumps are useful for navigation. Neither proves that the intervening
        // evidence was ever presented. Reflow invalidates the old line numbers.
        if (modal.coverage.width !== w) {
          modal.coverage = { width: w, through: 0 }
          modal.input = ""
        }
        const shown = modal.coverage
        incomplete =
          file?.incomplete ??
          (evidence?.some((item) => item.hidden) || incompleteReview([...review, ...(quote ?? [])], lines))
        if (incomplete) modal.reviewNext = modal.scroll
        else if (modal.scroll > shown.through) {
          skipped = true
          modal.reviewNext = Math.max(0, shown.through - 1)
        } else shown.through = Math.max(shown.through, modal.scroll + room)
      }
      if (modal.reviewNext !== undefined) modal.input = ""
    } else scrim((confirm ? "Confirm · " + modal.action.title : modal.title) + count, confirm ? "warn" : "accent")
    wrappedBody(lines, modal.scroll)
    footer = confirm
      ? incomplete
        ? " Hidden text · Esc back"
        : skipped
          ? " Enter reviews skipped lines"
          : modal.reviewNext !== undefined
            ? " Enter next   ↑↓ scroll   End last"
            : w < 46 && (modal.action.network || modal.coverage)
              ? " Type " + modal.word + " ↵ > " + inputLine(modal.input, w - modal.word.length - 11)
              : " Type " +
                modal.word +
                " and Enter  > " +
                inputLine(modal.input, Math.max(8, w - modal.word.length - 23))
      : " ↑↓ scroll   PgUp / PgDn   Esc close"
    if (modal.kind === "info" && modal.recover) footer = " E edit body   Esc discard   ↑↓ scroll"
    if (modal.kind === "info" && modal.deployment) footer = " R check settings   Esc discard"
    if (modal.kind === "info" && modal.setup)
      footer = modal.setup.prompt
        ? (w < 47 ? " C copy   P " : " C copy prompt   P ") +
          (modal.setup.preview ? "steps" : "preview") +
          "   E edit   Esc   ↑↓ scroll"
        : " E edit   ↑↓ scroll   Esc close"
  } else if (modal?.kind === "permission") {
    const { problem, quotes, choices } = modal.fileReview?.details ?? requestReview(modal.request, model.project)
    const pending = model.pendingPermissions()
    const index = pending.findIndex((r) => r.id === modal.request.id)
    const items = problem ? [problem] : quotes
    const rows =
      modal.fileReview && !problem
        ? fileReviewLayout(modal, w - 2, [], quotes).lines
        : wrap(items, w - 2, undefined, problem ? undefined : new Set(items.map((_, i) => i)), true)
    const warnings = [
      ...(permissions.unsaved_policy ? ["This decision also saves active restrictions. Check Permissions first."] : []),
      ...(permissions.recording_issue ? ["A record or notification may be incomplete."] : []),
      ...(model.error && model.notice ? ["Notice · " + model.notice] : []),
    ]
    const lines = warnings.length ? [...wrap(warnings, w - 2), ...rows] : rows
    modal.scroll = Math.min(modal.scroll, Math.max(0, lines.length - room))
    const counter = pending.length > 1 ? " ←→ " + (index < 0 ? "?" : String(index + 1)) + "/" + pending.length : ""
    scrim("Permission" + counter + " · untrusted", "warn")
    wrappedBody(lines, modal.scroll)
    const keys = [
      "D deny",
      choices.has("o") ? "O once" : "",
      choices.has("s")
        ? "S " + sessionGrantLabel(modal.request.category).toLowerCase() + (w >= 44 ? " (session)" : "")
        : "",
      choices.has("c") ? "C scope" : "",
      choices.has("a") ? "A always" : "",
    ].filter(Boolean)
    const split = width(" " + keys.join("  ")) > w
    footer = " " + (split ? keys.slice(0, 3) : keys).join("  ")
    permissionHints =
      " " + [...(split ? keys.slice(3) : []), "Esc later", ...(lines.length > room ? ["↑↓"] : [])].join("  ")
  } else if (
    providers &&
    model.data.providers?.items.length === 0 &&
    model.focus === "list" &&
    !model.selection.search
  ) {
    scrim("No providers yet", "focus")
    body(
      wrap(
        [
          "N   Add a model server",
          "Choose Ollama, llama.cpp, vLLM or another supported API.",
          "",
          "Review the address and credential source before saving. Only a manual check contacts the server during setup.",
          "",
          "Messaging and MCP work without a provider.",
        ],
        w - 2,
      ),
      0,
    )
  } else if (network && !model.data.network) {
    scrim("Network unavailable", "error")
    body(
      wrap(
        [
          ...model.data.issues,
          "",
          "The network controls are unavailable until the node can be read. Preserve existing files before recovery.",
        ],
        w - 2,
      ),
      0,
    )
  } else if (
    network &&
    model.data.network &&
    !model.data.network.status.initialized &&
    model.focus === "list" &&
    !model.selection.search
  ) {
    const pending = model.data.network.status.pending_setup
    const action = pending ? "Finish setup" : "Create node"
    scrim(pending ? "Continue interrupted setup" : "Set up this computer", "focus")
    const lines = wrap(
      [
        ...(pending
          ? ["Check the saved name, address and folder before finishing setup."]
          : ["One private node connects agents across your projects."]),
        "",
        "N   " + action,
        "",
        "The listener starts only when you choose. The default address works on this computer only.",
        "",
        "After setup",
        "1. Register each agent and get its connection settings.",
        "2. Create a channel and choose who can read or write.",
        "3. Start the listener to let your agents connect.",
        "",
        "No project files or permissions are shared.",
        "Enter shows the profile folder.",
      ],
      w - 2,
    )
    for (let i = 0; i < room; i++)
      screen.push(line(" " + (lines[i] ?? ""), lines[i]?.startsWith("N   ") ? "accent" : "normal"))
    footer = " N " + action + "   P Providers   Enter details   ? help"
  } else if (model.selection.view === "Chat") {
    const rt = object(model.data.runtime_state)
    const panel = model.chat.sidePanel && w >= 90
    const left = panel ? w - 43 : w
    const facts = runtimeFacts(model.data)
    const hold = chatHold(model.data, facts)
    const hidden = withheldRuntime(rt)
    if (hidden) {
      scrim(hidden.title, "warn")
      body(
        wrap([hidden.signal, ...(hidden.canStop ? ["Ctrl+P → Stop all agents"] : []), hidden.action], w - 2),
        0,
        room - 1,
      )
    } else if (
      facts.kind === "idle" &&
      !facts.configured &&
      !facts.waiting &&
      !facts.waitingUnknown &&
      rt.settings_unavailable === undefined &&
      rt.startup_pending !== true
    ) {
      // Network works independently of Chat. Never replace a queue or recovery warning.
      scrim("Get started", "focus")
      const providersSaved = entries(object(rt.settings).providers).length > 0
      const guide = wrap(
        [
          "Ctrl+N   Open Network",
          "Connect agents across projects without a model.",
          "",
          "Chat in this project",
          providersSaved ? "Choose a model for the master agent." : "No provider or master is configured.",
          "Use the palette (Ctrl+P) for each step.",
          "",
          providersSaved
            ? "1. Provider settings · Review your saved providers."
            : "1. Provider settings · Add a local or hosted model server.",
          "2. Set master provider and model",
          "3. Start native runtime",
          "",
          "Provider charges may apply when the runtime starts.",
        ],
        w - 2,
      )
      for (let i = 0; i < room - 1; i++) {
        const row = guide[i] ?? ""
        screen.push(line(" " + row, row.startsWith("Ctrl+N") || row === "Chat in this project" ? "accent" : "normal"))
      }
    } else if (facts.kind !== "active") {
      // What is true is said plainly, with the one valid next step. Nothing here starts anything.
      const setup =
        "No provider or master is configured. Set one via the palette (Ctrl+P) → Set master provider and model."
      const lines =
        facts.kind === "idle"
          ? [
              "The native runtime is not running in this project.",
              ...(facts.configured ? [] : ["", setup]),
              ...(facts.waiting || facts.waitingUnknown
                ? [
                    "",
                    (facts.waitingUnknown
                      ? "Some stored messages"
                      : facts.waiting + " stored message" + (facts.waiting === 1 ? "" : "s")) +
                      " from an earlier run will be delivered when it starts.",
                  ]
                : []),
              "",
              ...(facts.configured && !hold ? ["Provider charges may apply."] : []),
              "Ctrl+P → Start native runtime.",
            ]
          : facts.kind === "stopped"
            ? [
                "This project is stopped. Nothing was started.",
                "",
                "Resume it first, then start the native runtime (Ctrl+P).",
              ]
            : facts.kind === "owned"
              ? [
                  "Another OpenComms process owns this project's native runtime.",
                  "",
                  "Use that console, or stop it first. This view does not take it over.",
                ]
              : facts.kind === "unreadable"
                ? [
                    "The native runtime's stored state cannot be read safely. It was left untouched.",
                    "",
                    "Inspect the project's runtime folder before starting it.",
                  ]
                : [
                    "The native runtime is not available" + (facts.reason ? ": " + facts.reason : "."),
                    ...(facts.configured ? [] : ["", setup]),
                    "",
                    "This screen refreshes automatically.",
                  ]
      scrim("Native runtime", "warn")
      body(wrap(lines, w - 2), 0, room - 1)
      footer = " Enter starts and sends  " + (w < 36 ? "Ctrl+C" : "Ctrl+C quit")
    } else if (rt.configured !== true) {
      scrim("Native runtime", "warn")
      body(
        wrap(
          [
            "No provider or master is configured.",
            "",
            "Set one via the palette (Ctrl+P) → Set master provider and model,",
            "or use the opencomms runtime commands (see docs/RUNTIME.md).",
          ],
          w - 2,
        ),
        0,
        room - 1,
      )
    } else {
      const items = entries(model.data.runtime_transcript?.items ?? [])
      const allLines = chatTranscript(items, left - 1, model.chat.turnActive, model.chat.pendingText)
      if (rt.startup_pending === true) {
        allLines.push(
          "Startup incomplete",
          rt.emergency_stopped === true || rt.project_stop === true
            ? "Stopped. Check agents first."
            : rt.settings_unavailable !== undefined
              ? "Check runtime settings."
              : "Ctrl+P → Start native runtime",
        )
      }
      // Active Chat uses the usual title row for the transcript. The input
      // row still fits below it even in a ten-line window.
      const transcriptRoom = room
      const total = allLines.length
      const maxScroll = Math.max(0, total - transcriptRoom)
      const scroll = Math.min(model.chat.scroll, maxScroll)
      const start = Math.max(0, total - transcriptRoom - scroll)
      const visible = allLines.slice(start, start + transcriptRoom)
      const panelLines = panel ? chatPanelLines(rt, 40) : []
      for (let i = 0; i < transcriptRoom; i++) {
        const tLine = visible[i] ?? ""
        const pLine = panelLines[i] ?? ""
        screen.push(
          panel ? cell(" " + tLine, left) + cell(" │ ", 3, "muted") + cell(pLine, w - left - 3) : line(" " + tLine),
        )
      }
      footer =
        model.chat.sendState === "uncertain"
          ? " ⚠ send unconfirmed · check the transcript · edit the draft to continue"
          : w < 80
            ? " ↵ send  \\↵ line  Ctrl+C quit"
            : " Enter send   \\ Enter or Alt+Enter new line   Ctrl+C quit"
    }
    // The editor remains visible on idle and unavailable projects too.
    screen.push(line(" " + inputLine(model.chat.input.replace(/\n/g, "↵"), w - 1, model.chat.cursor), "focus"))
    if (hold) footer = " Draft only  Ctrl+C quit"
  } else {
    const split = w >= 90 && model.prefs.split && !!model.row
    const onlyDetail = !split && model.focus === "details" && !!model.row
    const left = split ? Math.max(34, Math.floor(w * 0.42)) : onlyDetail ? 0 : w
    const right = onlyDetail ? w : w - left - 3
    const rowHeight = room >= 8 ? 2 : 1
    const count = Math.max(1, Math.floor(room / rowHeight))
    const start = offset(model.index, model.rows.length, count)
    const details = split || onlyDetail ? wrap(model.details, right - 1, undefined, model.row?.quoted, true) : []
    model.scroll = Math.min(model.scroll, Math.max(0, details.length - room))
    const filter = model.selection.search
      ? "  / " + model.selection.search
      : Object.keys(model.filters).length
        ? " · filtered"
        : ""
    const listHeader = ` ${model.heading}  ${model.rows.length ? model.index + 1 : 0}/${model.rows.length}${filter}`
    const empty = !recovery
      ? " No matching items. A opens actions."
      : !model.data.messages_list
        ? " Recovery unavailable. Refresh."
        : model.selection.search
          ? " No matches on this page."
          : model.selection.pages?.length
            ? " No older records. L for latest."
            : " No unresolved deliveries."
    const detailHeader =
      (model.focus === "details" ? "> " : "  ") +
      (network && model.row?.value.untrusted ? "Untrusted · " : "") +
      (model.row?.title ?? "Details")
    const scrollLabel = details.length > room ? ` ${model.scroll + 1}/${details.length} ` : ""
    const detailCell = () =>
      cell(detailHeader, right - scrollLabel.length, model.focus === "details" ? "focus" : "accent") +
      cell(scrollLabel, scrollLabel.length, "accent")
    screen.push(
      onlyDetail
        ? detailCell()
        : cell(listHeader, left, model.focus === "list" ? "focus" : "accent") + (split ? "   " + detailCell() : ""),
    )
    for (let i = 0; i < room; i++) {
      const idx = start + Math.floor(i / rowHeight)
      const item = idx < start + count ? model.rows[idx] : undefined
      const selected = idx === model.index
      const tone: Tone = selected ? (model.focus === "list" ? "focus" : "selected") : "normal"
      let list = ""
      if (!onlyDetail) {
        if (!item) list = cell(!i ? empty : "", left)
        else if (i % rowHeight === 0) {
          const badge = fit(item.badge, Math.min(18, Math.floor(left * 0.42)))
          list =
            cell((selected ? "> " : "  ") + item.title, left - width(badge) - 2, tone) +
            cell(" " + badge + " ", width(badge) + 2, tone)
        } else list = cell("  " + item.subtitle, left, selected ? tone : "muted")
      }
      screen.push(
        list +
          (split ? cell(" │ ", 3, "muted") : "") +
          (split || onlyDetail ? cell(" " + (details[model.scroll + i] ?? ""), right) : ""),
      )
    }
    const palette = model.palette
    const quick = palette
      .filter((a) => a.key && !a.local?.match(/help|refresh/) && a.key !== "!")
      .slice(0, 2)
      .map((a) => a.key!.toUpperCase() + " " + a.title)
      .join("   ")
    if (model.focus === "details") footer = " ↑↓ scroll   ← list   A actions   Esc back   Q quit"
    else if (quick)
      footer = network
        ? " A actions   " + quick + "   / search   ? help"
        : " A actions   / search   " + quick + "   ? help"
    if (palette.some((a) => a.local === "evidence"))
      footer = " A actions   E evidence   I records   / search   ? help   Q quit"
    if (model.selection.view === "Tasks" && palette.some((a) => a.key === "v"))
      footer = " V draft copy  I records  A actions   / search   ? help"
    if (model.selection.timeline) footer = " Esc back   A actions   / search   " + quick
    const page = pageInfo(model.selection, model.data)
    if (recovery) {
      const more = (page?.next ? " [ older" : "") + (page && page.number > 1 ? " ] newer  L latest" : "")
      footer =
        model.focus === "details" && model.row
          ? " ↑↓ scroll  ← list  A actions  Esc back"
          : more
            ? " A actions" + more + "  Enter details  / filter page  Esc back"
            : " A actions" + (model.row ? "  Enter details" : "") + "  Esc back  / filter page  R refresh"
    } else if (page)
      footer =
        (page.next === undefined ? "" : " [ older  ") +
        (page.number > 1 ? " ] newer   L latest  " : "") +
        " A actions   / search   Esc back"
    if (w < 60 && palette.some((a) => a.local === "unresolved")) footer = " D Unresolved deliveries  A actions"
  }
  let status = modal
    ? " Esc cancels without applying changes"
    : " Tab next view   ↑↓ move   R refresh   ! stop / resume   Q quit"
  if (current === "Chat" && !modal)
    status =
      (warning ? " Ctrl+P inspect permissions" : " Ctrl+P actions   Tab views") +
      (model.data.runtime_state?.available === true ? "   Ctrl+B panel   PgUp/PgDn scroll" : "")
  if (network && !modal) {
    status = model.data.network?.status.initialized
      ? " ! " +
        (model.data.network.status.paused ? "resume" : "pause") +
        (sections.length > 1 ? "   Tab sections" : "") +
        (typeof model.row?.value.room === "string" ? "   Enter open   → details" : "   ↑↓ move   Enter details") +
        "   R refresh   Q quit"
      : " A actions   R refresh   Q quit"
    if (!model.data.network) {
      footer = " R retry   P Providers   Enter details   Q quit"
      status = model.networkOnly ? " ? help" : " Ctrl+N project   ? help"
    }
    const tasks = model.data.network?.tasks
    if (model.data.network?.section === "Setup" && model.data.network.status.initialized && model.focus === "list")
      footer = " P Providers  " + footer
    const records = model.data.network?.history ?? tasks
    if (records) {
      const pageKeys = (records.next ? " [ older  " : "") + (records.previous.length ? " ] newer  L newest  " : "")
      const keys = tasks
        ? model.palette.flatMap((action) => {
            switch (action.key) {
              case "v":
                return [action.network?.guide.fixed.decision === "approve" ? "V approve" : "V accept"]
              case "x":
                return ["X cancel"]
              case "m":
                return ["M coordinator"]
              case "u":
                return ["U remove"]
              default:
                return []
            }
          })
        : []
      footer =
        (keys.length ? " " + keys.join("  ") + "  " : "") +
        pageKeys +
        (tasks ? " F filter  " : "") +
        " B channels  A actions  / search page"
      status =
        model.focus === "details"
          ? (model.row?.value.untrusted ? " Untrusted  " : " ") + "↑↓ scroll   ← list   Q quit"
          : (tasks ? " A actions  " : " Read only  ") +
            " Enter details   ! " +
            (model.data.network?.status.initialized && model.data.network.status.paused ? "resume" : "pause") +
            "   R refresh   Q quit"
      if (tasks && model.row?.value.withheld && model.focus === "list") status = " Hidden text · Enter for details"
      if (records.error) footer = (records.previous.length ? " L newest  " : " ") + "Enter details  B channels"
    }
  }
  if (providers && !modal) {
    const keys = new Set(model.palette.map((a) => a.key))
    const shortcuts = [
      keys.has("n") ? "N add" : "",
      keys.has("t") ? "T test" : "",
      keys.has("m") ? "M master" : "",
      keys.has("p") ? "P prices" : "",
      keys.has("c") ? "C context" : "",
      keys.has("e") ? "E edit" : "",
      keys.has("x") ? "X remove" : "",
    ].filter(Boolean)
    footer =
      model.focus === "details"
        ? " ↑↓ scroll  ← list  A actions"
        : " " + [...shortcuts, "A actions", "Enter details", "/ search"].join("  ")
    status = " R refresh   Esc back   Q quit"
  }
  if (modal?.kind === "confirm" && (modal.action.network || modal.action.provider))
    status =
      modal.word === "cancel task"
        ? " Esc back · Keep this task"
        : modal.reviewNext !== undefined
          ? (modal.action.fields?.length ? " Ctrl+E edit   " : " ") + "Esc cancel   All projects"
          : w < 48
            ? " ↑↓ scroll  Esc  " + (modal.action.fields?.length ? "Ctrl+E edit" : "")
            : (modal.action.fields?.length ? " Ctrl+E edit   " : " ") + "Esc cancel   ↑↓ scroll   All projects"
  if (modal?.kind === "evidence") status = "N add  E edit  U revert  Esc back"
  if (modal?.kind === "comparison") status = "Esc back   Copy cannot be sent"
  if (modal?.kind === "confirm" && modal.draft) status = "Esc returns to this draft"
  if (modal?.kind === "confirm" && modal.action.deployment) status = " Ctrl+E edit   Esc discard   ↑↓ scroll"
  if (modal?.kind === "confirm" && (modal.permission || modal.policy)) status = " Esc back   ↑↓ scroll   Untrusted"
  if (modal?.kind === "permission") status = permissionHints
  if (modal?.kind === "policy")
    status =
      modal.reader.editing !== undefined
        ? " Find  " + inputLine(modal.reader.editing, w - 8)
        : " ←→ entry  ↑↓ scroll  / find  Esc"
  if (modal?.kind === "confirm" && modal.action.command === "message_send" && modal.args.__workspace_epoch)
    status = "Ctrl+E edit   Esc discard"
  if (modal?.kind === "form" && modal.edit) status = "Local draft · no write yet"
  if (network && modal?.kind === "info") status = " Esc closes this view"
  if (modal?.kind === "connections")
    status = modal.picker.profile
      ? " Local settings · Keep private"
      : " Search  " + inputLine(modal.picker.query, w - 10)
  if (modal?.kind === "reader") {
    const label = modal.reader.historyLabel
    status = label
      ? label + (w < 58 ? " · Untrusted" : " · Untrusted records · Read only")
      : "Untrusted records · Esc closes the reader"
  }
  // Hints that do not fit are dropped whole (the later ones first), never cut through a key name.
  const whole = (value: string) => (width(value) <= w ? value : hints(value.trim().split(/\s{2,}/), w))
  screen.push(
    line(whole(footer), "accent"),
    line(
      modal?.kind !== "permission" && model.notice && (!network || model.data.network)
        ? " " + model.notice
        : whole(status),
      model.error && modal?.kind !== "permission" ? "error" : "muted",
    ),
  )
  return screen
}
