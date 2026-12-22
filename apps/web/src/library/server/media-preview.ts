/**
 * Small WebP previews of library and store pictures, for grid and list covers (`/media/...?w=320`).
 *
 * Only called by serveMedia AFTER the caller passed the same checks as for the original (foreign caller, scope,
 * authorizedStoreMedia, path resolution), with the resolved file. The cache key holds the root, the workspace, the
 * resolved path, size, mtime, inode, width and a format version, so a preview is only ever reached through its own
 * original's checks, and a replaced file never shows an old preview.
 *
 * The cache is derived and rebuildable: `media-previews` beside the database (like `ephemeral`), never inside the
 * read-only library, the media root or the database. The folder carries a marker; a same-named folder this module did
 * not create is refused when it holds anything. Eviction deletes only files named like this module's own.
 *
 * Input is untrusted: the format is read from the bytes (not the name), only JPEG, PNG, WebP and AVIF stills are
 * converted, input bytes and pixels are bounded, and each conversion has a time limit. At most PREVIEW_CONCURRENCY
 * conversions run at once, one per key (others wait on it), with a bounded queue. When the queue is full, on a timeout
 * or on any failure, the caller serves the original.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { open, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import sharp from "sharp";
import { canvasDbPath, dataHome, defaultStorePath, insideReal, storeMediaHome } from "@stash/data";
import type { MediaPreviewWidth } from "@stash/schema";

/** Bump when the output changes (format, quality, sizing): every old key then misses and ages out. */
export const PREVIEW_FORMAT_VERSION = 1;
/** Originals below this are served as they are: a preview would save little and cost a conversion. */
export const PREVIEW_MIN_SOURCE_BYTES = 48 * 1024;
/** Originals above this are served as they are (bounded read into memory). */
export const PREVIEW_MAX_SOURCE_BYTES = 64 * 1024 * 1024;
/** Decoded pixel bound (8000 x 8000): a decompression bomb fails fast instead of filling memory. */
export const PREVIEW_MAX_INPUT_PIXELS = 64_000_000;
export const PREVIEW_CONCURRENCY = 4;
/** Conversions waiting for a slot. A cold grid asks for one or two screens of tiles at once; past this, originals. */
export const PREVIEW_QUEUE = 256;
/** One conversion's time limit inside libvips, and how long a request waits for its preview before taking the original. */
export const PREVIEW_CONVERT_SECONDS = 15, PREVIEW_WAIT_MS = 25_000;
/** Total cache size; past it the oldest files go until the cache is at 80 %. `STASH_MEDIA_PREVIEW_CACHE_BYTES` overrides. */
export const PREVIEW_CACHE_BYTES = 2 * 1024 * 1024 * 1024;
export const PREVIEW_ROOT_MARKER = ".stash-media-previews";
const MARKER_TEXT = "stash media previews: created by apps/web/src/library/server/media-preview.ts; derived, safe to delete\n";
const OWN_FILE = /^[0-9a-f]{64}\.(?:webp|skip)$/, OWN_TEMP = /^\.[0-9a-f]{64}\.\d{1,10}\.[0-9a-f]{12}\.tmp$/;
const TEMP_MAX_AGE_MS = 10 * 60_000;
/** A GIF preview is a still of its first frame, for a tile that starts the GIF itself after the page loads. */
const PREVIEWABLE_MIMES = new Set(["image/jpeg", "image/png", "image/webp", "image/avif", "image/gif"]);

sharp.cache(false);

export interface PreviewSource {
  readonly root: "library" | "store"; readonly workspaceId: string;
  readonly path: string; readonly mime: string; readonly size: number; readonly mtimeMs: number; readonly ino: number;
}
export type PreviewResult =
  | { readonly kind: "preview"; readonly file: string; readonly bytes: number; readonly etag: string }
  /** `transient`: the original stands in for now (busy, slow, failed); a later request may get the preview. */
  | { readonly kind: "original"; readonly transient: boolean; readonly reason: string };

