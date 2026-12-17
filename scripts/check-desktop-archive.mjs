/** Test-only reader for the exact two-entry stored extension from OpenComms. */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { crc32 } from "node:zlib"

// Read backwards from the central directory. Check the offsets against
// independent local records, the generated layout, CRCs and exact EOF.
export function verifyArchive(file, layout) {
  const eocd = file.length - 22
  assert.equal(file.readUInt32LE(eocd), 0x06054b50)
  assert.equal(file.readUInt32LE(eocd + 4), 0)
  assert.equal(file.readUInt16LE(eocd + 8), 2)
  assert.equal(file.readUInt16LE(eocd + 10), 2)
  assert.equal(file.readUInt16LE(eocd + 20), 0)
  const index = file.readUInt32LE(eocd + 16)
  assert.equal(index + file.readUInt32LE(eocd + 12), eocd)
  let record = index,
    local = 0
  for (const entry of ["manifest.json", "server/main.mjs"]) {
    assert.equal(file.readUInt32LE(record), 0x02014b50)
    assert.equal(file.readUInt32LE(record + 42), local)
    assert.equal(file.readUInt32LE(local), 0x04034b50)
    assert.equal(file.readUInt16LE(record + 8), 0)
    assert.equal(file.readUInt16LE(record + 10), 0)
    assert.equal(file.readUInt16LE(record + 30), 0)
    assert.equal(file.readUInt16LE(record + 32), 0)
    assert.equal(file.readUInt16LE(record + 34), 0)
    const length = file.readUInt16LE(record + 28)
    assert.equal(file.toString("utf8", record + 46, record + 46 + length), entry)
    assert.equal(file.toString("utf8", local + 30, local + 30 + length), entry)
    assert.deepEqual(file.subarray(local + 4, local + 30), file.subarray(record + 6, record + 32))
    const bytes = readFileSync(join(layout, entry))
    assert.equal(file.readUInt32LE(record + 16), crc32(bytes))
    assert.equal(file.readUInt32LE(record + 20), bytes.length)
    assert.equal(file.readUInt32LE(record + 24), bytes.length)
    const start = local + 30 + length
    assert.deepEqual(file.subarray(start, start + bytes.length), bytes)
    local = start + bytes.length
    record += 46 + length
  }
  assert.equal(record, eocd)
  assert.equal(local, index)
}
