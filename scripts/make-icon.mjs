/**
 * Generate the multi-resolution ICO and the embedded installer icon from the
 * console palette. Pass --linux to write only Tauri's RGBA PNGs.
 */
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync, statSync } from "node:fs"
import { crc32, deflateSync, gzipSync } from "node:zlib"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const SIZES = [16, 32, 48, 64, 128, 256]
const linux = process.argv[2] === "--linux"
if (process.argv.length !== (linux ? 3 : 2)) throw new Error("Usage: node scripts/make-icon.mjs [--linux]")

// The original ICO generator used a legacy byte order. Keep those files
// reproducible and use the original palette directly for RGBA PNGs.
function hex(h) {
  const [r, g, b, a] = Buffer.from(h.slice(1), "hex")
  return linux ? [r, g, b, a] : [b, a, r, g]
}

const TILE = hex("#1c1c1cff")
const BORDER = hex("#333333ff")
const TEXT = hex("#e8e8e8ff")
const GOOD = hex("#7fa878ff")

/** Rounded-rect hit test with corner radius r over [x0,y0]..[x1,y1]. */
function inRoundedRect(x, y, x0, y0, x1, y1, r) {
  if (x < x0 || y < y0 || x > x1 || y > y1) return false
  const cx = x < x0 + r ? x0 + r : x > x1 - r ? x1 - r : x
  const cy = y < y0 + r ? y0 + r : y > y1 - r ? y1 - r : y
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r
}

function drawPixels(S) {
  const px = Buffer.alloc(S * S * 4)
  const put = (x, y, c) => {
    if (x < 0 || y < 0 || x >= S || y >= S) return
    const i = (y * S + x) * 4
    for (let k = 0; k < 4; k++) px[i + k] = c[k]
  }

  const inset = S >= 32 ? Math.max(1, Math.round(S * 0.03)) : 0
  const corner = Math.max(2, Math.round(S * 0.18))
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      if (inset === 0) {
        if (inRoundedRect(x, y, 0, 0, S - 1, S - 1, corner)) put(x, y, TILE)
        continue
      }
      if (inRoundedRect(x, y, inset, inset, S - 1 - inset, S - 1 - inset, corner)) {
        const isEdge = !inRoundedRect(x, y, inset + 1, inset + 1, S - 2 - inset, S - 2 - inset, corner)
        put(x, y, isEdge ? BORDER : TILE)
      }
    }
  }

  // Chat bubble ring (white) with a small tail toward the lower-left.
  const cx = S / 2
  const cy = S * 0.44
  const rOuter = S * 0.27
  const rInner = S * 0.16
  const tailW = Math.max(1, Math.round(S * 0.09))
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const d = Math.hypot(x - cx, y - cy)
      if (d <= rOuter && d >= rInner) put(x, y, TEXT)
    }
  }
  for (let k = 0; k < tailW; k++) {
    for (let j = 0; j <= k; j++) {
      put(Math.round(cx - rOuter * 0.72) - j, Math.round(cy + rOuter * 0.62) + k, TEXT)
    }
  }

  // Status dot, lower-right (console's Idle green).
  const dcx = S * 0.72
  const dcy = S * 0.76
  const dr = Math.max(1, Math.round(S * 0.09))
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      if ((x - dcx) ** 2 + (y - dcy) ** 2 <= dr * dr) put(x, y, GOOD)
    }
  }

  return px
}

function drawFrame(S) {
  const px = drawPixels(S)
  // BMP frame: rows BOTTOM-UP, then an all-zero AND mask (alpha decides).
  const xor = Buffer.alloc(S * S * 4)
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const src = ((S - 1 - y) * S + x) * 4
      px.copy(xor, (y * S + x) * 4, src, src + 4)
    }
  }
  const and = Buffer.alloc(Math.ceil(S / 8) * S)
  const header = Buffer.alloc(40)
  header.writeUInt32LE(40, 0)
  header.writeInt32LE(S, 4)
  header.writeInt32LE(S * 2, 8)
  header.writeUInt16LE(1, 12)
  header.writeUInt16LE(32, 14)
  return Buffer.concat([header, xor, and])
}

function buildIco() {
  const frames = SIZES.map(drawFrame)
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(SIZES.length, 4)
  const entries = []
  let offset = 6 + SIZES.length * 16
  SIZES.forEach((S, i) => {
    const e = Buffer.alloc(16)
    e.writeUInt8(S >= 256 ? 0 : S, 0)
    e.writeUInt8(S >= 256 ? 0 : S, 1)
    e.writeUInt16LE(1, 4)
    e.writeUInt16LE(32, 6)
    e.writeUInt32LE(frames[i].length, 8)
    e.writeUInt32LE(offset, 12)
    offset += frames[i].length
    entries.push(e)
  })
  return Buffer.concat([header, ...entries, ...frames])
}

function pngChunk(name, bytes) {
  const chunk = Buffer.alloc(bytes.length + 12)
  chunk.writeUInt32BE(bytes.length)
  chunk.write(name, 4, "ascii")
  bytes.copy(chunk, 8)
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4)
  return chunk
}

function buildPng(size) {
  const pixels = drawPixels(size)
  const stride = 4 * size
  // Each top-down scanline starts with filter type 0.
  const rows = Buffer.alloc((stride + 1) * size)
  for (let y = 0; y < size; y++) {
    pixels.copy(rows, y * (stride + 1) + 1, y * stride, (y + 1) * stride)
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(size, 0)
  header.writeUInt32BE(size, 4)
  header[8] = 8
  header[9] = 6 // RGBA
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(rows, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ])
}

if (linux) {
  const dir = join(realpathSync.native(root), "desktop", "src-tauri", "icons")
  mkdirSync(dir, { recursive: true })
  if (realpathSync.native(dir) !== dir) throw new Error("Linux icons require a project-local directory")
  const stage = mkdtempSync(join(dir, ".png-"))
  try {
    for (const [file, size] of [
      ["32x32.png", 32],
      ["128x128.png", 128],
      ["128x128@2x.png", 256],
      ["icon.png", 512],
    ]) {
      writeFileSync(join(stage, file), buildPng(size), { flag: "wx" })
      renameSync(join(stage, file), join(dir, file))
    }
    console.log("Linux Tauri icons ready (RGBA, 32/128/256/512)")
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
} else {
  const ico = buildIco()
  mkdirSync(join(root, "assets"), { recursive: true })
  const icoPath = join(root, "assets", "opencomms.ico")
  writeFileSync(icoPath, ico)

  const wrapped = `"${gzipSync(ico, { level: 9 }).toString("base64")}"`
  const moduleSrc = `/* Generated by scripts/make-icon.mjs - do not edit by hand. */
import { gunzipSync } from "node:zlib"

const COMPRESSED_ICON_BASE64 =
  ${wrapped}

export const ICON_ICO_BASE64: string = gunzipSync(Buffer.from(COMPRESSED_ICON_BASE64, "base64")).toString("base64")

export function iconIcoBytes(): Uint8Array {
  return Uint8Array.from(Buffer.from(ICON_ICO_BASE64, "base64"))
}
`
  mkdirSync(join(root, "src", "cli"), { recursive: true })
  writeFileSync(join(root, "src", "cli", "icon-base64.ts"), moduleSrc)
  console.log(`opencomms.ico written (${statSync(icoPath).size} bytes, sizes ${SIZES.join("/")})`)
}
