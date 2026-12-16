/**
 * Small panel thumbnails (review fix 1: scan thumbnails kept the full image bytes as base64).
 *
 * The image's size is read from its header first, and an image over the decoded-size limit is refused **before** it is
 * decoded (a limit checked after decode is not a limit: a 2 KB PNG can declare 50,000 × 50,000 pixels). Then the
 * image is decoded straight to thumbnail size and re-encoded, so the panel gets a few KB, not the original file.
 * Only raster formats with a readable header pass (PNG, GIF, JPEG, WebP, AVIF); SVG and unknown types get no preview.
 * The decoder and canvas are injected, so the logic runs under `node --test`.
 */
import { MediaError, mediaDataUrl } from "./media.ts";

/** Longest thumbnail edge, in pixels (a 3-up cell in a 360px panel is ~110 CSS px; ×2 for a retina screen). */
export const THUMB_EDGE = 240;
/** Largest image a thumbnail is made from: 40 megapixels decoded, at most 16,384 px on a side. */
export const THUMB_MAX_PIXELS = 40_000_000;
export const THUMB_MAX_SIDE = 16_384;

const u16be = (b: Uint8Array, i: number) => (b[i]! << 8) | b[i + 1]!;
const u16le = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8);
const u24le = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16);
const u32be = (b: Uint8Array, i: number) => ((b[i]! << 24) >>> 0) + ((b[i + 1]! << 16) | (b[i + 2]! << 8) | b[i + 3]!);
const ascii = (b: Uint8Array, i: number, n: number) => String.fromCharCode(...b.subarray(i, i + n));

/** Width and height from the file header, or null when the format is unknown or the header is cut short. */
export function imageSize(b: Uint8Array): { w: number; h: number } | null {
  if (b.length >= 24 && b[0] === 0x89 && ascii(b, 1, 3) === "PNG" && ascii(b, 12, 4) === "IHDR") return { w: u32be(b, 16), h: u32be(b, 20) };
  if (b.length >= 10 && (ascii(b, 0, 6) === "GIF87a" || ascii(b, 0, 6) === "GIF89a")) return { w: u16le(b, 6), h: u16le(b, 8) };
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    // JPEG: walk the markers to the first start-of-frame (SOF0–SOF15 except DHT, JPG and DAC).
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) return null;
      const m = b[i + 1]!;
      if (m === 0xff) {
        i++;
        continue;
      }
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) {
        i += 2;
        continue;
      }
      const len = u16be(b, i + 2);
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { h: u16be(b, i + 5), w: u16be(b, i + 7) };
      if (len < 2) return null;
      i += 2 + len;
    }
    return null;
  }
  if (b.length >= 30 && ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP") {
    const chunk = ascii(b, 12, 4);
    if (chunk === "VP8X") return { w: u24le(b, 24) + 1, h: u24le(b, 27) + 1 };
    if (chunk === "VP8 " && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) return { w: u16le(b, 26) & 0x3fff, h: u16le(b, 28) & 0x3fff };
    if (chunk === "VP8L" && b[20] === 0x2f) {
      const bits = b[21]! | (b[22]! << 8) | (b[23]! << 16) | (b[24]! << 24);
      return { w: (bits & 0x3fff) + 1, h: ((bits >>> 14) & 0x3fff) + 1 };
    }
    return null;
  }
  if (b.length >= 12 && ascii(b, 4, 4) === "ftyp" && /^avi[fs]$/.test(ascii(b, 8, 4))) {
    // AVIF: the first 'ispe' property box (image spatial extents) holds the size.
    const at = indexOf(b, "ispe");
    if (at < 0 || at + 16 > b.length) return null;
    return { w: u32be(b, at + 8), h: u32be(b, at + 12) };
  }
  return null;
}
function indexOf(b: Uint8Array, tag: string): number {
  const t = [...tag].map((c) => c.charCodeAt(0));
  outer: for (let i = 0; i + t.length <= b.length; i++) {
    for (let j = 0; j < t.length; j++) if (b[i + j] !== t[j]) continue outer;
    return i;
  }
  return -1;
}

/**
 * A JPEG's EXIF Orientation (1–8) from its APP1 segment, or 1 when there is none. Chrome decodes the image turned
 * (createImageBitmap's default imageOrientation "from-image"), so for 5–8 the shown width and height are swapped.
 */
