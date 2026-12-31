/** Keep a small hot set. Immutable private receipt files contain IDs and fingerprints, never message text. */
import { createHash } from "node:crypto"
import { lstatSync, unlinkSync } from "node:fs"
import { join } from "node:path"
import { assertLease } from "../core/project-lock.js"
import { documentRevision } from "../core/atomic-file.js"
import { day, requireThat, NetworkError } from "./contract.js"
import { list, newId, nodeOf, receipt, receiptName, unique, type Envelope, type Receipt, type State } from "./model.js"
import { createProtected, readJson } from "./private.js"

export const HOT_RECEIPTS = 256
const BLOCK_SIZE = 8192
const MAX_BYTES = 16 * 1024 * 1024
const perSender = 2048
const receiptList = list(receipt, BLOCK_SIZE)
export const fingerprint = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex")
const bucketFor = (key: string) => parseInt(fingerprint(key).slice(0, 3), 16) % 1024
const fileName = (dir: string, id: string) => join(dir, "receipts-" + id + ".json")
type Archive = State["archives"][number]
function receiptRevision(file: string, entry: Archive) {
  const revision = documentRevision(file, MAX_BYTES, true)
  return revision && [revision, entry.bucket, entry.digest, entry.count, entry.until].join("/")
}
class ReceiptIssue extends NetworkError {
  constructor() {
    super("storage", "Receipt history cannot be verified. Preserve the files and check node status.")
  }
}
/** Remember failed checks for diagnostics. A receipt lookup always verifies the current contents. */
export class ReceiptHealth {
  private readonly checks = new Map<string, { version: string | null; valid: boolean }>()
  constructor(private readonly dir: string) {}
  read(entry: Archive) {
    const file = fileName(this.dir, entry.file)
    let version: string | null = null
    try {
      version = receiptRevision(file, entry)
      const rows = readJson(file, MAX_BYTES)
      if (
        !version ||
        !receiptList(rows) ||
        rows.length !== entry.count ||
        fingerprint(rows) !== entry.digest ||
        !unique(rows.map(receiptName)) ||
        !rows.every((r) => bucketFor(receiptName(r)) === entry.bucket && r.until <= entry.until) ||
        version !== receiptRevision(file, entry)
      )
        throw new ReceiptIssue()
      this.checks.set(entry.file, { version, valid: true })
      return rows
    } catch {
      this.checks.set(entry.file, { version, valid: false })
      throw new ReceiptIssue()
    }
  }
  inspectAll(s: Pick<State, "archives">) {
    for (const entry of s.archives) {
      try {
        this.read(entry)
      } catch (error) {
        // read() remembers damage for the next view. Continue checking unrelated files.
        if (!(error instanceof ReceiptIssue)) throw error
      }
    }
  }
  view(s: State) {
    const current = new Set(s.archives.map((e) => e.file))
    for (const key of this.checks.keys()) if (!current.has(key)) this.checks.delete(key)
    const issues: string[] = []
    let checked = 0,
      budget = 1024 * 1024
    for (const entry of s.archives) {
      const file = fileName(this.dir, entry.file)
      try {
        const version = receiptRevision(file, entry)
        if (!version) throw new ReceiptIssue()
        const last = this.checks.get(entry.file)
        if (last?.version === version) {
          if (!last.valid) throw new ReceiptIssue()
        } else {
          // Bound content checks per status refresh. Missing and oversized files are always reported.
          if (budget <= 0) continue
          budget -= Math.max(32768, lstatSync(file).size)
          this.read(entry)
        }
      } catch {
        issues.push("receipts-" + entry.file + ".json")
      }
      checked++
    }
    return { files: current.size, checked, issues }
  }
  retire(entry: Archive) {
    const file = fileName(this.dir, entry.file)
    try {
      const version = receiptRevision(file, entry)
      const previous = this.checks.get(entry.file)
      if (!version) return
      if (!previous?.valid || previous.version !== version) this.read(entry)
      if (version === receiptRevision(file, entry)) unlinkSync(file)
    } catch {
      // Leave missing, damaged and replaced files alone. The committed manifest is authoritative.
    } finally {
      this.checks.delete(entry.file)
    }
  }
}
const transactions = new WeakMap<
  State,
  { dir: string; created: Set<Archive>; obsolete: Set<Archive>; health: ReceiptHealth; damaged: Set<number> }
