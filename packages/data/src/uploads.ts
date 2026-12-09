/**
 * User uploads for image and video items. Files go to `<store media>/uploads/` (gitignored, served by
 * /media/store/...). The type comes from the file's magic bytes, never from the client's name or mime,
 * and the server picks the file name. Nothing here touches the read-only data home.
 */
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { UPLOAD_MAX_BYTES, UPLOAD_PATH_PATTERN, StashItemSchema, type StashItem } from "@stash/schema";
import type { IdentityStore } from "./store";
import { storeMediaHome, uploadsHome } from "./config";

export type UploadExt = "jpg" | "png" | "webp" | "gif" | "avif" | "mp4" | "webm" | "mov";

const ascii = (b: Uint8Array, start: number, end: number) => String.fromCharCode(...b.subarray(start, end));

/** ISO-BMFF brands we serve as video/mp4. Anything else (heic, mif1, M4A, jp2, 3gp, ...) is refused. */
const MP4_BRANDS = new Set(["isom", "iso2", "iso3", "iso4", "iso5", "iso6", "mp41", "mp42", "avc1", "M4V ", "M4VP", "dash", "mmp4"]);
const AVIF_BRANDS = new Set(["avif", "avis"]);
/** Major brands that are never a video or avif, even when a compatible brand says isom. */
const NOT_VIDEO_BRANDS = new Set(["heic", "heix", "heim", "heis", "hevc", "hevx", "mif1", "msf1", "jp2 ", "jpx ", "M4A ", "M4B ", "M4P ", "F4A ", "F4B ", "crx "]);

const u32 = (b: Uint8Array, at: number) => ((b[at]! << 24) >>> 0) + (b[at + 1]! << 16) + (b[at + 2]! << 8) + b[at + 3]!;

/** Top-level ISO-BMFF boxes must tile the file exactly (a cut-off file ends inside a box). Returns the box types. */
function isoBoxes(b: Uint8Array): string[] | null {
  const types: string[] = [];
  let at = 0;
  while (at < b.length) {
    if (b.length - at < 8) return null;
    let size = u32(b, at);
    const type = ascii(b, at + 4, at + 8);
    if (size === 1) {
      if (b.length - at < 16) return null;
      size = u32(b, at + 8) * 2 ** 32 + u32(b, at + 12);
      if (size < 16) return null;
    } else if (size === 0) {
      size = b.length - at; // last box runs to the end
    } else if (size < 8) {
      return null;
    }
    if (at + size > b.length) return null;
    types.push(type);
    at += size;
  }
  return types;
}

/** EBML DocType (element 0x4282) from the header: "webm" or "matroska". */
function ebmlDocType(b: Uint8Array): string | null {
  for (let i = 4; i < Math.min(b.length - 3, 64); i++) {
    if (b[i] !== 0x42 || b[i + 1] !== 0x82) continue;
    const v = b[i + 2]!;
    if (!(v & 0x80)) return null;
    const len = v & 0x7f;
    return i + 3 + len <= b.length ? ascii(b, i + 3, i + 3 + len) : null;
  }
  return null;
}

const endsWith = (b: Uint8Array, tail: number[]) => tail.every((x, i) => b[b.length - tail.length + i] === x);
const trimZeros = (b: Uint8Array) => {
  let end = b.length;
  while (end > 0 && b[end - 1] === 0) end--;
  return b.subarray(0, end);
};

/**
 * Detect an allowed image or video type from the bytes. Null = not allowed (svg, html, pdf, heic, mkv, ...) or cut
 * off. Truncation checks: png ends with IEND, webp's RIFF size matches, gif ends with its trailer, jpeg has an end
 * marker near the end (lenient: cameras append data after it), mp4/mov/avif boxes tile the file and video has moov.
 * WebM is not checked for truncation (EBML streams have no fixed end).
 */