type Done = PreviewResult;
interface State {
  inflight: Map<string, Promise<Done>>;
  active: number; queue: Array<() => void>;
  /** Counters for tests and logs. */
  conversions: number; maxActive: number;
  root?: string; bytes?: number; evicting?: Promise<void>;
}
const KEY = Symbol.for("stash.media.previews");
const state = (): State => ((globalThis as typeof globalThis & { [KEY]?: State })[KEY] ??= { inflight: new Map(), active: 0, queue: [], conversions: 0, maxActive: 0 });
/** Test view of the load counters. */
export const previewStats = () => { const s = state(); return { conversions: s.conversions, maxActive: s.maxActive, active: s.active, queued: s.queue.length }; };
export const resetPreviewStats = () => { const s = state(); s.conversions = 0; s.maxActive = 0; };

const cacheLimit = (): number => {
  const v = Number(process.env.STASH_MEDIA_PREVIEW_CACHE_BYTES);
  return Number.isFinite(v) && v > 0 ? v : PREVIEW_CACHE_BYTES;
};

export class PreviewUnavailable extends Error {}

/** The cache folder. Throws PreviewUnavailable when it would overlap the library, the media root or a database file. */
export function previewHome(): string {
  const root = join(/*turbopackIgnore: true*/ dirname(defaultStorePath()), "media-previews");
  const overlaps = (other: string) => insideReal(root, other) || insideReal(other, root);
  if (overlaps(storeMediaHome())) throw new PreviewUnavailable(`${root} overlaps the media folder`);
  if (overlaps(dataHome())) throw new PreviewUnavailable(`${root} overlaps the read-only library`);
  if ([defaultStorePath(), canvasDbPath()].some((db) => insideReal(root, db))) throw new PreviewUnavailable(`${root} holds a database file`);
  return root;
}

