/** Keyboard-first local operator interface. A redirected process must use the scriptable CLI. */
import { emitKeypressEvents, type Key } from "node:readline"
import { PassThrough } from "node:stream"
import { openCoordinator } from "./backend.js"
import { fieldLimit, TuiController, type Stroke } from "./controller.js"
import { render, tooSmall } from "./screen.js"
import { clean } from "./text.js"

export interface TuiOptions {
  projectDir: string
  refreshMs?: number
  color?: boolean
  input?: NodeJS.ReadStream
  output?: NodeJS.WriteStream
  error?: NodeJS.WritableStream
  signal?: AbortSignal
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
    rawSet = false,
    done = false,
    blocked = false,
    pasting = false,
    pasteOverflow = false,
    scheduled = false,
    dirty = false
  let pasted = ""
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
  function startWork() {
    if (done || active || !controller) return
    const model = controller
    active = (async () => {
      while (!done && (queue.length || dirty)) {
        const stroke = queue.shift()
        if (stroke) {
          if (!stroke.rejected && tooSmall(columns(), rows())) {
            if (stroke.name === "q") finish(0)
          } else if (await model.key(stroke, Math.max(1, rows() - 6))) finish(0)
          if (model.inputIssue) queue.length = 0
          if (!queue.length) draw()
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
          }, model.prefs.refreshMs)
        }
      })
  }
  function enqueue(stroke: Stroke) {
    if (queue[0]?.rejected) return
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
    if (key.ctrl && key.name === "c") {
      interrupt()
      return
    }
    if (key.name === "paste-start") {
      pasting = true
      pasteOverflow = false
      pasted = ""
      return
    }
    if (key.name === "paste-end") {
      if (pasting && pasteOverflow) enqueue({ rejected: "paste" })
      else if (pasting && pasted) enqueue({ paste: true, character: pasted })
      pasting = false
      pasted = ""
      return
    }
    if (pasting) {
      if (!pasteOverflow && character && !key.ctrl && !key.meta) {
        if (pasted.length + character.length > fieldLimit) pasteOverflow = true
        else pasted += character.replace(/[\r\n\t]/g, " ")
      }
      return
    }
    // Node's readline decoder marks even a standalone Escape as Meta.
    // Keep Alt chords out of forms while allowing the cancel key through.
    const escape = key.name === "escape" && key.sequence === "\x1b"
    if (key.meta && !escape) return
    enqueue({ name: key.name === "enter" ? "return" : key.name, character, ctrl: key.ctrl, shift: key.shift })
  }
  const data = (chunk: Buffer | string) => {
    try {
      decoder.write(chunk)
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
    controller = new TuiController(backend, {
      ...(options.refreshMs !== undefined ? { refreshMs: options.refreshMs } : {}),
    })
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
      if (entered && !output.destroyed) output.write(leaveScreen)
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
