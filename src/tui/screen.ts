import type { TuiController } from "./controller.js"
import { pageInfo, text, views } from "./data.js"
import { unresolved } from "./recovery.js"
import { clean, fit, width, wrap } from "./text.js"

export const minColumns = 36
export const minRows = 10
export const tooSmall = (columns: number, rows: number) => columns < minColumns || rows < minRows
type Tone = "normal" | "accent" | "muted" | "error" | "focus" | "warn"
const codes: Record<Tone, string> = {
  normal: "",
  accent: "1;36",
  muted: "37",
  error: "1;31",
  focus: "1;30;46",
  warn: "1;33",
}
const offset = (index: number, count: number, space: number) =>
  Math.max(0, Math.min(index - Math.floor(space / 2), count - space))

function inputLine(value: string, columns: number, cursor = value.length) {
  const safe = clean(value)
  // Redact the entire value before clipping to the viewport, even mid-edit.
  const at = value === safe ? cursor : safe.length
  const before = safe.slice(0, at)
  const after = safe.slice(at)
  const budget = columns - 1 - Math.min(width(after.slice(0, columns)), Math.floor(columns / 3))
  let left = before
  if (width(left) > budget) {
    const tail = Array.from(left).slice(-Math.max(1, budget - 1))
    while (tail.length && width(tail.join("")) >= budget) tail.shift()
    left = "…" + tail.join("")
  }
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
  const state = stop === true ? "STOPPED" : stop === false ? "LOCAL" : "UNKNOWN"
  const title = " OPENCOMMS " + text(model.data.capabilities?.version, "")
  const brand = Math.min(width(title) + 1, 22)
  screen.push(
    cell(title, brand, "accent") +
      cell(" " + model.project, w - brand - state.length - 2) +
      cell(" " + state, state.length + 2, stop ? "error" : "accent"),
  )
  const tabs = views.map(
    (view, i) =>
      (model.selection.view === view ? "[" : " ") + (i + 1) + " " + view + (model.selection.view === view ? "]" : " "),
  )
  if (tabs.join("").length <= w)
    screen.push(
      tabs.map((tab, i) => cell(tab, tab.length, views[i] === model.selection.view ? "focus" : "muted")).join(""),
    )
  else {
    const compact = views
      .map((view, i) => (view === model.selection.view ? "[" + (i + 1) + " " + view + "]" : " " + (i + 1) + " "))
      .join("")
    screen.push(
      line(
        compact.length <= w
          ? compact
          : " " + (views.indexOf(model.selection.view) + 1) + " " + model.selection.view + "   ·   1–9 views",
        "accent",
      ),
    )
  }

  const modal = model.modal
  const recovery = model.selection.timeline === unresolved
  const room = h - 5
  let footer = " A actions   / search   ↵ inspect   R refresh   ? help   Q quit"
  const scrim = (title: string, tone: Tone = "accent") => screen.push(line(" " + title, tone))
  const body = (lines: string[], scroll: number) => {
    for (let i = 0; i < room; i++) screen.push(line(" " + (lines[scroll + i] ?? "")))
  }
  if (model.inputIssue) {
    scrim("Input rejected", "error")
    body(wrap([model.inputIssue], w - 2), 0)
    screen.push(line(" Esc review input   Ctrl+C quit", "accent"), line(" Input is paused.", "warn"))
    return screen
  }
  if (modal?.kind === "comparison") {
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
    const start = offset(modal.field, fields.length, room - 2)
    scrim(modal.action.title + "  ·  " + (modal.field + 1) + " / " + fields.length)
    const labelWidth = Math.min(Math.floor(w * 0.45), 34)
    for (let i = 0; i < room - 2; i++) {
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
          : value || (field.optional ? "optional" : "required")
      screen.push(
        cell((focus ? "> " : "  ") + field.label, labelWidth, focus ? "accent" : "normal") +
          cell(" " + display, w - labelWidth, focus ? "focus" : "normal"),
      )
    }
    screen.push(line(" " + active.label + (active.optional ? " · optional" : " · required"), "accent"))
    screen.push(
      line(
        active.options
          ? " ← → choose  ·  " + active.options.join(" / ")
          : active.list
            ? " Enter comma-separated values"
            : active.integer
              ? " Whole number  ·  " + active.integer.join("–")
              : " Enter plain text. Keep credentials out of this form.",
        "muted",
      ),
    )
    footer = modal.edit
      ? " Ctrl+S keep draft  Tab next  Esc back"
      : " Tab next   Ctrl+U clear   Ctrl+S review   Esc cancel"
  } else if (modal?.kind === "confirm" || modal?.kind === "info") {
    const confirm = modal.kind === "confirm"
    const lines = wrap(
      confirm
        ? [
            modal.action.warning ?? "Review this operator action before applying it.",
            "Project · " + model.project,
            ...(model.row ? ["Selection · " + model.row.title + " / " + model.row.id] : []),
            ...(modal.action.fields ?? []).flatMap((field, i) =>
              modal.values[i] ? [field.label + " · " + modal.values[i]] : [],
            ),
            ...(modal.action.review ?? []),
          ]
        : modal.lines,
      w - 2,
    )
    modal.scroll = Math.min(modal.scroll, Math.max(0, lines.length - room))
    const count = lines.length > room ? `  ·  ${modal.scroll + 1}–${modal.scroll + room}/${lines.length}` : ""
    scrim((confirm ? "Confirm · " + modal.action.title : modal.title) + count, confirm ? "warn" : "accent")
    body(lines, modal.scroll)
    footer = confirm
      ? " Type " + modal.word + " and Enter  > " + inputLine(modal.input, Math.max(8, w - modal.word.length - 23))
      : " ↑↓ scroll   PgUp / PgDn   Esc close"
    if (modal.kind === "info" && modal.recover) footer = " E edit body   Esc discard   ↑↓ scroll"
  } else {
    const split = w >= 90 && model.prefs.split && !!model.row
    const onlyDetail = !split && model.focus === "details" && !!model.row
    const left = split ? Math.max(34, Math.floor(w * 0.42)) : onlyDetail ? 0 : w
    const right = onlyDetail ? w : w - left - 3
    const rowHeight = room >= 8 ? 2 : 1
    const count = Math.max(1, Math.floor(room / rowHeight))
    const start = offset(model.index, model.rows.length, count)
    const details = split || onlyDetail ? wrap(model.details, right - 1) : []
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
    const detailHeader = (model.focus === "details" ? "> " : "  ") + (model.row?.title ?? "Details")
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
      const tone = selected && model.focus === "list" ? "focus" : selected ? "accent" : "normal"
      let list = ""
      if (!onlyDetail) {
        if (!item) list = cell(!i ? empty : "", left)
        else if (i % rowHeight === 0) {
          const badge = fit(item.badge, Math.min(18, Math.floor(left * 0.42)))
          list =
            cell((selected ? "> " : "  ") + item.title, left - width(badge) - 2, tone) +
            cell(" " + badge + " ", width(badge) + 2, tone)
        } else list = cell("  " + item.subtitle, left, selected ? "accent" : "muted")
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
    else if (quick) footer = " A actions   / search   " + quick + "   ? help"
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
  if (modal?.kind === "evidence") status = "N add  E edit  U revert  Esc back"
  if (modal?.kind === "comparison") status = "Esc back   Copy cannot be sent"
  if (modal?.kind === "confirm" && modal.draft) status = "Esc returns to this draft"
  if (modal?.kind === "confirm" && modal.action.command === "message_send" && modal.args.__workspace_epoch)
    status = "Ctrl+E edit   Esc discard"
  if (modal?.kind === "form" && modal.edit) status = "Local draft · no write yet"
  if (modal?.kind === "reader") {
    const label = modal.reader.historyLabel
    status = label
      ? label + (w < 58 ? " · Untrusted" : " · Untrusted records · Read only")
      : "Untrusted records · Esc closes the reader"
  }
  screen.push(line(footer, "accent"), line(" " + (model.notice || status), model.error ? "error" : "muted"))
  return screen
}
