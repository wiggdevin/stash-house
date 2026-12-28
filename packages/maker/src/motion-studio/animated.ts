const text = (b: Uint8Array, at: number, n: number) => String.fromCharCode(...b.subarray(at, at + n));

/**
 * Whether a picture file holds more than one frame: an animated GIF, PNG, WebP or AVIF. It reads the bytes, not the type
 * they were sent with. A file that is cut short or is something else counts as still.
 */
export function isAnimatedImage(b: Uint8Array): boolean {
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (text(b, 0, 4) === "GIF8") {
    const table = (flags: number) => (flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0);
    let at = 13 + table(b[10] ?? 0), frames = 0;
    while (at < b.length) {
      const kind = b[at];
      if (kind === 0x2c) { if (++frames > 1) return true; at += 11 + table(b[at + 9] ?? 0); } else if (kind === 0x21) at += 2; else return false;
      while (b[at]) at += (b[at] ?? 0) + 1;
      at++;
    }
    return false;
  }
  if (text(b, 1, 3) === "PNG") {
    for (let at = 8; at + 12 <= b.length; at += 12 + view.getUint32(at)) { const type = text(b, at + 4, 4); if (type === "acTL") return view.getUint32(at + 8) > 1; if (type === "IDAT") return false; }
    return false;
  }
  if (text(b, 0, 4) === "RIFF" && text(b, 8, 4) === "WEBP") {
    let frames = 0;
    for (let at = 12; at + 8 <= b.length;) { if (text(b, at, 4) === "ANMF" && ++frames > 1) return true; const size = view.getUint32(at + 4, true); at += 8 + size + (size % 2); }
    return false;
  }
  return text(b, 4, 8) === "ftypavis";
}