>()
export function beginReceipts(s: State, dir: string, health: ReceiptHealth) {
  const obsolete = new Set<Archive>()
  const created = new Set<Archive>()
  transactions.set(s, { dir, created, obsolete, health, damaged: new Set() })
  // Before publication we own the newly created files. After a verified commit only obsolete
  // files can go. An uncertain write must leave both versions intact.
  return (committed: boolean) => {
    transactions.delete(s)
    for (const old of committed ? obsolete : created) {
      if (!committed || !s.archives.some((a) => a.file === old.file)) health.retire(old)
    }
  }
}
function block(s: State, bucket: number) {
  const entry = s.archives.find((a) => a.bucket === bucket)
  if (!entry) return []
  const transaction = transactions.get(s)
  requireThat(transaction, "storage", "Receipt access requires the node lease.")
  return transaction.health.read(entry)
}
function tryArchive(s: State, row: Receipt, now: number) {
  const tx = transactions.get(s)
  requireThat(tx, "storage", "A receipt can be archived only inside a node write.")
  const bucket = bucketFor(receiptName(row))
  // A rollover can consider thousands of retained bodies. Check a damaged file only once under this lease.
  if (tx.damaged.has(bucket)) return false
  let rows: Receipt[]
  try {
    rows = block(s, bucket).filter((r) => r.until > now)
  } catch (e) {
    if (!(e instanceof ReceiptIssue)) throw e
    tx.damaged.add(bucket)
    return false
  }
  const principal = (r: Receipt) => (r.kind === "delivery" ? nodeOf(r.from) : r.from)
  if (rows.length >= BLOCK_SIZE || rows.filter((r) => principal(r) === principal(row)).length >= perSender) return false
  rows.push(row)
  if (Buffer.byteLength(JSON.stringify(rows)) >= MAX_BYTES) return false
  const file = newId()
  assertLease(tx.dir)
  createProtected(fileName(tx.dir, file), rows)
  const previous = s.archives.find((a) => a.bucket === bucket)
  if (previous) tx.obsolete.add(previous)
  s.archives = s.archives.filter((a) => a.bucket !== bucket)
  const next = {
    bucket,
    file,
    digest: fingerprint(rows),
    count: rows.length,
    until: Math.max(...rows.map((r) => r.until)),
  }
  tx.created.add(next)
  s.archives.push(next)
  return true
}

export function expireReceipts(s: State, now: number) {
  s.receipts = s.receipts.filter((r) => r.until > now)
  const tx = transactions.get(s)
  if (!tx) return
  s.archives = s.archives.filter((entry) => {
    if (entry.until > now) return true
    tx.obsolete.add(entry)
    return false
  })
}
function lookup(s: State, from: string, operation: string, intent: string, kind: Receipt["kind"], now: number) {
  const key = kind + "/" + (kind === "delivery" ? nodeOf(from) : from) + "/" + operation
  const match = (r: Receipt) => r.until > now && receiptName(r) === key
  const prior = s.receipts.find(match) ?? block(s, bucketFor(key)).find(match)
  requireThat(
    !prior || prior.intent === intent,
    "conflict",
    "This operation ID was already used with different arguments.",
  )
  return prior
}
function add(s: State, row: Receipt, now: number) {
  if (s.receipts.length >= HOT_RECEIPTS) {
    // An older sender may have used their share. Leave their evidence intact and use the
    // new receipt's own bucket so that unrelated senders can continue.
    if (!tryArchive(s, s.receipts[0]!, now)) return tryArchive(s, row, now)
    s.receipts.shift()
  }
  s.receipts.push(row)
  return true
}
export function priorReceipt(s: State, from: string, operation: string, intent: string, now: number) {
  return lookup(s, from, operation, intent, "request", now)
}
export function remember(
  s: State,
  from: string,
  operation: string,
  intent: string,
  ids: string[],
  now: number,
  skipped: string[] = [],
) {
  requireThat(
    add(s, { kind: "request", from, operation, intent, ids, skipped, until: now + 7 * day }, now),
    "capacity",
    "Receipt storage for this send is full. Retry later.",
  )
}
export function deliveryIntent(m: Envelope, source: string, destination: string) {
  return fingerprint([m.channel, m.from, m.to, m.text, m.group, m.priority, m.created, m.expires, source, destination])
}
export function retiredDelivery(s: State, m: Envelope, source: string, destination: string, now: number) {
  return lookup(s, m.from, m.id, deliveryIntent(m, source, destination), "delivery", now)
}
export function rememberDelivery(s: State, m: Envelope, source: string, destination: string, now: number) {
  return add(
    s,
    {
      kind: "delivery",
      from: m.from,
      operation: m.id,
      intent: deliveryIntent(m, source, destination),
      ids: [m.id],
      skipped: [],
      until: m.expires,
    },
    now,
  )
}
