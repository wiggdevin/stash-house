import { inflateSync } from "node:zlib";

export interface Pixels { width: number; height: number; /** RGB, 3 bytes a pixel. */ rgb: Uint8Array }

/** Reads the 8-bit RGB and RGBA PNGs a browser screenshot gives. Alpha is dropped: a page screenshot is opaque. */
export function readPng(png: Uint8Array): Pixels {
  const b = Buffer.from(png.buffer, png.byteOffset, png.byteLength), idat: Buffer[] = [];
  if (b.length < 33 || b.readUInt32BE(0) !== 0x89504e47) throw new Error("not a PNG");
  const width = b.readUInt32BE(16), height = b.readUInt32BE(20), type = b[25]!, n = type === 2 ? 3 : type === 6 ? 4 : 0;
  if (!n || b[24] !== 8 || b[28] !== 0) throw new Error("only 8-bit RGB and RGBA PNGs without interlacing are read");
  for (let at = 8; at + 8 <= b.length;) { const len = b.readUInt32BE(at); if (b.toString("latin1", at + 4, at + 8) === "IDAT") idat.push(b.subarray(at + 8, at + 8 + len)); at += 12 + len; }
  const stride = width * n, raw = inflateSync(Buffer.concat(idat), { maxOutputLength: (stride + 1) * height }), rgb = new Uint8Array(width * height * 3);
  let up = new Uint8Array(stride), row = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const at = y * (stride + 1), filter = raw[at]!;
    for (let i = 0; i < stride; i++) {
      const left = i >= n ? row[i - n]! : 0, above = up[i]!, corner = i >= n ? up[i - n]! : 0; let add = 0;
      if (filter === 1) add = left; else if (filter === 2) add = above; else if (filter === 3) add = (left + above) >> 1;
      else if (filter === 4) { const p = left + above - corner, a = Math.abs(p - left), c = Math.abs(p - above), d = Math.abs(p - corner); add = a <= c && a <= d ? left : c <= d ? above : corner; }
      row[i] = raw[at + 1 + i]! + add;
    }
    for (let x = 0, o = y * width * 3; x < width; x++) { rgb[o++] = row[x * n]!; rgb[o++] = row[x * n + 1]!; rgb[o++] = row[x * n + 2]!; }
    [up, row] = [row, up];
  }
  return { width, height, rgb };
}