export function sniffUpload(b: Uint8Array): { ext: UploadExt; kind: "image" | "video"; mime: string } | null {
  if (b.length < 12) return null;
  if (b[0] === 0x89 && ascii(b, 1, 4) === "PNG") {
    return endsWith(b, [0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]) ? { ext: "png", kind: "image", mime: "image/png" } : null;
  }
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    const tail = trimZeros(b);
    const from = Math.max(2, tail.length - 64 * 1024);
    for (let i = tail.length - 2; i >= from; i--) if (tail[i] === 0xff && tail[i + 1] === 0xd9) return { ext: "jpg", kind: "image", mime: "image/jpeg" };
    return null;
  }
  if (ascii(b, 0, 4) === "GIF8") return trimZeros(b).at(-1) === 0x3b ? { ext: "gif", kind: "image", mime: "image/gif" } : null;
  if (ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 12) === "WEBP") {
    const riff = b[4]! + (b[5]! << 8) + (b[6]! << 16) + b[7]! * 2 ** 24;
    return riff + 8 === b.length || riff + 9 === b.length ? { ext: "webp", kind: "image", mime: "image/webp" } : null;
  }
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) {
    return ebmlDocType(b) === "webm" ? { ext: "webm", kind: "video", mime: "video/webm" } : null;
  }
  if (ascii(b, 4, 8) === "ftyp") {
    const ftypSize = u32(b, 0);
    if (ftypSize < 16 || ftypSize > b.length || (ftypSize - 16) % 4 !== 0) return null;
    const major = ascii(b, 8, 12);
    const brands = [major];
    for (let at = 16; at + 4 <= ftypSize; at += 4) brands.push(ascii(b, at, at + 4));
    const boxes = isoBoxes(b);
    if (!boxes) return null;
    if (AVIF_BRANDS.has(major)) return { ext: "avif", kind: "image", mime: "image/avif" };
    if (NOT_VIDEO_BRANDS.has(major) || !boxes.includes("moov")) return null;
    if (major === "qt  ") return { ext: "mov", kind: "video", mime: "video/quicktime" };
    if (brands.some((x) => MP4_BRANDS.has(x))) return { ext: "mp4", kind: "video", mime: "video/mp4" };
    return null;
  }
  return null;
}

export class UploadError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 413 | 415,
  ) {
    super(message);
  }
}

/** Write one upload. Returns the store-relative path ("uploads/u_<hex>.<ext>"). */
export function saveUpload(bytes: Uint8Array): { path: string; kind: "image" | "video"; mime: string; bytes: number } {
  if (bytes.length === 0) throw new UploadError("empty file", 400);
  if (bytes.length > UPLOAD_MAX_BYTES) throw new UploadError("file too large", 413);
  const type = sniffUpload(bytes);
  if (!type) throw new UploadError("only jpg, png, webp, gif, avif, mp4, webm and mov files", 415);
  const name = `u_${crypto.randomUUID().replaceAll("-", "")}.${type.ext}`;
  mkdirSync(uploadsHome(), { recursive: true });
  writeFileSync(join(uploadsHome(), name), bytes, { flag: "wx" });
  return { path: `uploads/${name}`, kind: type.kind, mime: type.mime, bytes: bytes.length };
}

export function uploadExists(path: string): boolean {
  return UPLOAD_PATH_PATTERN.test(path) && existsSync(join(storeMediaHome(), path));
}

/** Every uploads/ path an item points at (payload, cover, assets), found by walking its JSON. */
export function uploadPathsOf(item: StashItem): string[] {
  const out = new Set<string>();
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (!v || typeof v !== "object") return;
    const o = v as Record<string, unknown>;
    if (o.root === "store" && typeof o.path === "string" && UPLOAD_PATH_PATTERN.test(o.path)) out.add(o.path);
    for (const x of Object.values(o)) walk(x);
  };
  walk(item);
  return [...out];
}

/** Instance-wide maintenance only: the old uploads directory is shared until the store migration phase.
 * A corrupt row aborts the sweep rather than risking deletion of a referenced file. This returns paths, not items.
 */
export function allUploadPathsForMaintenance(identity: IdentityStore): Set<string> {
  const paths = new Set<string>();
  for (const row of identity.db.prepare("SELECT json FROM items").all()) {
    for (const path of uploadPathsOf(StashItemSchema.parse(JSON.parse(row.json as string)))) paths.add(path);
  }
  return paths;
}

/** Remove upload files. Only paths matching the uploads pattern are touched. */
export function deleteUploads(paths: string[]): number {
  let n = 0;
  for (const p of paths) {
    if (!UPLOAD_PATH_PATTERN.test(p)) continue;
    const abs = join(storeMediaHome(), p);
    if (!existsSync(abs)) continue;
    rmSync(abs, { force: true });
    n++;
  }
  return n;
}

/** Uploads younger than this are never swept: a /new draft may still be open. */
export const ORPHAN_UPLOAD_MIN_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Delete upload files that no item points at and that are older than `minAgeMs` (REVIEW.md #29: a /new draft that was
 * abandoned leaves its upload behind). `used` is every uploads/ path any item references. Returns the paths removed.
 */
export function sweepOrphanUploads(used: ReadonlySet<string>, minAgeMs = ORPHAN_UPLOAD_MIN_AGE_MS, now = Date.now()): string[] {
  let names: string[];
  try {
    names = readdirSync(uploadsHome());
  } catch {
    return [];
  }
  const gone: string[] = [];
  for (const name of names) {
    const path = `uploads/${name}`;
    if (!UPLOAD_PATH_PATTERN.test(path) || used.has(path)) continue;
    try {
      if (now - statSync(join(uploadsHome(), name)).mtimeMs < minAgeMs) continue;
    } catch {
      continue;
    }
    if (deleteUploads([path])) gone.push(path);
  }
  return gone;
}
