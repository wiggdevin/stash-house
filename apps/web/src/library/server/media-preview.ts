/**
 * Small WebP previews of library and store pictures, for grid and list covers (`/media/...?w=320`).
 *
 * Only called by serveMedia AFTER the caller passed the same checks as for the original (foreign caller, scope,
 * authorizedStoreMedia, path resolution), with the resolved file. The cache key holds the root, the workspace, the
 * resolved path, size, mtime, ctime, inode, width, the still flag and the output version, so a preview is only ever
 * reached through its own original's checks, and a replaced file (even one rewritten in place with its size and mtime
 * kept) never shows an old preview.
 *
 * The cache is derived and rebuildable: `media-previews` beside the database (like `ephemeral`), never inside the
 * read-only library, the media root or the database. The folder carries a marker; a same-named folder this module did
 * not create is refused when it holds anything. Only regular files named like this module's own are read, counted or
 * deleted; links are never followed.
 *
 * Input is untrusted: the format is read from the bytes (not the name), only JPEG, PNG, WebP and AVIF stills and GIF
 * first frames are converted, the loaders for SVG, PDF, TIFF and VIPS files are blocked, input bytes and pixels are
 * bounded, and each conversion has a time limit. At most PREVIEW_CONCURRENCY conversions run at once in the whole
 * server, one per key (others wait on it), with a bounded queue; a queued job nobody waits for any more is dropped.
 * When the queue is full, on a timeout or on any failure, the caller serves the original.
 */
