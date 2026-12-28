/** A plain ZIP of a few files, not compressed: what goes in is media, which is compressed already. */
import { crc32 } from "node:zlib";

/** 1 January 1980, the first day a ZIP can name. The same files always make the same archive. */
const DATE = (1 << 5) | 1, UTF8 = 0x0800, VERSION = 20, MAX = 0xffffffff;

/** The archive in pieces, so that a large file is not copied. It holds under 4 GB and 65,535 files. */
export function zipFiles(files: readonly { path: string; content: string | Uint8Array }[]): Uint8Array[] {
  const out: Uint8Array[] = [], index: Uint8Array[] = [], seen = new Set<string>();
  let at = 0, indexBytes = 0;
  for (const f of files) {
    if (!f.path || /^\/|\\|(^|\/)\.\.?(\/|$)|[\0-\x1f]/.test(f.path) || seen.has(f.path)) throw new Error("a ZIP needs a different plain path for each file");
    seen.add(f.path);
    const name = Buffer.from(f.path), body = typeof f.content === "string" ? Buffer.from(f.content) : f.content, crc = crc32(body);
    // The same 26 bytes stand before the file and in the index.
    const facts = Buffer.alloc(26);
    facts.writeUInt16LE(VERSION, 0); facts.writeUInt16LE(UTF8, 2); facts.writeUInt16LE(DATE, 8);
    facts.writeUInt32LE(crc, 10); facts.writeUInt32LE(body.length, 14); facts.writeUInt32LE(body.length, 18); facts.writeUInt16LE(name.length, 22);
    const place = Buffer.alloc(14); place.writeUInt32LE(at, 10);
    const entry = Buffer.concat([Buffer.from([0x50, 0x4b, 1, 2, VERSION, 0]), facts, place, name]);
    out.push(Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), facts, name]), body); index.push(entry);
    at += 30 + name.length + body.length; indexBytes += entry.length;
    if (at + indexBytes > MAX || index.length > 0xffff) throw new Error("this is more than a plain ZIP can hold");
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(index.length, 8); end.writeUInt16LE(index.length, 10); end.writeUInt32LE(indexBytes, 12); end.writeUInt32LE(at, 16);
  return [...out, ...index, end];
}
