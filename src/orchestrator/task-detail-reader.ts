/** Operator detail is either an inline record or byte pages of the redacted
 * record. Never expose a fragment, or restart a changed read automatically. */
import { createHash } from "node:crypto"
import type { ApiResult } from "./api.js"

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)
const incomplete = (): ApiResult => ({
  ok: false,
  code: "invalid_response",
  message: "Incomplete task snapshot. Refresh before acting.",
})
const tooLarge = (): ApiResult => ({
  ok: false,
  code: "response_unavailable",
  message:
    "Task detail exceeds the 32 MiB or 32-page read limit. Inspect the task board and preserve the project journal for review.",
})

function complete(data: unknown): ApiResult {
  if (
    !record(data) ||
    !record(data.task) ||
    ["fragment", "offset", "next_offset", "snapshot", "total"].some((key) => key in data)
  )
    return incomplete()
  return { ok: true, message: "ok", data }
}

export async function readOperatorDetail(
  fetchPage: (cursor?: { offset: number; snapshot: string }) => Promise<ApiResult>,
): Promise<ApiResult> {
  let wire: Buffer | undefined
  let offset = 0
  let snapshot = ""
  for (let count = 0; count < 32; count++) {
    const response = await fetchPage(offset ? { offset, snapshot } : undefined)
    if (!response.ok) return response
    const page = response.data
    if (!record(page)) return incomplete()
    if ("task" in page) return offset ? incomplete() : complete(page)
    if (
      typeof page.snapshot !== "string" ||
      !/^[0-9a-f]{64}$/.test(page.snapshot) ||
      typeof page.total !== "number" ||
      !Number.isSafeInteger(page.total) ||
      page.total < 1 ||
      page.offset !== offset ||
      typeof page.fragment !== "string" ||
      !page.fragment ||
      page.fragment.length > 3_000_000 ||
      (wire && (snapshot !== page.snapshot || wire.byteLength !== page.total))
    )
      return incomplete()
    if (page.total > 32 * 1024 * 1024) return tooLarge()
    snapshot = page.snapshot
    const bytes = Buffer.from(page.fragment, "base64")
    if (!bytes.length || bytes.toString("base64") !== page.fragment) return incomplete()
    const end = offset + bytes.length
    if (end > page.total || page.next_offset !== (end === page.total ? null : end)) return incomplete()
    // Copy validated contiguous ranges directly into a single bounded buffer.
    wire ??= Buffer.alloc(page.total)
    wire.set(bytes, offset)
    offset = end
    if (offset === page.total) {
      if (createHash("sha256").update(wire).digest("hex") !== snapshot) return incomplete()
      try {
        return complete(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(wire)))
      } catch {
        return incomplete()
      }
    }
  }
  return tooLarge()
}