import { createHash, randomBytes } from "node:crypto";
import { constants, existsSync, lstatSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { lstat, open, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import sharp from "sharp";
import { canvasDbPath, dataHome, defaultStorePath, insideReal, storeMediaHome } from "@stash/data";
import { MEDIA_PREVIEW_FORMAT, type MediaPreviewWidth } from "@stash/schema";

/** Bump (in @stash/schema) when the output changes (format, quality, sizing): every old key then misses and ages out. */
export const PREVIEW_FORMAT_VERSION = MEDIA_PREVIEW_FORMAT;
/** Originals below this are served as they are: a preview would save little and cost a conversion. */
export const PREVIEW_MIN_SOURCE_BYTES = 48 * 1024;
/** Originals above this are served as they are (bounded read into memory). */
export const PREVIEW_MAX_SOURCE_BYTES = 64 * 1024 * 1024;
/** Decoded pixel bound (8000 x 8000): a decompression bomb is refused before it is decoded. */
export const PREVIEW_MAX_INPUT_PIXELS = 64_000_000;
/**
 * Conversions at once, server-wide. libvips work runs on Node's shared thread pool (4 threads by default, also used by
 * file reads); two leave room for the rest of the server.
 */
export const PREVIEW_CONCURRENCY = 2;
/** Conversions waiting for a slot. A cold grid asks for one or two screens of tiles at once; past this, originals. */
export const PREVIEW_QUEUE = 256;
/** One conversion's time limit inside libvips, and how long a request waits for its preview before taking the original. */
export const PREVIEW_CONVERT_SECONDS = 15, PREVIEW_WAIT_MS = 25_000;
/** After a timeout or an unexpected failure, the original stands in for this long before the key is tried again. */
export const PREVIEW_BACKOFF_MS = 15 * 60_000;
const BACKOFF_MAX = 1000;
/** Total cache size; past it the oldest files go until the cache is at 80 %. `STASH_MEDIA_PREVIEW_CACHE_BYTES` overrides. */
export const PREVIEW_CACHE_BYTES = 2 * 1024 * 1024 * 1024;
export const PREVIEW_ROOT_MARKER = ".stash-media-previews";
const MARKER_TEXT = "stash media previews: created by apps/web/src/library/server/media-preview.ts; derived, safe to delete\n";
const OWN_FILE = /^[0-9a-f]{64}\.(?:webp|skip)$/, OWN_TEMP = /^\.[0-9a-f]{64}\.(\d{1,10})\.[0-9a-f]{12}\.tmp$/;
const TEMP_MAX_AGE_MS = 10 * 60_000;
/** A GIF preview is a still of its first frame, only when asked for (`still`), for a tile that plays the GIF itself later. */
const PREVIEWABLE_MIMES = new Set(["image/jpeg", "image/png", "image/webp", "image/avif", "image/gif"]);

sharp.cache(false);
sharp.concurrency(PREVIEW_CONCURRENCY);
// Formats no preview is made from: their loaders (a full SVG/XML parser among them) are never reachable.
sharp.block({ operation: ["VipsForeignLoadSvg", "VipsForeignLoadPdf", "VipsForeignLoadTiff", "VipsForeignLoadVips"] });

export interface PreviewSource {
  readonly root: "library" | "store"; readonly workspaceId: string;
  readonly path: string; readonly mime: string; readonly size: number; readonly mtimeMs: number; readonly ctimeMs: number; readonly ino: number;
  /** A GIF's first-frame still was asked for (`&still=1`). Without it a GIF comes as the animated original. */
  readonly still?: boolean;
}
export type PreviewResult =
  | { readonly kind: "preview"; readonly file: string; readonly bytes: number; readonly etag: string }
  /** `transient`: the original stands in for now (busy, slow, failed); a later request may get the preview. */
  | { readonly kind: "original"; readonly transient: boolean; readonly reason: string };

type Done = PreviewResult;
interface Job { readonly key: string; promise: Promise<Done>; waiters: number; started: boolean; cancelled: boolean; resolve?: (d: Done) => void }
interface State {
  inflight: Map<string, Job>;
  active: number; queue: Array<{ job: Job; go: () => void }>;
  /** Keys that timed out or failed unexpectedly, until when the original stands in. */
  backoff: Map<string, number>;
  /** Counters for tests and logs. */
  conversions: number; maxActive: number;
  root?: string;
  /** Bytes of own files on disk; read and written only inside `chain`. */
  bytes?: number;
  /** Every scan, count and cleanup runs one after another on this chain. */
  chain: Promise<void>;
}
const KEY = Symbol.for("stash.media.previews.v2");
const state = (): State => ((globalThis as typeof globalThis & { [KEY]?: State })[KEY] ??= { inflight: new Map(), active: 0, queue: [], backoff: new Map(), conversions: 0, maxActive: 0, chain: Promise.resolve() });
/** Test view of the load counters. */
export const previewStats = () => { const s = state(); return { conversions: s.conversions, maxActive: s.maxActive, active: s.active, queued: s.queue.length }; };
export const resetPreviewStats = () => { const s = state(); s.conversions = 0; s.maxActive = 0; s.backoff.clear(); };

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
  if (s.root !== root) {
    s.root = root;
    // A new folder for this process: count what is there and sweep temp files a stopped process left behind.
    void serial(async () => { s.bytes = await scan(root, true); if (s.bytes > cacheLimit()) await evict(root); });
  }
  return root;
}

export function previewKey(src: PreviewSource, width: MediaPreviewWidth): string {
  return createHash("sha256").update(JSON.stringify([PREVIEW_FORMAT_VERSION, src.root, src.workspaceId, src.path, src.size, src.mtimeMs, src.ctimeMs, src.ino, width, !!src.still])).digest("hex");
}

/**
 * The picture format from its first bytes: stills of JPEG, PNG, WebP and AVIF, and GIFs (whose first frame is the
 * still), are converted; animated WebP, APNG and AVIF sequences, and anything else, are not.
 */
export function sniffStill(b: Uint8Array): "jpeg" | "png" | "webp" | "avif" | "gif" | "animated" | "other" {
  const ascii = (from: number, to: number) => String.fromCharCode(...b.subarray(from, to));
  const u32 = (at: number) => ((b[at]! << 24) >>> 0) + (b[at + 1]! << 16) + (b[at + 2]! << 8) + b[at + 3]!;
  if (b.length >= 6 && (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a")) return "gif";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  if (b.length >= 8 && b[0] === 0x89 && ascii(1, 8) === "PNG\r\n\x1a\n") {
    // APNG: an acTL chunk before the first IDAT.
    for (let at = 8; at + 8 <= b.length;) {
      const len = u32(at), type = ascii(at + 4, at + 8);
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
  if (b.length >= 16 && ascii(4, 8) === "ftyp") {
    // A real ftyp box: its size covers whole brands past the header and stays inside the file (as uploads.ts checks).
    const size = u32(0);
    if (size < 16 || size > b.length || (size - 16) % 4 !== 0) return "other";
    const major = ascii(8, 12);
    // A sequence names the avis brand: as its main one, or among the compatible ones behind a main avif (the still to show first).
    if (major === "avis") return "animated";
    if (major === "avif") { for (let at = 16; at < size; at += 4) if (ascii(at, at + 4) === "avis") return "animated"; return "avif"; }
  }
  return "other";
}

/** The file changed between the request's stat and this read: the request's idea of it is out of date. */
class Changed extends Error {}

/** Reads the file the request resolved, or throws Changed when the open handle is another file or another version. */
async function readBounded(src: PreviewSource): Promise<Buffer> {
  const fh = await open(src.path, "r");
  try {
    const st = await fh.stat(), size = src.size;
    if (!st.isFile() || st.size !== size || st.mtimeMs !== src.mtimeMs || st.ctimeMs !== src.ctimeMs || st.ino !== src.ino) throw new Changed();
    const buf = Buffer.allocUnsafe(size);
    let got = 0;
    while (got < size) { const { bytesRead } = await fh.read(buf, got, size - got, got); if (!bytesRead) break; got += bytesRead; }
    return buf.subarray(0, got);
  } finally { await fh.close(); }
}

/** A refusal that holds for this exact file for good: remembered on disk (`.skip`). */
class Refused extends Error {}

const backOff = (key: string) => {
  const s = state();
  s.backoff.delete(key); s.backoff.set(key, Date.now() + PREVIEW_BACKOFF_MS);
  while (s.backoff.size > BACKOFF_MAX) s.backoff.delete(s.backoff.keys().next().value!);
};

async function convert(src: PreviewSource, width: MediaPreviewWidth, home: string, key: string): Promise<Done> {
  const s = state();
  s.conversions++;
  const out = join(/*turbopackIgnore: true*/ home, `${key}.webp`), skip = join(/*turbopackIgnore: true*/ home, `${key}.skip`);
  let webp: Buffer;
  try {
    const input = await readBounded(src);
    const format = sniffStill(input);
    if (format === "animated" || format === "other") throw new Refused(format === "animated" ? "animated" : "not a still picture");
    if (format === "gif" && !src.still) throw new Refused("gif");
    const opts = { limitInputPixels: PREVIEW_MAX_INPUT_PIXELS, failOn: "error" as const, animated: false, sequentialRead: true };
    // The header only. A failure here is unexpected (truncated, corrupt): backed off, not refused for good.
    const meta = await sharp(input, { ...opts, limitInputPixels: false }).metadata();
    if (meta.format !== format && !(format === "avif" && meta.format === "heif")) throw new Refused("format mismatch");
    if ((meta.pages ?? 1) > 1 && format !== "gif") throw new Refused("animated");
    if (!meta.width || !meta.height) throw new Error("no size");
    if (meta.width * meta.height > PREVIEW_MAX_INPUT_PIXELS) throw new Refused("too many pixels");
    webp = await sharp(input, opts).timeout({ seconds: PREVIEW_CONVERT_SECONDS }).autoOrient()
      .resize({ width, withoutEnlargement: true })
      .webp({ quality: 80, alphaQuality: 90, effort: 4, smartSubsample: true })
      .toBuffer();
  } catch (e) {
    // Replaced while it waited: this request falls back, nothing is remembered, the next request sees the new file.
    if (e instanceof Changed) return { kind: "original", transient: true, reason: "changed" };
    if (e instanceof Refused) { await writeOwn(home, key, skip, Buffer.from(e.message.slice(0, 200))); return { kind: "original", transient: false, reason: e.message }; }
    backOff(key);
    const msg = e instanceof Error ? e.message : "failed";
    return { kind: "original", transient: true, reason: /timeout/i.test(msg) ? "timeout" : "failed" };
  }
  // A GIF still stands in for the animated GIF until its player starts, so it is kept even when it is not smaller.
  if (webp.length >= src.size && !(src.still && src.mime === "image/gif")) {
    await writeOwn(home, key, skip, Buffer.from("larger"));
    return { kind: "original", transient: false, reason: "preview would be larger" };
  }
  if (!(await writeOwn(home, key, out, webp))) return { kind: "original", transient: true, reason: "cache write failed" };
  return { kind: "preview", file: out, bytes: webp.length, etag: `"p${key.slice(0, 32)}"` };
}

/** Runs `fn` after every earlier scan, count and cleanup. */
function serial(fn: () => Promise<void>): Promise<void> {
  const s = state();
  s.chain = s.chain.then(fn).catch(() => {});
  return s.chain;
}

/** Writes one own file (temp file, then rename) and counts it. False when the write failed (then space is freed). */
async function writeOwn(home: string, key: string, target: string, data: Buffer): Promise<boolean> {
  const tmp = join(/*turbopackIgnore: true*/ home, `.${key}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try { await writeFile(tmp, data, { mode: 0o600, flag: "wx" }); await rename(tmp, target); }
  catch {
    await unlink(tmp).catch(() => {});
    void serial(() => evict(home));
    return false;
  }
  void serial(async () => {
    const s = state();
    // A count from a scan already saw this file.
    if (s.bytes === undefined) s.bytes = await scan(home, false); else s.bytes += data.length;
    if (s.bytes > cacheLimit()) await evict(home);
  });
  return true;
}

/** Regular files named like this module's own (links and anything else are skipped). */
async function ownFiles(home: string) {
  const out: { name: string; size: number; mtime: number; temp: boolean }[] = [];
  for (const name of await readdir(home).catch(() => [] as string[])) {
    const temp = OWN_TEMP.test(name);
    if (!temp && !OWN_FILE.test(name)) continue;
    const st = await lstat(join(/*turbopackIgnore: true*/ home, name)).catch(() => null);
    if (st?.isFile()) out.push({ name, size: st.size, mtime: st.mtimeMs, temp });
  }
  return out;
}

const writerGone = (pid: number): boolean => {
  if (!(pid > 1) || pid === process.pid) return false;
  try { process.kill(pid, 0); return false; } catch (e) { return (e as NodeJS.ErrnoException).code === "ESRCH"; }
};

/** Bytes of own files. With `sweep`, temp files whose writer has stopped, or that are old, are deleted. */
async function scan(home: string, sweep: boolean): Promise<number> {
  let total = 0;
  const now = Date.now();
  for (const f of await ownFiles(home)) {
    if (!f.temp) { total += f.size; continue; }
    if (sweep && (now - f.mtime > TEMP_MAX_AGE_MS || writerGone(Number(OWN_TEMP.exec(f.name)![1])))) await unlink(join(/*turbopackIgnore: true*/ home, f.name)).catch(() => {});
  }
  return total;
}

/** Oldest first (by write time) until the cache is at 80 % of its limit; also old temp files. Runs on the chain. */
async function evict(home: string): Promise<void> {
  const now = Date.now(), files = [];
  for (const f of await ownFiles(home)) {
    if (f.temp) { if (now - f.mtime > TEMP_MAX_AGE_MS) await unlink(join(/*turbopackIgnore: true*/ home, f.name)).catch(() => {}); continue; }
    files.push(f);
  }
  files.sort((a, b) => a.mtime - b.mtime);
  let total = files.reduce((n, f) => n + f.size, 0);
  const target = cacheLimit() * 0.8;
  for (const f of files) {
    if (total <= target) break;
    await unlink(join(/*turbopackIgnore: true*/ home, f.name)).then(() => { total -= f.size; }, () => {});
  }
  // Files written while this ran are counted by their own steps, queued after this one.
  state().bytes = total;
}

/** Wait until every queued count and cleanup has run (tests). */
export const previewEvictionDone = async () => {
  const s = state();
  for (let c = s.chain; ; c = s.chain) { await c; if (c === s.chain) return; }
};

const regularFile = async (path: string) => { const st = await lstat(path).catch(() => null); return st?.isFile() ? st : null; };

function cancel(job: Job): void {
  const s = state();
  job.cancelled = true;
  const at = s.queue.findIndex((q) => q.job === job);
  if (at >= 0) s.queue.splice(at, 1);
  if (s.inflight.get(job.key) === job) s.inflight.delete(job.key);
  job.resolve?.({ kind: "original", transient: true, reason: "nobody waiting" });
}

function startJob(src: PreviewSource, width: MediaPreviewWidth, home: string, key: string): Job | null {
  const s = state();
  if (s.active >= PREVIEW_CONCURRENCY && s.queue.length >= PREVIEW_QUEUE) return null;
  const job: Job = { key, promise: undefined as unknown as Promise<Done>, waiters: 0, started: false, cancelled: false };
  job.promise = new Promise<Done>((resolve) => {
    job.resolve = resolve;
    const go = () => {
      job.started = true; s.active++; s.maxActive = Math.max(s.maxActive, s.active);
      convert(src, width, home, key)
        .catch((): Done => ({ kind: "original", transient: true, reason: "failed" }))
        .then(resolve)
        .finally(() => {
          s.active--;
          if (s.inflight.get(key) === job) s.inflight.delete(key);
          s.queue.shift()?.go();
        });
    };
    if (s.active < PREVIEW_CONCURRENCY) go(); else s.queue.push({ job, go });
  });
  s.inflight.set(key, job);
  return job;
}

/** The job's result, or the original once the wait limit passes or the caller leaves. */
async function waitFor(job: Job, signal?: AbortSignal): Promise<Done> {
  job.waiters++;
  let timer: NodeJS.Timeout | undefined, onAbort: (() => void) | undefined;
  try {
    const late = new Promise<Done>((resolve) => { timer = setTimeout(() => resolve({ kind: "original", transient: true, reason: "slow" }), PREVIEW_WAIT_MS); timer.unref?.(); });
    const gone = new Promise<Done>((resolve) => {
      if (!signal) return;
      onAbort = () => resolve({ kind: "original", transient: true, reason: "caller left" });
      if (signal.aborted) onAbort(); else signal.addEventListener("abort", onAbort, { once: true });
    });
    return await Promise.race([job.promise, late, gone]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
    // A job that has not started and that nobody waits for any more is dropped; a started one finishes and is kept.
    if (--job.waiters === 0 && !job.started && !job.cancelled) cancel(job);
  }
}

/**
 * The preview of an already authorized, resolved file at one width, or why the original stands in. Never throws.
 * `signal` is the request's: when every caller of a queued job has gone, the job is dropped.
 */
export async function mediaPreview(src: PreviewSource, width: MediaPreviewWidth, signal?: AbortSignal): Promise<PreviewResult> {
  if (!PREVIEWABLE_MIMES.has(src.mime)) return { kind: "original", transient: false, reason: "type" };
  if (src.mime === "image/gif" && !src.still) return { kind: "original", transient: false, reason: "gif" };
  // A GIF still is worth making even from a small GIF: the point is not playing it yet.
  if (src.size < PREVIEW_MIN_SOURCE_BYTES && src.mime !== "image/gif") return { kind: "original", transient: false, reason: "small" };
  if (src.size > PREVIEW_MAX_SOURCE_BYTES) return { kind: "original", transient: false, reason: "too large" };
  let home: string;
  try { home = claimHome(); }
  catch (e) {
    if (!(e instanceof PreviewUnavailable)) console.warn("media previews unavailable");
    return { kind: "original", transient: true, reason: "cache unavailable" };
  }
  const key = previewKey(src, width), out = join(/*turbopackIgnore: true*/ home, `${key}.webp`);
  const hit = await regularFile(out);
  if (hit) return { kind: "preview", file: out, bytes: hit.size, etag: `"p${key.slice(0, 32)}"` };
  if (await regularFile(join(/*turbopackIgnore: true*/ home, `${key}.skip`))) return { kind: "original", transient: false, reason: "skipped" };
  const s = state(), until = s.backoff.get(key);
  if (until !== undefined) { if (until > Date.now()) return { kind: "original", transient: true, reason: "backing off" }; s.backoff.delete(key); }
  if (signal?.aborted) return { kind: "original", transient: true, reason: "caller left" };
  const job = s.inflight.get(key) ?? startJob(src, width, home, key);
  if (!job) return { kind: "original", transient: true, reason: "busy" };
  return waitFor(job, signal);
}

/** The bytes of a preview file; null when it vanished (evicted between lookup and read) or is not a regular file. */
export async function readPreview(file: string): Promise<Buffer | null> {
  let fh;
  try { fh = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch { return null; }
  try {
    const st = await fh.stat();
    return st.isFile() ? await fh.readFile() : null;
  } catch { return null; }
  finally { await fh.close(); }
}
