/** MCPB is a ZIP containing a manifest and its local server. This fixed
 * layout takes no user paths, archive options, timestamps or metadata.
 * PKWARE APPNOTE 4.3.7, 4.3.12 and 4.3.16 describe the three records.
 * The stored method keeps the output independent of compression versions. */
import { crc32 } from "node:zlib"

export function desktopArchive(manifest: string, server: string): Buffer {
  const data: Buffer[] = []
  const directory: Buffer[] = []
  let offset = 0
  for (const [name, source] of [
    ["manifest.json", manifest],
    ["server/main.mjs", server],
  ] as const) {
    const path = Buffer.from(name, "ascii")
    const file = Buffer.from(source, "utf8")
    if (!file.length || file.length > 32 * 1024 * 1024) throw new Error("Invalid Desktop resource size.")
    const header = Buffer.alloc(30)
    header.writeUInt32LE(0x04034b50, 0)
    header.writeUInt16LE(20, 4) // 2.0, stored without a data descriptor
    header.writeUInt16LE(0x21, 12) // DOS 1980-01-01 at midnight
    header.writeUInt32LE(crc32(file), 14)
    header.writeUInt32LE(file.length, 18)
    header.writeUInt32LE(file.length, 22)
    header.writeUInt16LE(path.length, 26)
    data.push(header, path, file)

    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50, 0)
    entry.writeUInt16LE(20, 4) // DOS attributes, ordinary file
    header.copy(entry, 6, 4) // shared fields through the zero extra-field size
    entry.writeUInt32LE(offset, 42)
    directory.push(entry, path)
    offset += header.length + path.length + file.length
  }
  const index = Buffer.concat(directory)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(2, 8)
  end.writeUInt16LE(2, 10)
  end.writeUInt32LE(index.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...data, index, end])
}
