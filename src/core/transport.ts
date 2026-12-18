/** A successful write means transport handover only. A broken pipe may have
 * emitted a prefix, so it cannot safely be treated as an unattempted send. */
export async function writeFrame(stream: NodeJS.WritableStream, text: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    // Node emits 'error' after the write callback for a broken pipe.
    const cleanup = () => {
      stream.removeListener("error", fail)
      stream.removeListener("close", closed)
    }
    const fail = (error: Error) => {
      cleanup()
      reject(error)
    }
    const closed = () => fail(new Error("Output closed during handover."))
    if (stream.writable === false) return closed()
    stream.once("close", closed)
    stream.once("error", fail)
    try {
      stream.write(text, (error?: Error | null) => {
        if (error) {
          // Keep the error listener through Node's matching error event.
          reject(error)
          setImmediate(cleanup)
        } else {
          cleanup()
          resolve()
        }
      })
    } catch (error) {
      cleanup()
      reject(error)
    }
  })
}

export async function readBoundedInput(stream: NodeJS.ReadableStream, maxBytes = 4 * 1024 * 1024): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const raw of stream) {
    const chunk = Buffer.from(raw)
    size += chunk.length
    if (size > maxBytes) throw new Error("Input exceeds the supported frame limit.")
    chunks.push(chunk)
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)))
}