export function jpegOrientation(b: Uint8Array): number {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return 1;
  let i = 2;
  while (i + 4 <= b.length && b[i] === 0xff) {
    const m = b[i + 1]!;
    if (m === 0xff) {
      i++;
      continue;
    }
    if (m === 0xda || m === 0xd9 || (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc)) return 1;
    const len = u16be(b, i + 2);
    if (len < 2) return 1;
    const at = i + 4;
    if (m === 0xe1 && at + 14 <= b.length && ascii(b, at, 6) === "Exif\0\0") {
      const t = at + 6;
      const le = ascii(b, t, 2) === "II";
      if (!le && ascii(b, t, 2) !== "MM") return 1;
      const r16 = (k: number) => (le ? u16le(b, k) : u16be(b, k));
      const r32 = (k: number) => (le ? (u16le(b, k) + u16le(b, k + 2) * 65536) : u32be(b, k));
      const ifd = t + r32(t + 4);
      if (ifd + 2 > b.length) return 1;
      const n = r16(ifd);
      for (let e = ifd + 2; e + 12 <= b.length && e < ifd + 2 + n * 12; e += 12) {
        if (r16(e) !== 0x0112) continue;
        const o = r16(e + 8);
        return o >= 1 && o <= 8 ? o : 1;
      }
      return 1;
    }
    i += 2 + len;
  }
  return 1;
}

/** True when an image of this size may be decoded for a thumbnail. */
export function decodeAllowed(w: number, h: number): boolean {
  return Number.isInteger(w) && Number.isInteger(h) && w > 0 && h > 0 && w <= THUMB_MAX_SIDE && h <= THUMB_MAX_SIDE && w * h <= THUMB_MAX_PIXELS;
}

/** The thumbnail size: the image fitted inside `edge` × `edge`, never enlarged. */
export function thumbSize(w: number, h: number, edge = THUMB_EDGE): { w: number; h: number } {
  const k = Math.min(1, edge / Math.max(w, h));
  return { w: Math.max(1, Math.round(w * k)), h: Math.max(1, Math.round(h * k)) };
}

export interface ThumbDeps {
  createImageBitmap: (b: Blob, o: { resizeWidth: number; resizeHeight: number; resizeQuality: "medium" }) => Promise<ImageBitmap>;
  canvas: (w: number, h: number) => { getContext(t: "2d"): { drawImage(i: ImageBitmap, x: number, y: number): void } | null; convertToBlob(o: { type: string; quality: number }): Promise<Blob> };
}
const browserDeps = (): ThumbDeps => ({
  createImageBitmap: (b, o) => createImageBitmap(b, o),
  canvas: (w, h) => new OffscreenCanvas(w, h) as unknown as ReturnType<ThumbDeps["canvas"]>,
});

/**
 * A small WebP data: URL for the panel. Throws MediaError (refused) for an unknown format or an image over the limit;
 * the image is never decoded at full size.
 */
export async function thumbDataUrl(blob: Blob, deps: ThumbDeps = browserDeps(), edge = THUMB_EDGE): Promise<string> {
  // The header is in the first bytes for every format but AVIF, whose 'ispe' box sits in the meta box (≤ 64 KB in).
  const head = new Uint8Array(await blob.slice(0, 64 * 1024).arrayBuffer());
  const size = imageSize(head);
  if (!size) throw new MediaError("No preview for this image type", true);
  if (!decodeAllowed(size.w, size.h)) throw new MediaError("Image is too large to preview", true);
  // An EXIF-turned JPEG is decoded turned: the thumbnail takes the turned shape, or the picture comes out squashed.
  const turned = jpegOrientation(head) >= 5;
  const t = thumbSize(turned ? size.h : size.w, turned ? size.w : size.h, edge);
  const bitmap = await deps.createImageBitmap(blob, { resizeWidth: t.w, resizeHeight: t.h, resizeQuality: "medium" });
  try {
    const c = deps.canvas(t.w, t.h);
    const g = c.getContext("2d");
    if (!g) throw new MediaError("No canvas", false);
    g.drawImage(bitmap, 0, 0);
    return mediaDataUrl(await c.convertToBlob({ type: "image/webp", quality: 0.8 }));
  } finally {
    bitmap.close();
  }
}
