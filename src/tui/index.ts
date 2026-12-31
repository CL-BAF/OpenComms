/** Keyboard-first local operator interface. A redirected process must use the scriptable CLI. */
import { emitKeypressEvents, type Key } from "node:readline"
import { PassThrough } from "node:stream"
import { openCoordinator } from "./backend.js"
import { fieldLimit, TuiController, type Stroke } from "./controller.js"
import { render, tooSmall } from "./screen.js"
import { clean } from "./text.js"
import type { View } from "./data.js"

export interface TuiOptions {
  /** null allows only user-level setup screens. Never infer a project in that mode. */
  projectDir: string | null
  refreshMs?: number
  color?: boolean
  input?: NodeJS.ReadStream
  output?: NodeJS.WriteStream
  error?: NodeJS.WritableStream
  signal?: AbortSignal
  /** The view shown first. The conversation with the master by default. */
  view?: View
}

const enterScreen = "\x1b[?1049h\x1b[?25l\x1b[?2004h\x1b[2J\x1b[H"
const leaveScreen = "\x1b[0m\x1b[?2004l\x1b[?25h\x1b[?1049l"

export async function runTui(options: TuiOptions): Promise<number> {
  const input = options.input ?? process.stdin
  const output = options.output ?? process.stdout
  const error = options.error ?? process.stderr
  if (!input.isTTY || !output.isTTY || typeof input.setRawMode !== "function") {
    error.write("opencomms tui needs an interactive terminal. Use opencomms status for redirected output.\n")
    return 2
  }
  if (options.signal?.aborted) return 130
  const raw = !!input.isRaw
  const paused = input.readableFlowing !== true
  const decoder = new PassThrough()
  const color = options.color ?? (process.env.NO_COLOR === undefined && process.env.TERM !== "dumb")
  let backend: Awaited<ReturnType<typeof openCoordinator>> | undefined
  let controller: TuiController | undefined
  let entered = false,
    awaitingNetwork = false,
    ignoreEscape = false,
    rawSet = false,
    done = false,
    blocked = false,
    scheduled = false,
    dirty = false
  // A bracketed paste belongs to the screen where it began. Keep the boundary
  // even after discarding its contents, so a late tail cannot act as shortcuts.
  let paste: "discard" | { text: string; overflow: boolean } | undefined
  let previous: string[] = []
  let timer: NodeJS.Timeout | undefined
  let active: Promise<void> | undefined
  const queue: Stroke[] = []
  let code = 0
  let complete: () => void
  const finished = new Promise<void>((resolve) => {
    complete = resolve
  })
  const columns = () => output.columns || 80
  const rows = () => output.rows || 24
  function finish(status: number) {
    if (done) return
    done = true
    code = status
    complete()
  }
  const interrupt = () => finish(130)
  const failed = () => finish(1)
  function draw() {
    if (done || !controller || blocked) return
    const frame = render(controller, columns(), rows(), color)
    const changed = frame.map((line, i) => (line === previous[i] ? "" : `\x1b[${i + 1};1H\x1b[2K${line}`)).join("")
    previous = frame
    if (changed && !output.write(changed)) {
      blocked = true
      output.once("drain", drain)
    }
    if (!blocked && !controller.networkPending) awaitingNetwork = false
  }
  const drain = () => {
    blocked = false
    try {
      draw()
    } catch {
      failed()
    }
  }
  const resized = () => {
    previous = []
    if (!blocked) drain()
  }
  const needsReview = (modal: TuiController["modal"]) =>
    modal?.kind === "policy" || modal?.kind === "permission" || modal?.kind === "confirm"
  function startWork() {
    if (done || active || !controller) return
    const model = controller
    active = (async () => {
      while (!done && (queue.length || dirty)) {
        const stroke = queue.shift()
        if (stroke) {
          const before = model.modal
          const previewing = before?.kind === "connections" && !!before.picker.profile
          const reviewing = needsReview(before)
          const more = before?.kind === "confirm" && before.reviewNext !== undefined
          if (blocked && (reviewing || previewing) && !stroke.rejected && stroke.name !== "escape") continue
          if (!stroke.rejected && tooSmall(columns(), rows())) {
            if (stroke.name === "q") finish(0)
          } else if (await model.key(stroke, Math.max(1, rows() - 6))) finish(0)
          const review = needsReview(model.modal)
          // A burst opening a decision cannot also answer it. The terminal must
          // draw the review and its page controls before accepting confirmation.
          if (model.inputIssue || (review && before !== model.modal)) queue.length = 0
          if (!previewing && model.modal?.kind === "connections" && model.modal.picker.profile) queue.length = 0
          if (!queue.length || review) draw()
          if (more && model.modal?.kind === "confirm" && model.modal.reviewNext === undefined) queue.length = 0
        } else {
          dirty = false
          if (await model.refresh(false)) draw()
        }
      }
    })()
      .catch(failed)
      .finally(() => {
        active = undefined
        if (done) return
        if (queue.length || dirty) startWork()
        else {
          if (timer) clearTimeout(timer)
          timer = setTimeout(() => {
            dirty = true
            startWork()
          }, model.refreshInterval())
        }
      })
  }
  function enqueue(stroke: Stroke) {
    if (awaitingNetwork || queue[0]?.rejected) return
    if (queue.length >= 256) {
      queue.length = 0
      queue.push({ rejected: "buffer" })
    } else queue.push(stroke)
    // Decode the complete input burst before acting on its first keystroke.
    // A busy controller also drains this queue after its current operation.
    if (scheduled || active) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      startWork()
    })
  }
  const keypress = (character: string | undefined, key: Key) => {
    if (done) return
    const delayedEscape = ignoreEscape && key.name === "escape"
    ignoreEscape = false
    if (delayedEscape) return
    if (key.ctrl && key.name === "c") {
      interrupt()
      return
    }
    if (key.name === "paste-start") {
      paste = awaitingNetwork || paste === "discard" ? "discard" : { text: "", overflow: false }
      return
    }
    if (paste === "discard") {
      if (key.name === "paste-end") paste = undefined
      return
    }
    if (key.name === "paste-end") {
      if (paste?.overflow) enqueue({ rejected: "paste" })
      else if (paste?.text) enqueue({ paste: true, character: paste.text })
      paste = undefined
      return
    }
    if (paste) {
      if (!paste.overflow && character && !key.ctrl && !key.meta) {
        if (paste.text.length + character.length > fieldLimit) paste.overflow = true
        else paste.text += character.replace(/[\r\n\t]/g, " ")
      }
      return
    }
    // Node's readline decoder marks even a standalone Escape as Meta.
    // Keep Alt chords out of forms while allowing the cancel key through.
    const escape = key.name === "escape" && key.sequence === "\x1b"
    // Alt+Enter is the one meta chord kept: it starts a new line in the chat input.
    const newline = key.meta && (key.name === "return" || key.name === "enter")
    if (key.meta && !escape && !newline) return
    enqueue({
      name: key.name === "enter" ? "return" : key.name,
      character: newline ? undefined : character,
      ctrl: key.ctrl,
      shift: key.shift,
      ...(newline ? { meta: true } : {}),
    })
  }
  const data = (chunk: Buffer | string) => {
    try {
      // Keep decoding paste boundaries even while input is paused. The tail of a
      // paste can arrive with the next screen already visible.
      const start = queue.length
      decoder.write(chunk)
      // Some consoles strip bracketed-paste markers. One read containing
      // several printable keys cannot establish a deliberately typed answer.
      // Count decoded keys so navigation sequences still act as one key.
      const modal = controller?.modal
      if (modal?.kind === "confirm" && modal.reviewNext === undefined && queue.length > start + 1) {
        const keys = queue.slice(start)
        const rejected = keys.find((key) => key.rejected)
        const letters = keys.filter((key) => !key.paste && !key.ctrl && key.character && /^[ -~]$/.test(key.character))
        // Keep an existing error ahead of any Enter from the same read.
        if (rejected || letters.length > 1) queue.splice(start, keys.length, rejected ?? { rejected: "confirmation" })
      }
      // readline delays a bare Escape until its prefix timeout. Charge it to the
      // screen it was typed on, even when the result arrives first.
      if (awaitingNetwork && (typeof chunk === "string" ? chunk.endsWith("\x1b") : chunk.at(-1) === 27))
        ignoreEscape = true
    } catch {
      failed()
    }
  }
  const close = () => finish(0)
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const
  try {
    for (const signal of signals) process.on(signal, interrupt)
    options.signal?.addEventListener("abort", interrupt, { once: true })
    input.on("error", failed)
    output.on("error", failed)
    input.on("end", close)
    output.on("close", failed)
    input.on("close", close)
    backend = await openCoordinator(options.projectDir)
    controller = new TuiController(
      backend,
      {
        ...(options.refreshMs !== undefined ? { refreshMs: options.refreshMs } : {}),
      },
      () => {
        // A submitted decision has left this process. Do not offer cancellation or
        // let a second Enter in the same input burst dismiss the eventual receipt.
        awaitingNetwork = true
        if (paste) paste = "discard"
        queue.length = 0
        draw()
      },
    )
    controller.selection.view =
      options.view === "Providers" ? "Providers" : backend.networkOnly ? "Network" : (options.view ?? "Chat")
    await controller.refresh()
    if (!done) {
      emitKeypressEvents(decoder)
      decoder.on("keypress", keypress)
      input.setRawMode(true)
      rawSet = true
      entered = true
      output.write(enterScreen)
      output.on("resize", resized)
      draw()
      input.on("data", data)
      input.resume()
      dirty = true
      startWork()
      await finished
    }
  } catch (reason) {
    code = 1
    try {
      error.write(
        "OpenComms terminal failed. " +
          clean(reason instanceof Error ? reason.message : "Check the selected project.") +
          "\n",
      )
    } catch {
      /* stream closed */
    }
  } finally {
    done = true
    if (timer) clearTimeout(timer)
    input.off("data", data)
    input.off("end", close)
    output.off("close", failed)
    input.off("close", close)
    output.off("resize", resized)
    output.off("drain", drain)
    decoder.off("keypress", keypress)
    decoder.destroy()
    // Switching out of raw input while still on the alternate screen can break the
    // next command in a Windows pseudoconsole. Always attempt input cleanup even
    // if the terminal can no longer accept the screen reset.
    try {
      if (entered && !output.destroyed) {
        output.write(leaveScreen)
        if (code === 130 && controller?.networkPending)
          output.write("Waiting for the current request to finish. Check its outcome before retrying.\n")
      }
    } catch {
      code = 1
    }
    try {
      if (rawSet) input.setRawMode(raw)
    } catch {
      code = 1
    }
    try {
      if (paused) input.pause()
    } catch {
      code = 1
    }
    try {
      await active
      await backend?.close()
    } catch {
      code = 1
    }
    for (const signal of signals) process.off(signal, interrupt)
    options.signal?.removeEventListener("abort", interrupt)
    input.off("error", failed)
    output.off("error", failed)
  }
  return code
}