function claimHome(): string {
  const root = previewHome(), s = state();
  if (s.root === root && existsSync(join(/*turbopackIgnore: true*/ root, PREVIEW_ROOT_MARKER))) return root;
  if (!existsSync(root)) {
    mkdirSync(dirname(root), { recursive: true });
    try { mkdirSync(root, { mode: 0o700 }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  }
  const st = lstatSync(root);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new PreviewUnavailable(`${root} is a link or not a folder`);
  const marker = join(/*turbopackIgnore: true*/ root, PREVIEW_ROOT_MARKER);
  if (!existsSync(marker)) {
    if (readdirSync(root).length) throw new PreviewUnavailable(`${root} holds files this app did not create`);
    writeFileSync(marker, MARKER_TEXT, { mode: 0o600 });
  } else if (!lstatSync(marker).isFile()) throw new PreviewUnavailable(`${marker} is not a file`);
  if (s.root !== root) { s.root = root; s.bytes = undefined; }
  return root;
}

export function previewKey(src: PreviewSource, width: MediaPreviewWidth): string {
  return createHash("sha256").update(JSON.stringify([PREVIEW_FORMAT_VERSION, src.root, src.workspaceId, src.path, src.size, Math.trunc(src.mtimeMs), src.ino, width])).digest("hex");
}

/**
 * The picture format from its first bytes: stills of JPEG, PNG, WebP and AVIF, and GIFs (whose first frame is the
 * preview), are converted; animated WebP, APNG and AVIF sequences, and anything else, are not.
 */
export function sniffStill(b: Uint8Array): "jpeg" | "png" | "webp" | "avif" | "gif" | "animated" | "other" {
  const ascii = (from: number, to: number) => String.fromCharCode(...b.subarray(from, to));
  if (b.length >= 6 && (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a")) return "gif";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  if (b.length >= 8 && b[0] === 0x89 && ascii(1, 8) === "PNG\r\n\x1a\n") {
    // APNG: an acTL chunk before the first IDAT.
    for (let at = 8; at + 8 <= b.length;) {
      const len = ((b[at]! << 24) >>> 0) + (b[at + 1]! << 16) + (b[at + 2]! << 8) + b[at + 3]!, type = ascii(at + 4, at + 8);
      if (type === "acTL") return "animated";
      if (type === "IDAT" || type === "IEND") return "png";
      at += 12 + len;
    }
    return "png";
  }
  if (b.length >= 16 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") {
    // VP8X carries the animation flag (bit 1 of the first flags byte); ANIM/ANMF chunks anywhere also mean animation.
    if (ascii(12, 16) === "VP8X" && b.length > 20 && (b[20]! & 0x02)) return "animated";
    return "webp";
  }
  if (b.length >= 12 && ascii(4, 8) === "ftyp") {
    const major = ascii(8, 12);
    if (major === "avis") return "animated";
    if (major === "avif") return "avif";
  }
  return "other";
}

async function readBounded(path: string, size: number): Promise<Buffer> {
  const fh = await open(path, "r");
  try {
    const buf = Buffer.allocUnsafe(size);
    let got = 0;
    while (got < size) { const { bytesRead } = await fh.read(buf, got, size - got, got); if (!bytesRead) break; got += bytesRead; }
    return buf.subarray(0, got);
  } finally { await fh.close(); }
}

class Deterministic extends Error {}

async function convert(src: PreviewSource, width: MediaPreviewWidth, home: string, key: string): Promise<Done> {
  const s = state();
  s.conversions++;
  const out = join(/*turbopackIgnore: true*/ home, `${key}.webp`), skip = join(/*turbopackIgnore: true*/ home, `${key}.skip`);
  let webp: Buffer;
  try {
    const input = await readBounded(src.path, src.size);
    const format = sniffStill(input);
    if (format === "animated" || format === "other") throw new Deterministic(format === "animated" ? "animated" : "not a still picture");
    const opts = { limitInputPixels: PREVIEW_MAX_INPUT_PIXELS, failOn: "error" as const, animated: false, sequentialRead: true };
    const meta = await sharp(input, opts).metadata().catch((e: unknown) => { throw new Deterministic(e instanceof Error ? e.message : "unreadable"); });
    if (meta.format !== format && !(format === "avif" && meta.format === "heif")) throw new Deterministic("format mismatch");
    if ((meta.pages ?? 1) > 1 && format !== "gif") throw new Deterministic("animated");
    webp = await sharp(input, opts).timeout({ seconds: PREVIEW_CONVERT_SECONDS }).autoOrient()
      .resize({ width, withoutEnlargement: true })
      .webp({ quality: 80, alphaQuality: 90, effort: 4, smartSubsample: true })
      .toBuffer()
      .catch((e: unknown) => {
        const msg = e instanceof Error ? e.message : String(e);
        throw /timeout/i.test(msg) ? new Error("timeout") : new Deterministic(msg);
      });
  } catch (e) {
    if (e instanceof Deterministic) { await writeAtomic(home, key, skip, Buffer.from(e.message.slice(0, 200))).catch(() => {}); return { kind: "original", transient: false, reason: e.message }; }
    return { kind: "original", transient: true, reason: e instanceof Error ? e.message : "failed" };
  }
  if (webp.length >= src.size) {
    await writeAtomic(home, key, skip, Buffer.from("larger")).catch(() => {});
    return { kind: "original", transient: false, reason: "preview would be larger" };
  }
  try { await writeAtomic(home, key, out, webp); }
  catch { return { kind: "original", transient: true, reason: "cache write failed" }; }
  void account(home, webp.length);
  return { kind: "preview", file: out, bytes: webp.length, etag: `"p${key.slice(0, 32)}"` };
}

async function writeAtomic(home: string, key: string, target: string, data: Buffer): Promise<void> {
  const tmp = join(/*turbopackIgnore: true*/ home, `.${key}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try { await writeFile(tmp, data, { mode: 0o600, flag: "wx" }); await rename(tmp, target); }
  catch (e) { await unlink(tmp).catch(() => {}); throw e; }
}

async function account(home: string, added: number): Promise<void> {
  const s = state();
  if (s.bytes === undefined) s.bytes = await scanBytes(home); else s.bytes += added;
  if (s.bytes > cacheLimit() && !s.evicting) s.evicting = evict(home).finally(() => { s.evicting = undefined; });
}

async function scanBytes(home: string): Promise<number> {
  let total = 0;
  for (const name of await readdir(home).catch(() => [] as string[])) if (OWN_FILE.test(name)) total += (await stat(join(/*turbopackIgnore: true*/ home, name)).catch(() => null))?.size ?? 0;
  return total;
}

/** Oldest first (by write time) until the cache is at 80 % of its limit; also stale temp files of any process. */
async function evict(home: string): Promise<void> {
  const files: { name: string; size: number; mtime: number }[] = [], now = Date.now();
  for (const name of await readdir(home).catch(() => [] as string[])) {
    const own = OWN_FILE.test(name), temp = OWN_TEMP.test(name);
    if (!own && !temp) continue;
    const st = await stat(join(/*turbopackIgnore: true*/ home, name)).catch(() => null);
    if (!st?.isFile()) continue;
    if (temp) { if (now - st.mtimeMs > TEMP_MAX_AGE_MS) await unlink(join(/*turbopackIgnore: true*/ home, name)).catch(() => {}); continue; }
    files.push({ name, size: st.size, mtime: st.mtimeMs });
  }
  files.sort((a, b) => a.mtime - b.mtime);
  let total = files.reduce((n, f) => n + f.size, 0);
  const target = cacheLimit() * 0.8;
  for (const f of files) {
    if (total <= target) break;
    await unlink(join(/*turbopackIgnore: true*/ home, f.name)).then(() => { total -= f.size; }, () => {});
  }
  state().bytes = total;
}

/** Wait for the cache to settle (tests). */
export const previewEvictionDone = async () => { await state().evicting; };

function slot(): Promise<() => void> | null {
  const s = state();
  const release = () => { s.active--; const next = s.queue.shift(); next?.(); };
  const take = () => { s.active++; s.maxActive = Math.max(s.maxActive, s.active); return release; };
  if (s.active < PREVIEW_CONCURRENCY) return Promise.resolve(take());
  if (s.queue.length >= PREVIEW_QUEUE) return null;
  return new Promise((resolve) => s.queue.push(() => resolve(take())));
}

const withTimeout = (p: Promise<Done>, ms: number): Promise<Done> => {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<Done>((resolve) => { timer = setTimeout(() => resolve({ kind: "original", transient: true, reason: "slow" }), ms); timer.unref?.(); });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
};

/**
 * The preview of an already authorized, resolved file at one width, or why the original stands in. Never throws.
 */
export async function mediaPreview(src: PreviewSource, width: MediaPreviewWidth): Promise<PreviewResult> {
  if (!PREVIEWABLE_MIMES.has(src.mime)) return { kind: "original", transient: false, reason: "type" };
  if (src.size < PREVIEW_MIN_SOURCE_BYTES) return { kind: "original", transient: false, reason: "small" };
  if (src.size > PREVIEW_MAX_SOURCE_BYTES) return { kind: "original", transient: false, reason: "too large" };
  let home: string;
  try { home = claimHome(); }
  catch (e) {
    if (!(e instanceof PreviewUnavailable)) console.warn("media previews unavailable");
    return { kind: "original", transient: true, reason: "cache unavailable" };
  }
  const key = previewKey(src, width), out = join(/*turbopackIgnore: true*/ home, `${key}.webp`);
  const hit = await stat(out).catch(() => null);
  if (hit?.isFile()) return { kind: "preview", file: out, bytes: hit.size, etag: `"p${key.slice(0, 32)}"` };
  if (existsSync(join(/*turbopackIgnore: true*/ home, `${key}.skip`))) return { kind: "original", transient: false, reason: "skipped" };
  const s = state();
  let job = s.inflight.get(key);
  if (!job) {
    const wait = slot();
    if (!wait) return { kind: "original", transient: true, reason: "busy" };
    job = wait.then(async (release) => {
      try { return await convert(src, width, home, key); }
      catch { return { kind: "original", transient: true, reason: "failed" } as const; }
      finally { release(); }
    }).finally(() => { s.inflight.delete(key); });
    s.inflight.set(key, job);
  }
  return withTimeout(job, PREVIEW_WAIT_MS);
}

/** The bytes of a preview file; null when it vanished (evicted between lookup and read). */
export const readPreview = (file: string): Promise<Buffer | null> => readFile(file).catch(() => null);
