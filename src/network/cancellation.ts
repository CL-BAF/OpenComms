/** Return promptly even when a host callback ignores cancellation. A late result carries no authority. */
export async function untilAbort<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  let stop = () => {}
  const aborted = new Promise<never>((_resolve, reject) => {
    stop = () => reject(new Error("Cancelled"))
    signal.addEventListener("abort", stop, { once: true })
  })
  try {
    return await Promise.race([aborted, work()])
  } finally {
    signal.removeEventListener("abort", stop)
  }
}
