// @vitest-environment node
// Previews of /media/library and /media/store pictures (`?w=`). Every picture here is made in the test with sharp.
import { rmSync, symlinkSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, statSync, utimesSync, writeFileSync, writeSync, ftruncateSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { crc32 } from "node:zlib";
import sharp from "sharp";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getIdentityStore } from "@stash/data";
import { MEDIA_PREVIEW_FORMAT, MEDIA_PREVIEW_WIDTHS, mediaPreviewSet, mediaPreviewUrl } from "@stash/schema";
import * as libraryMedia from "@/app/media/library/[...path]/route";
import * as storeMedia from "@/app/media/store/[...path]/route";
import * as previews from "@/library/server/media-preview";
import { proxy } from "@/proxy";
import { googleReq, setupGoogleWorkspace } from "../auth/harness";

/** Paths whose conversion holds its slot until the gate opens: the slots are taken for as long as a test needs. */
const gates = new Map<string, Promise<void>>();
vi.mock("node:fs/promises", async (original) => {
  const m = await original<typeof import("node:fs/promises")>();
  const open = async (...a: Parameters<typeof m.open>) => { await gates.get(String(a[0])); return m.open(...a); };
  return { ...m, default: { ...m, open }, open };
});
/** Every read stream the media route opens. */
const streams: import("node:fs").ReadStream[] = [];
vi.mock("node:fs", async (original) => {
  const m = await original<typeof import("node:fs")>();
  const createReadStream = ((...a: Parameters<typeof m.createReadStream>) => { const st = m.createReadStream(...a); streams.push(st); return st; }) as typeof m.createReadStream;
  return { ...m, default: { ...m, createReadStream }, createReadStream };
});
/** When set, the sub-millisecond part of the mtime and ctime the media route sees: two writes within one millisecond. */
const subMs = { by: 0 };
vi.mock("@stash/data/media", async (original) => {
  const m = await original<typeof import("@stash/data/media")>();
  return { ...m, resolveMediaPath: (...a: Parameters<typeof m.resolveMediaPath>) => { const f = m.resolveMediaPath(...a); return subMs.by ? { ...f, mtimeMs: Math.floor(f.mtimeMs) + subMs.by, ctimeMs: Math.floor(f.ctimeMs) + subMs.by } : f; } };
});
vi.mock("@/library/server/media-preview", async (original) => {
  const m = await original<typeof import("@/library/server/media-preview")>();
  return { ...m, mediaPreview: vi.fn(m.mediaPreview) };
});
const lookups = vi.mocked(previews.mediaPreview);

const noise = (w: number, h: number, channels: 3 | 4 = 3) =>
  sharp({ create: { width: w, height: h, channels, background: { r: 120, g: 80, b: 40, alpha: 1 }, noise: { type: "gaussian", mean: 128, sigma: 60 } } });
const photoPng = (w = 1200, h = 900) => noise(w, h).png({ compressionLevel: 1 }).toBuffer();
/** Left half opaque noise, right half fully transparent. */
const transparentPng = async () => sharp({ create: { width: 800, height: 600, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
  .composite([{ input: await noise(400, 600).png().toBuffer(), left: 0, top: 0 }]).png().toBuffer();
/** 1000 x 400 pixels stored, EXIF orientation 6: shown as 400 x 1000. */
const rotatedJpeg = () => noise(1000, 400).jpeg({ quality: 95 }).withMetadata({ orientation: 6 }).toBuffer();
const frames = async () => [await noise(400, 300).png().toBuffer(), await noise(400, 300).png().toBuffer()];
const animatedWebp = async () => sharp(await frames(), { join: { animated: true } }).webp({ quality: 100 }).toBuffer();
/** Two flat frames: GIF encoding of noise is slow, and a GIF has no minimum size. */
const animatedGif = async () => {
  const flat = (c: string) => sharp({ create: { width: 400, height: 300, channels: 3, background: c } }).png().toBuffer();
  return sharp([await flat("#c83c28"), await flat("#2850c8")], { join: { animated: true } }).gif().toBuffer();
};
/** A real PNG with an acTL chunk after IHDR: an APNG to anyone reading the chunks. */
async function apng(): Promise<Buffer> {
  const png = await photoPng(600, 400), ihdrEnd = 8 + 12 + png.readUInt32BE(8);
  const data = Buffer.alloc(8); data.writeUInt32BE(2, 0); data.writeUInt32BE(0, 4);
  const type = Buffer.from("acTL"), chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0); type.copy(chunk, 4); data.copy(chunk, 8); chunk.writeUInt32BE(crc32(Buffer.concat([type, data])), 8 + data.length);
  return Buffer.concat([png.subarray(0, ihdrEnd), chunk, png.subarray(ihdrEnd)]);
}

let owner: string, member: string, ownerId: string, dir: string, library: string;
const UP = `uploads/u_${"a".repeat(32)}.png`, OTHER_ONLY = `uploads/u_${"b".repeat(32)}.png`;
const cacheDir = () => join(dirname(process.env.STASH_DB!), "media-previews");
const cacheFiles = () => existsSync(cacheDir()) ? readdirSync(cacheDir()).filter((n) => !n.startsWith(".")) : [];
const snapshot = (root: string): string[] => readdirSync(root, { recursive: true, withFileTypes: true })
  .map((e) => { const p = join(e.parentPath, e.name), st = statSync(p); return `${relative(root, p)}|${st.size}|${st.mtimeMs}`; }).sort();

function lib(path: string, opts: { w?: string | string[]; still?: boolean; method?: "GET" | "HEAD"; token?: string; scope?: string; headers?: Record<string, string> } = {}) {
  const ws = Array.isArray(opts.w) ? opts.w : opts.w === undefined ? [] : [opts.w];
  const q = ws.length ? "?" + ws.map((w) => `w=${encodeURIComponent(w)}`).join("&") + (opts.still ? "&still=1" : "") : "";
  const r = googleReq(`/media/library/${path}${q}`, opts.token ?? owner, opts.method ?? "GET", undefined, opts.scope ?? "personal");
  for (const [k, v] of Object.entries(opts.headers ?? {})) r.headers.set(k, v);
  return libraryMedia[opts.method ?? "GET"](r, { params: Promise.resolve({ path: path.split("/") }) });
}
function store(path: string, opts: { w?: string; method?: "GET" | "HEAD"; token?: string; scope?: string } = {}) {
  const r = googleReq(`/media/store/${path}${opts.w ? `?w=${opts.w}` : ""}`, opts.token ?? owner, opts.method ?? "GET", undefined, opts.scope ?? "personal");
  return storeMedia[opts.method ?? "GET"](r, { params: Promise.resolve({ path: path.split("/") }) });
}
const bytes = async (res: Response) => Buffer.from(await res.arrayBuffer());
const putLibrary = (name: string, data: Buffer) => { mkdirSync(dirname(join(library, name)), { recursive: true }); writeFileSync(join(library, name), data); };

beforeEach(() => {
  ({ owner, member, ownerId, dir } = setupGoogleWorkspace("media-previews"));
  library = process.env.STASH_DATA_HOME!;
  lookups.mockClear(); previews.resetPreviewStats();
  streams.length = 0; subMs.by = 0;
});
/** Polls a condition the code under test exposes, instead of guessing how long it takes on a slow machine. */
const until = (what: () => boolean, label: string) => vi.waitFor(() => { if (!what()) throw new Error(`still waiting: ${label}`); }, { timeout: 20_000, interval: 5 });
/** Holds a path's conversion in its slot until the returned function is called. */
const openers = new Set<() => void>();
const hold = (path: string) => {
  let open!: () => void;
  gates.set(path, new Promise<void>((r) => { open = r; }));
  const release = () => { gates.delete(path); openers.delete(release); open(); };
  openers.add(release);
  return release;
};
const sourceOf = (name: string) => {
  const path = join(library, name), st = statSync(path);
  return { root: "library" as const, workspaceId: "personal", path, mime: "image/png", size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ino: st.ino };
};
/** Takes both conversion slots with held jobs; returns the release. */
async function fillSlots(): Promise<() => Promise<void>> {
  const names = ["p/busy-0.png", "p/busy-1.png"];
  for (const n of names) putLibrary(n, await photoPng(300, 240));
  const releases = names.map((n) => hold(join(library, n)));
  const busy = names.map((n) => previews.mediaPreview(sourceOf(n), 1920));
  await until(() => previews.previewStats().active === previews.PREVIEW_CONCURRENCY, "both slots taken");
  return async () => { for (const r of releases) r(); await Promise.all(busy); };
}
const fds = () => readdirSync(process.platform === "linux" ? "/proc/self/fd" : "/dev/fd").length;
// A test that failed while holding slots must not leave them taken for the next one.
afterEach(async () => { vi.unstubAllEnvs(); for (const r of [...openers]) r(); await until(() => previews.previewStats().active === 0, "slots free"); });

describe("access runs before any preview lookup", () => {
  it("store: an unregistered, foreign-workspace or wrong-member path never reaches the cache", async () => {
    const db = getIdentityStore().db, png = await photoPng();
    for (const [w, name] of [["personal", UP], ["other", OTHER_ONLY]] as const) {
      mkdirSync(join(dir, "store", "workspaces", w, "uploads"), { recursive: true }); writeFileSync(join(dir, "store", "workspaces", w, name), png);
      db.prepare("INSERT INTO uploads VALUES (?,?,?,?,?,?,?,?)").run(w, name, name, ownerId, "image", png.length, "2026-12-08", "ready");
    }
    const ok = await store(UP, { w: "320" });
    expect([ok.status, ok.headers.get("content-type")]).toEqual([200, "image/webp"]);
    expect(lookups).toHaveBeenCalledTimes(1);
    lookups.mockClear();
    // Registered only in "other": personal gets the same 404 as for a missing file, with or without ?w, and a bad width
    // does not change the answer either.
    for (const w of ["320", "999", undefined]) expect((await store(OTHER_ONLY, { w })).status).toBe(404);
    // The personal upload's path asked for in "other", where it is not registered: 404, though a preview of it is cached.
    expect((await store(UP, { w: "320", scope: "other" })).status).toBe(404);
    // A member of personal only, asking in other: 403.
    expect((await store(OTHER_ONLY, { w: "320", scope: "other", token: member })).status).toBe(403);
    expect(lookups).not.toHaveBeenCalled();
  });

  it("library: a caller outside the workspace is refused first; each workspace has its own cache key", async () => {
    putLibrary("p/photo.png", await photoPng());
    expect((await lib("p/photo.png", { w: "320", scope: "other", token: member })).status).toBe(403);
    expect((await lib("p/missing.png", { w: "320" })).status).toBe(404);
    expect((await lib("../escape.png", { w: "320" })).status).toBe(400);
    expect(lookups).not.toHaveBeenCalled();
    const a = await lib("p/photo.png", { w: "320" }), b = await lib("p/photo.png", { w: "320", scope: "other" });
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(a.headers.get("etag")).not.toBe(b.headers.get("etag"));
    expect(cacheFiles().filter((n) => n.endsWith(".webp"))).toHaveLength(2);
  });
});

describe("conversion", () => {
  it("refuses widths outside the fixed list, after access", async () => {
    putLibrary("p/photo.png", await photoPng(800, 600));
    for (const w of ["100", "321", "abc", "", "-320", "320.0", "1e3", ["320", "640"]]) expect((await lib("p/photo.png", { w })).status, String(w)).toBe(400);
    for (const q of ["?still=1", "?w=320&still=0", "?w=320&still=1&still=1", "?w=320&still="]) {
      const r = googleReq(`/media/library/p/photo.png${q}`, owner, "GET", undefined, "personal");
      expect((await libraryMedia.GET(r, { params: Promise.resolve({ path: ["p", "photo.png"] }) })).status, q).toBe(400);
    }
    for (const w of MEDIA_PREVIEW_WIDTHS) {
      const res = await lib("p/photo.png", { w: String(w) }), meta = await sharp(await bytes(res)).metadata();
      expect([res.status, res.headers.get("content-type"), meta.format, meta.width]).toEqual([200, "image/webp", "webp", Math.min(w, 800)]);
    }
  });

  it("never enlarges, keeps transparency, follows EXIF rotation and strips metadata", async () => {
    putLibrary("p/narrow.png", await photoPng(300, 200));
    const narrow = await sharp(await bytes(await lib("p/narrow.png", { w: "640" }))).metadata();
    expect([narrow.format, narrow.width, narrow.height]).toEqual(["webp", 300, 200]);

    putLibrary("p/alpha.png", await transparentPng());
    const alpha = await bytes(await lib("p/alpha.png", { w: "320" }));
    const { data, info } = await sharp(alpha).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    expect([info.width, info.height, (await sharp(alpha).metadata()).hasAlpha]).toEqual([320, 240, true]);
    const alphaAt = (x: number, y: number) => data[(y * info.width + x) * info.channels + 3];
    expect([alphaAt(40, 120), alphaAt(300, 120)]).toEqual([255, 0]);

    putLibrary("p/rotated.jpg", await rotatedJpeg());
    const rotated = await bytes(await lib("p/rotated.jpg", { w: "320" })), meta = await sharp(rotated).metadata();
    expect([meta.width, meta.height, meta.orientation, meta.exif, meta.icc]).toEqual([320, 800, undefined, undefined, undefined]);
  });

  it("a GIF's preview, when asked for, is a still of its first frame", async () => {
    const gif = await animatedGif();
    putLibrary("p/anim.gif", gif);
    const res = await lib("p/anim.gif", { w: "320", still: true }), meta = await sharp(await bytes(res)).metadata();
    expect([res.status, res.headers.get("content-type"), meta.format, meta.pages ?? 1, meta.width]).toEqual([200, "image/webp", "webp", 1, 320]);
    const original = await lib("p/anim.gif");
    expect([original.headers.get("content-type"), (await bytes(original)).equals(gif)]).toEqual(["image/gif", true]);
  });

  it("serves the original for animated WebP, APNG, SVG, text posing as PNG, small, corrupt and oversized files", async () => {
    const cases: [string, Buffer][] = [
      ["p/anim.webp", await animatedWebp()], ["p/anim.png", await apng()],
      ["p/fake.png", Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg">${"<!-- pad -->".repeat(6000)}</svg>`)],
      ["p/small.png", await sharp({ create: { width: 64, height: 64, channels: 3, background: "#123456" } }).png().toBuffer()],
      ["p/corrupt.jpg", Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(80_000, 7)])],
      ["p/bomb.png", await sharp({ create: { width: 9000, height: 9000, channels: 3, background: "#336699" } }).png().toBuffer()],
    ];
    for (const [name, data] of cases) {
      expect(data.length >= previews.PREVIEW_MIN_SOURCE_BYTES || name === "p/small.png", name).toBe(true);
      putLibrary(name, data);
      const res = await lib(name, { w: "320" });
      expect([res.status, res.headers.get("content-type") === "image/webp", (await bytes(res)).equals(data)], name).toEqual([200, name.endsWith(".webp"), true]);
    }
    // Oversized in bytes: a sparse file past the cap is never read.
    const big = join(library, "p/huge.jpg"), fd = openSync(big, "w");
    writeSync(fd, Buffer.from([0xff, 0xd8, 0xff])); ftruncateSync(fd, previews.PREVIEW_MAX_SOURCE_BYTES + 1); closeSync(fd);
    const huge = await lib("p/huge.jpg", { w: "320", method: "HEAD" });
    expect([huge.status, huge.headers.get("content-type"), huge.headers.get("content-length")]).toEqual([200, "image/jpeg", String(previews.PREVIEW_MAX_SOURCE_BYTES + 1)]);
    // Raw SVG stays unserved, preview or not.
    putLibrary("p/raw.svg", Buffer.from("<svg/>"));
    expect([(await lib("p/raw.svg")).status, (await lib("p/raw.svg", { w: "320" })).status]).toEqual([415, 415]);
    // Refusals are remembered on disk, and a corrupt file is backed off for a while: none is converted again.
    const before = previews.previewStats().conversions;
    for (const [name] of cases) await lib(name, { w: "320" });
    expect(previews.previewStats().conversions).toBe(before);
  });

  it("a replaced file gets a new preview", async () => {
    putLibrary("p/swap.png", await photoPng(800, 600));
    const first = await lib("p/swap.png", { w: "320" }), firstBody = await bytes(first);
    putLibrary("p/swap.png", await photoPng(600, 800));
    const t = new Date(Date.now() + 5_000); utimesSync(join(library, "p/swap.png"), t, t);
    const second = await lib("p/swap.png", { w: "320" }), meta = await sharp(await bytes(second)).metadata();
    expect(second.headers.get("etag")).not.toBe(first.headers.get("etag"));
    expect([(await sharp(firstBody).metadata()).height, meta.height]).toEqual([240, 427]);
  });
});

describe("load control and the cache", () => {
  it("twenty simultaneous requests convert once", async () => {
    putLibrary("p/busy.png", await photoPng());
    const all = await Promise.all(Array.from({ length: 20 }, () => lib("p/busy.png", { w: "640" })));
    const bodies = await Promise.all(all.map(bytes));
    expect(all.every((r) => r.status === 200 && r.headers.get("content-type") === "image/webp")).toBe(true);
    expect(bodies.every((b) => b.equals(bodies[0]!))).toBe(true);
    expect(previews.previewStats().conversions).toBe(1);
  });

  it("runs at most PREVIEW_CONCURRENCY conversions at once and keeps the cache under its size limit", async () => {
    for (let i = 0; i < 10; i++) putLibrary(`p/many-${i}.png`, await photoPng(500, 400));
    const one = (await bytes(await lib("p/many-0.png", { w: "320" }))).length;
    vi.stubEnv("STASH_MEDIA_PREVIEW_CACHE_BYTES", String(one * 4));
    const res = await Promise.all(Array.from({ length: 10 }, (_, i) => lib(`p/many-${i}.png`, { w: "640" })));
    expect(res.every((r) => r.status === 200)).toBe(true);
    await previews.previewEvictionDone();
    expect(previews.previewStats().maxActive).toBeLessThanOrEqual(previews.PREVIEW_CONCURRENCY);
    expect(previews.previewStats().maxActive).toBeGreaterThan(1);
    const total = cacheFiles().reduce((n, f) => n + statSync(join(cacheDir(), f)).size, 0);
    expect(total).toBeLessThanOrEqual(one * 4);
    expect(existsSync(join(cacheDir(), previews.PREVIEW_ROOT_MARKER))).toBe(true);
  });

  it("never writes in the library, and refuses a cache folder that overlaps it", async () => {
    putLibrary("p/photo.png", await photoPng());
    putLibrary("p/alpha.png", await transparentPng());
    const before = snapshot(library);
    for (const w of ["160", "320", "640"]) { await lib("p/photo.png", { w }); await lib("p/alpha.png", { w }); }
    expect(snapshot(library)).toEqual(before);
    expect(relative(library, cacheDir()).startsWith("..")).toBe(true);
    // A library (or media folder) at the cache's place is refused.
    vi.stubEnv("STASH_DATA_HOME", cacheDir());
    expect(() => previews.previewHome()).toThrow(previews.PreviewUnavailable);
    vi.stubEnv("STASH_DATA_HOME", library); vi.stubEnv("STASH_STORE_MEDIA", join(cacheDir(), "store"));
    expect(() => previews.previewHome()).toThrow(previews.PreviewUnavailable);
  });
});

describe("HTTP", () => {
  it("HEAD, ETag and 304 for previews and originals; ranges stay on originals", async () => {
    const png = await photoPng();
    putLibrary("p/photo.png", png);
    const get = await lib("p/photo.png", { w: "320" }), body = await bytes(get), etag = get.headers.get("etag")!;
    expect([get.headers.get("content-length"), get.headers.get("x-content-type-options"), etag]).toEqual([String(body.length), "nosniff", expect.stringMatching(/^"p[0-9a-f]{32}"$/)]);
    const head = await lib("p/photo.png", { w: "320", method: "HEAD" });
    expect([head.status, head.headers.get("content-length"), head.headers.get("etag"), (await bytes(head)).length]).toEqual([200, String(body.length), etag, 0]);
    const cached = await lib("p/photo.png", { w: "320", headers: { "if-none-match": etag } });
    expect([cached.status, (await bytes(cached)).length]).toEqual([304, 0]);
    // A preview is always sent whole.
    const ranged = await lib("p/photo.png", { w: "320", headers: { range: "bytes=0-9" } });
    expect([ranged.status, (await bytes(ranged)).equals(body)]).toEqual([200, true]);
    // Originals: ranges as before, plus an ETag that revalidates whole-file requests.
    const part = await lib("p/photo.png", { headers: { range: "bytes=0-9" } });
    expect([part.status, part.headers.get("content-range"), (await bytes(part)).equals(png.subarray(0, 10))]).toEqual([206, `bytes 0-9/${png.length}`, true]);
    const whole = await lib("p/photo.png"), oetag = whole.headers.get("etag")!;
    expect([whole.status, whole.headers.get("accept-ranges"), oetag.startsWith('"o')]).toEqual([200, "bytes", true]);
    expect((await lib("p/photo.png", { headers: { "if-none-match": oetag } })).status).toBe(304);
    // Conditions before ranges: a matching If-None-Match is a 304 with any Range, a bad one included.
    for (const range of ["bytes=0-0", `bytes=${png.length}-`, "bytes=abc"]) {
      const r = await lib("p/photo.png", { headers: { "if-none-match": oetag, range } });
      expect([r.status, r.headers.get("content-range"), (await bytes(r)).length], range).toEqual([304, null, 0]);
    }
    // HEAD ignores Range: the whole file's headers, no slice.
    const headRange = await lib("p/photo.png", { method: "HEAD", headers: { range: "bytes=0-9" } });
    expect([headRange.status, headRange.headers.get("content-length"), headRange.headers.get("content-range"), headRange.headers.get("etag")]).toEqual([200, String(png.length), null, oetag]);
    // A stale If-None-Match keeps the range.
    expect((await lib("p/photo.png", { headers: { "if-none-match": '"o1-2-3-4"', range: "bytes=0-0" } })).status).toBe(206);
    expect((await lib("p/photo.png", { headers: { range: `bytes=${png.length}-` } })).status).toBe(416);
    // If-Range: the current ETag keeps the slice; an old ETag, a weak one or a date gets the whole file.
    expect((await lib("p/photo.png", { headers: { range: "bytes=0-9", "if-range": oetag } })).status).toBe(206);
    for (const stale of ['"o1-2-3-4"', `W/${oetag}`, "Tue, 01 Dec 2026 00:00:00 GMT"]) {
      const r = await lib("p/photo.png", { headers: { range: "bytes=0-9", "if-range": stale } });
      expect([r.status, r.headers.get("content-range"), (await bytes(r)).equals(png)]).toEqual([200, null, true]);
    }
  });

  it("open mode: previews keep the hour-long private cache; an original standing in for now is not kept", async () => {
    vi.stubEnv("STASH_AUTH_MODE", "open"); vi.stubEnv("STASH_PUBLIC_ORIGIN", undefined);
    putLibrary("p/photo.png", await photoPng());
    const open = (w?: string) => libraryMedia.GET(new NextRequest(`http://127.0.0.1:5340/media/library/p/photo.png${w ? `?w=${w}` : ""}`, { headers: { host: "127.0.0.1:5340", "sec-fetch-site": "same-origin" } }), { params: Promise.resolve({ path: ["p", "photo.png"] }) });
    const preview = await open("320"), original = await open();
    expect([preview.status, preview.headers.get("content-type"), preview.headers.get("cache-control")]).toEqual([200, "image/webp", "private, max-age=3600"]);
    expect([original.status, original.headers.get("cache-control")]).toEqual([200, "private, max-age=3600"]);
    // The cache folder is unusable (a file stands where it goes): the original comes, marked not to be stored.
    rmSync(cacheDir(), { recursive: true }); writeFileSync(cacheDir(), "not a folder");
    const fallback = await open("640");
    expect([fallback.status, fallback.headers.get("content-type"), fallback.headers.get("cache-control"), fallback.headers.get("etag")]).toEqual([200, "image/png", "private, no-store", null]);
  });
});

describe("the remote origin and the server-wide cap", () => {
  const ONE_HOUR = "private, max-age=3600";
  const openMode = () => { vi.stubEnv("STASH_AUTH_MODE", "open"); vi.stubEnv("STASH_PUBLIC_ORIGIN", undefined); };
  const local = (path: string, q: string, headers: Record<string, string> = {}) =>
    libraryMedia.GET(new NextRequest(`http://127.0.0.1:5694/media/library/${path}${q}`, { headers: { host: "127.0.0.1:5694", "sec-fetch-site": "same-origin", ...headers } }), { params: Promise.resolve({ path: path.split("/") }) });

  it("the remote origin (STASH_OPEN_REMOTE_ORIGIN) gets the same checks, bytes and ETag as 127.0.0.1, from one conversion", async () => {
    openMode();
    const host = "team-host.example:5692", origin = `https://${host}`;
    vi.stubEnv("STASH_OPEN_REMOTE_ORIGIN", origin); vi.stubEnv("STASH_OPEN_REMOTE_SYNC_HOST", "team-host.example:5693"); vi.stubEnv("STASH_WEB_PORT", "5694");
    putLibrary("p/photo.png", await photoPng());
    const [here, remote] = await Promise.all([local("p/photo.png", "?w=640"), local("p/photo.png", "?w=640", { host })]);
    expect([here.status, remote.status, remote.headers.get("content-type"), remote.headers.get("cache-control")]).toEqual([200, 200, "image/webp", ONE_HOUR]);
    expect(remote.headers.get("etag")).toBe(here.headers.get("etag"));
    expect((await bytes(remote)).equals(await bytes(here))).toBe(true);
    expect(previews.previewStats().conversions).toBe(1);
    lookups.mockClear();
    for (const h of [{ host: "foreign.example" }, { host, "sec-fetch-site": "cross-site" }, { host, "sec-fetch-site": "same-site" }] as Record<string, string>[]) {
      expect((await local("p/photo.png", "?w=640", h)).status, JSON.stringify(h)).toBe(403);
    }
    expect(lookups).not.toHaveBeenCalled();
  });

  it("a /w/<workspace> media URL keeps its preview query through the proxy's rewrite", async () => {
    const r = googleReq("/w/personal/media/store/uploads/a.gif?w=320&still=1&v=1", owner, "GET", undefined, "");
    r.headers.set("sec-fetch-site", "same-origin");
    const res = await proxy(r), target = new URL(res.headers.get("x-middleware-rewrite")!);
    expect([target.pathname, target.search]).toEqual(["/media/store/uploads/a.gif", "?w=320&still=1&v=1"]);
  });

  it("the conversion limit is for the whole server: many callers in two workspaces stay within the cap", async () => {
    for (let i = 0; i < 6; i++) putLibrary(`p/cap-${i}.png`, await photoPng(500, 400));
    const res = await Promise.all(Array.from({ length: 6 }, (_, i) => ["personal", "other"].map((scope) => lib(`p/cap-${i}.png`, { w: "320", scope }))).flat());
    expect(res.every((r) => r.status === 200 && r.headers.get("content-type") === "image/webp")).toBe(true);
    expect(previews.previewStats().conversions).toBe(12);
    expect(previews.previewStats().maxActive).toBeLessThanOrEqual(previews.PREVIEW_CONCURRENCY);
    expect(previews.previewStats().maxActive).toBeGreaterThan(1);
  });
});

describe("URL helpers", () => {
  it("build a preview set only for local pictures that can have one", () => {
    expect(mediaPreviewUrl("/media/library/a/b.png", 320)).toBe("/media/library/a/b.png?w=320");
    expect(mediaPreviewUrl("/media/library/a.gif", 320)).toBe("/media/library/a.gif");
    for (const u of ["/media/library/a.gif", "/media/library/a.svg", "/media/store/a.mp4", "https://x.test/a.png", "/api/x.png", "/media/library/a.png?x=1"]) {
      expect(mediaPreviewUrl(u, 320)).toBe(u); expect(mediaPreviewSet(u)).toBeNull();
    }
    expect(mediaPreviewSet("/w/team/media/store/makes/m_1/u.jpg", 500)).toEqual({
      src: "/w/team/media/store/makes/m_1/u.jpg?w=640",
      srcSet: "/w/team/media/store/makes/m_1/u.jpg?w=160 160w, /w/team/media/store/makes/m_1/u.jpg?w=320 320w, /w/team/media/store/makes/m_1/u.jpg?w=640 500w",
    });
    expect(mediaPreviewSet("/media/library/a.png", 120)).toBeNull();
    expect(mediaPreviewSet("/media/library/a.png", null, 160)?.srcSet.split(", ")).toHaveLength(MEDIA_PREVIEW_WIDTHS.length);
    expect(MEDIA_PREVIEW_WIDTHS.at(-1)).toBe(1920);
  });

  it("carry the output version on write-once uploads only, and still=1 on GIF stills only", () => {
    const up = `/w/team/media/store/uploads/u_${"a".repeat(32)}.png`;
    expect(mediaPreviewSet(up, 300, 320)).toEqual({ src: `${up}?w=320&v=${MEDIA_PREVIEW_FORMAT}`, srcSet: `${up}?w=160&v=${MEDIA_PREVIEW_FORMAT} 160w, ${up}?w=320&v=${MEDIA_PREVIEW_FORMAT} 300w` });
    expect(mediaPreviewUrl("/media/library/a.png", 320)).toBe("/media/library/a.png?w=320");
    expect(mediaPreviewSet("/media/library/a.gif", 480, 320, true)?.src).toBe("/media/library/a.gif?w=320&still=1");
    // A small GIF still gets a set too: its point is not playing yet.
    expect(mediaPreviewSet("/media/library/a.gif", 100, 320, true)?.src).toBe("/media/library/a.gif?w=160&still=1");
    expect(mediaPreviewSet("/media/library/a.png", 480, 320, true)?.src).toBe("/media/library/a.png?w=320");
  });
});

describe("review fixes", () => {
  const openLocal = (path: string, q: string, headers: Record<string, string> = {}) =>
    libraryMedia.GET(new NextRequest(`http://127.0.0.1:5694/media/library/${path}${q}`, { headers: { host: "127.0.0.1:5694", "sec-fetch-site": "same-origin", ...headers } }), { params: Promise.resolve({ path: path.split("/") }) });
  /** Same size every time (stored, not compressed), so only the pixels differ. */
  const flat = (r: number) => sharp({ create: { width: 400, height: 300, channels: 3, background: { r, g: 0, b: 0 } } }).png({ compressionLevel: 0 }).toBuffer();

  it("library previews are never kept for a year, whatever the URL carries", async () => {
    vi.stubEnv("STASH_AUTH_MODE", "open"); vi.stubEnv("STASH_PUBLIC_ORIGIN", undefined);
    putLibrary("p/photo.png", await photoPng());
    const old = new Date("2026-01-01T00:00:00Z"); utimesSync(join(library, "p/photo.png"), old, old);
    // The token an earlier build put in library URLs: the hash of library.json's stamp.
    const { createHash } = await import("node:crypto");
    const { readFileSync } = await import("node:fs");
    const generated = JSON.parse(readFileSync(join(library, "library.json"), "utf8")).generated as string;
    const token = createHash("sha256").update(generated).digest("hex").slice(0, 12);
    for (const q of ["?w=320", `?w=320&v=${token}`, "?w=320&v=1"]) {
      const res = await openLocal("p/photo.png", q);
      expect([res.status, res.headers.get("content-type"), res.headers.get("cache-control")], q).toEqual([200, "image/webp", "private, max-age=3600"]);
    }
  });

  it("a file replaced in place with the same size and mtime gets a new preview and a new ETag", async () => {
    vi.stubEnv("STASH_AUTH_MODE", "open"); vi.stubEnv("STASH_PUBLIC_ORIGIN", undefined);
    const red = await flat(250), black = await flat(5);
    expect(red.length).toBe(black.length);
    putLibrary("p/same.png", red);
    const file = join(library, "p/same.png"), when = new Date("2026-06-01T00:00:00Z");
    utimesSync(file, when, when);
    const st = statSync(file);
    const first = await openLocal("p/same.png", "?w=160"), firstOriginal = await openLocal("p/same.png", "");
    await new Promise((r) => setTimeout(r, 20));
    writeFileSync(file, black); utimesSync(file, when, when);
    const after = statSync(file);
    expect([after.size, after.mtimeMs, after.ino]).toEqual([st.size, st.mtimeMs, st.ino]);
    const second = await openLocal("p/same.png", "?w=160"), secondOriginal = await openLocal("p/same.png", "");
    expect(second.headers.get("etag")).not.toBe(first.headers.get("etag"));
    expect(secondOriginal.headers.get("etag")).not.toBe(firstOriginal.headers.get("etag"));
    const px = async (res: Response) => (await sharp(await bytes(res)).raw().toBuffer())[0];
    const [before, now] = [await px(first), await px(second)];
    expect(before! > 200 && now! < 50, `${before} -> ${now}`).toBe(true);
    expect(previews.previewStats().conversions).toBe(2);
  });

  it("an upload preview carrying the current format version is kept for a year; failures and errors never are", async () => {
    vi.stubEnv("STASH_AUTH_MODE", "open"); vi.stubEnv("STASH_PUBLIC_ORIGIN", undefined);
    const { MEDIA_PREVIEW_FORMAT } = await import("@stash/schema");
    const ws = join(dir, "store", "workspaces", "personal", "uploads");
    const stub = (name: string, data: Buffer) => { mkdirSync(ws, { recursive: true }); writeFileSync(join(ws, name), data); };
    const up = (name: string, q: string, headers: Record<string, string> = {}) =>
      storeMedia.GET(new NextRequest(`http://127.0.0.1:5694/media/store/uploads/${name}${q}`, { headers: { host: "127.0.0.1:5694", "sec-fetch-site": "same-origin", ...headers } }), { params: Promise.resolve({ path: ["uploads", name] }) });
    const good = `u_${"e".repeat(32)}.png`, corrupt = `u_${"f".repeat(32)}.jpg`;
    stub(good, await photoPng());
    stub(corrupt, Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(80_000, 7)]));
    const db = getIdentityStore().db;
    for (const n of [good, corrupt]) db.prepare("INSERT INTO uploads VALUES (?,?,?,?,?,?,?,?)").run("personal", `uploads/${n}`, `uploads/${n}`, ownerId, "image", 1, "2026-12-08", "ready");
    const year = "private, max-age=31536000, immutable";
    const pinned = await up(good, `?w=320&v=${MEDIA_PREVIEW_FORMAT}`);
    expect([pinned.status, pinned.headers.get("content-type"), pinned.headers.get("cache-control")]).toEqual([200, "image/webp", year]);
    expect((await up(good, "?w=320")).headers.get("cache-control")).toBe("private, max-age=3600");
    expect((await up(good, `?w=320&v=${MEDIA_PREVIEW_FORMAT + 1}`)).headers.get("cache-control")).toBe("private, max-age=3600");
    // A corrupt picture: the original stands in, not kept, and not remembered as refused for good.
    const bad = await up(corrupt, `?w=320&v=${MEDIA_PREVIEW_FORMAT}`);
    expect([bad.status, bad.headers.get("content-type"), bad.headers.get("cache-control")]).toEqual([200, "image/jpeg", "private, no-store"]);
    expect(cacheFiles().some((n) => n.endsWith(".skip"))).toBe(false);
    // An original with a bad range: an error, never kept.
    const range = await up(good, `?v=${MEDIA_PREVIEW_FORMAT}`, { range: "bytes=99999999-" });
    expect([range.status, range.headers.get("cache-control")]).toEqual([416, "private, no-store"]);
  });

  it("a GIF comes back animated unless the URL asks for its first-frame still", async () => {
    const gif = await animatedGif();
    putLibrary("p/loop.gif", gif);
    const still = await lib("p/loop.gif", { w: "320", still: true });
    const plain = await lib("p/loop.gif", { w: "320" });
    expect([still.headers.get("content-type"), plain.headers.get("content-type")]).toEqual(["image/webp", "image/gif"]);
    expect((await bytes(plain)).equals(gif)).toBe(true);
  });

  it("the cache stays under a tiny limit, counting refusals, with conversions finishing during cleanup", async () => {
    vi.stubEnv("STASH_MEDIA_PREVIEW_CACHE_BYTES", "500");
    const names: string[] = [];
    for (let i = 0; i < 10; i++) { const n = `p/tiny-${i}.png`; putLibrary(n, await photoPng(300, 240)); names.push(n); }
    // Refusals leave small marker files; 80 of them alone are past the limit.
    const anim = await animatedWebp();
    for (let i = 0; i < 40; i++) { const n = `p/anim-${i}.webp`; putLibrary(n, anim); names.push(n); }
    const total = () => cacheFiles().reduce((n, f) => n + statSync(join(cacheDir(), f)).size, 0);
    // Refusals alone: their markers count too.
    await Promise.all(names.filter((n) => n.endsWith(".webp")).flatMap((n) => ["160", "320"].map((w) => lib(n, { w }))));
    await previews.previewEvictionDone();
    expect(total()).toBeLessThanOrEqual(500);
    // Then everything at once, so conversions finish while a cleanup runs.
    await Promise.all(names.flatMap((n) => ["160", "320", "640"].map((w) => lib(n, { w }))));
    await previews.previewEvictionDone();
    expect(total()).toBeLessThanOrEqual(500);
  }, 30_000);

  it("abandoned temp files are swept when the folder is claimed; files that are not its own are kept", async () => {
    mkdirSync(cacheDir(), { recursive: true });
    writeFileSync(join(cacheDir(), previews.PREVIEW_ROOT_MARKER), "x");
    const dead = `.${"a".repeat(64)}.999999.${"b".repeat(12)}.tmp`, live = `.${"c".repeat(64)}.${process.pid}.${"d".repeat(12)}.tmp`;
    writeFileSync(join(cacheDir(), dead), "partial"); writeFileSync(join(cacheDir(), live), "partial");
    writeFileSync(join(cacheDir(), "notes.txt"), "keep");
    putLibrary("p/photo.png", await photoPng());
    expect((await lib("p/photo.png", { w: "320" })).status).toBe(200);
    await previews.previewEvictionDone();
    const names = readdirSync(cacheDir());
    expect(names).not.toContain(dead);
    expect(names).toEqual(expect.arrayContaining([live, "notes.txt"]));
  });
});

describe("safety audit fixes", () => {
  it("S1: an SVG posing as AVIF never reaches a parser; the SVG, PDF, TIFF and VIPS loaders are blocked", async () => {
    const polyglot = Buffer.from(`<!--ftypavif--><svg xmlns="http://www.w3.org/2000/svg" width="4000" height="3000">${"<!-- pad -->".repeat(6000)}</svg>`);
    expect(previews.sniffStill(polyglot)).toBe("other");
    for (const name of ["p/poly.avif", "p/poly.png", "p/poly.jpg"]) {
      putLibrary(name, polyglot);
      const res = await lib(name, { w: "320" });
      expect([res.status, res.headers.get("content-type") === "image/webp", (await bytes(res)).equals(polyglot)], name).toEqual([200, false, true]);
    }
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>');
    await expect(sharp(svg).metadata()).rejects.toThrow(/blocked|unsupported/i);
    // A real AVIF still converts.
    const avif = await noise(400, 300).avif({ quality: 90, effort: 0 }).toBuffer();
    expect(avif.length).toBeGreaterThanOrEqual(previews.PREVIEW_MIN_SOURCE_BYTES);
    putLibrary("p/real.avif", avif);
    expect((await lib("p/real.avif", { w: "320" })).headers.get("content-type")).toBe("image/webp");
  });

  it("S2: two conversions at once, and libvips uses two threads", () => {
    expect(previews.PREVIEW_CONCURRENCY).toBe(2);
    expect(sharp.concurrency()).toBe(2);
  });

  it("S3: a queued job every caller left is dropped; a shared job survives one caller leaving", async () => {
    putLibrary("p/q-2.png", await photoPng(300, 240));
    const src = () => sourceOf("p/q-2.png");
    const release = await fillSlots();
    const leaving = new AbortController(), queued = previews.mediaPreview(src(), 320, leaving.signal);
    await until(() => previews.previewStats().queued === 1, "the third job queued");
    leaving.abort();
    expect(await queued).toMatchObject({ kind: "original", transient: true });
    expect(previews.previewStats().queued).toBe(0);
    await release();
    expect(previews.previewStats().conversions).toBe(2);
    expect(cacheFiles().filter((n) => n.endsWith(".webp"))).toHaveLength(2);
    // Two callers share one job; one leaves, the other still gets the preview, from one conversion.
    previews.resetPreviewStats();
    const a = new AbortController(), first = previews.mediaPreview(src(), 640, a.signal), second = previews.mediaPreview(src(), 640);
    a.abort();
    expect(await first).toMatchObject({ kind: "original", transient: true });
    expect(await second).toMatchObject({ kind: "preview" });
    expect(previews.previewStats().conversions).toBe(1);
  });

  it("S4: a link planted in the cache folder is never read", async () => {
    putLibrary("p/photo.png", await photoPng());
    const first = await lib("p/photo.png", { w: "320" }), good = await bytes(first);
    const [webp] = cacheFiles().filter((n) => n.endsWith(".webp"));
    const secret = join(dir, "secret.bin"); writeFileSync(secret, "not for the browser");
    rmSync(join(cacheDir(), webp!)); symlinkSync(secret, join(cacheDir(), webp!));
    const again = await lib("p/photo.png", { w: "320" }), body = await bytes(again);
    expect(body.toString()).not.toContain("not for the browser");
    expect([again.headers.get("content-type"), (await sharp(body).metadata()).format]).toEqual(["image/webp", "webp"]);
    expect(body.length).toBe(good.length);
    const link = join(dir, "planted.webp"); symlinkSync(secret, link);
    expect(await previews.readPreview(link)).toBeNull();
  });

  it("S5: in Google sign-in mode a preview, an upload's included, is still private, no-store", async () => {
    putLibrary("p/photo.png", await photoPng());
    const db = getIdentityStore().db, png = await photoPng();
    mkdirSync(join(dir, "store", "workspaces", "personal", "uploads"), { recursive: true }); writeFileSync(join(dir, "store", "workspaces", "personal", UP), png);
    db.prepare("INSERT INTO uploads VALUES (?,?,?,?,?,?,?,?)").run("personal", UP, UP, ownerId, "image", png.length, "2026-12-08", "ready");
    const libRes = await lib("p/photo.png", { w: "320" });
    const r = googleReq(`/media/store/${UP}?w=320&v=${MEDIA_PREVIEW_FORMAT}`, owner, "GET", undefined, "personal");
    const upRes = await storeMedia.GET(r, { params: Promise.resolve({ path: UP.split("/") }) });
    for (const res of [libRes, upRes]) expect([res.status, res.headers.get("content-type"), res.headers.get("cache-control")]).toEqual([200, "image/webp", "private, no-store"]);
  });
});

describe("re-review fixes", () => {
  /** The library route with the caller's own abort signal, as Next passes a closed connection. */
  const libWith = (path: string, q: string, signal: AbortSignal, headers: Record<string, string> = {}) => {
    const r = googleReq(`/media/library/${path}${q}`, owner, "GET", undefined, "personal");
    for (const [k, v] of Object.entries(headers)) r.headers.set(k, v);
    return libraryMedia.GET(new NextRequest(r, { signal }), { params: Promise.resolve({ path: path.split("/") }) });
  };
  const closed = (st: import("node:fs").ReadStream) => until(() => st.closed, "the read stream closed");

  it("B1: callers who left while their preview waited get no body, and nothing is opened for them", async () => {
    putLibrary("p/wait.png", await photoPng(300, 240));
    const release = await fillSlots();
    const before = fds();
    const callers = Array.from({ length: 16 }, () => new AbortController());
    const pending = callers.map((c) => libWith("p/wait.png", "?w=320", c.signal));
    await until(() => previews.previewStats().queued === 1, "the shared job queued");
    for (const c of callers) c.abort();
    const res = await Promise.all(pending);
    for (const r of res) expect([r.status, r.body, r.headers.get("cache-control")]).toEqual([499, null, "private, no-store"]);
    expect(streams).toHaveLength(0);
    expect(fds()).toBeLessThanOrEqual(before);
    await release();
  });

  it("B1: an original whose caller leaves before or while it is read is closed, with no unhandled error", async () => {
    const png = await photoPng(300, 240);
    putLibrary("p/plain.png", png);
    const before = fds();
    // Left before the body was read: the stream is destroyed and its descriptor closed.
    const early = new AbortController(), res = await libWith("p/plain.png", "", early.signal);
    expect(res.status).toBe(200);
    expect(streams).toHaveLength(1);
    early.abort();
    await closed(streams[0]!);
    expect(streams[0]!.destroyed).toBe(true);
    // Left half way through a range: the same.
    const mid = new AbortController(), part = await libWith("p/plain.png", "", mid.signal, { range: "bytes=0-99999" });
    const reader = part.body!.getReader();
    await reader.read();
    mid.abort();
    await closed(streams[1]!);
    await reader.read().catch(() => {});
    expect(streams[1]!.destroyed).toBe(true);
    // Already gone when the handler runs: nothing is opened.
    const gone = new AbortController(); gone.abort();
    expect((await libWith("p/plain.png", "", gone.signal)).status).toBe(499);
    expect(streams).toHaveLength(2);
    expect(fds()).toBeLessThanOrEqual(before);
  }, 60_000);

  it("B1: through Next's own response piping on a real socket, closed connections leave no descriptor and no error", async () => {
    const http = await import("node:http");
    const { signalFromNodeResponse } = await import("next/dist/server/web/spec-extension/adapters/next-request");
    const { pipeToNodeResponse } = await import("next/dist/server/pipe-readable");
    putLibrary("p/wait.png", await photoPng(300, 240));
    putLibrary("p/clip.png", await photoPng(400, 300));
    const before = fds(), statuses: number[] = [], pipeErrors: unknown[] = [];
    let served = 0;
    const server = http.createServer(async (req, res) => {
      const [path, q = ""] = req.url!.slice(1).split("?");
      const r = await libWith(path!, q ? `?${q}` : "", signalFromNodeResponse(res), req.headers.range ? { range: req.headers.range } : {});
      statuses.push(r.status);
      res.writeHead(r.status, Object.fromEntries(r.headers));
      try { if (r.body) await pipeToNodeResponse(r.body, res); else res.end(); } catch (e) { pipeErrors.push(e); }
      served++;
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as import("node:net").AddressInfo).port;
    const ask = (path: string, headers: Record<string, string> = {}) => {
      const req = http.request({ host: "127.0.0.1", port, path, headers, agent: false });
      req.on("error", () => {});
      req.end();
      return req;
    };
    const release = await fillSlots();
    // Sixteen callers wait on one queued preview, then hang up.
    const waiting = Array.from({ length: 16 }, () => ask("/p/wait.png?w=320"));
    await until(() => previews.previewStats().queued === 1, "the shared job queued");
    for (const r of waiting) r.destroy();
    await until(() => served === 16, "all sixteen handled");
    expect(statuses).toEqual(Array(16).fill(499));
    expect(streams).toHaveLength(0);
    // A seek that is cut off after its first chunk: the stream is destroyed and the abort is not an error.
    const cut = ask("/p/clip.png", { range: "bytes=0-" });
    await new Promise<void>((r) => cut.on("response", (res) => res.once("data", () => { cut.destroy(); r(); })));
    await until(() => served === 17, "the cut request handled");
    await closed(streams[0]!);
    expect([statuses[16], streams[0]!.destroyed, pipeErrors]).toEqual([206, true, []]);
    await release();
    await new Promise<void>((r) => server.close(() => r()));
    expect(fds()).toBeLessThanOrEqual(before);
  }, 60_000);

  it("W2: a tiny GIF's still is served even when it is not smaller than the GIF", async () => {
    const frame = (c: string) => sharp({ create: { width: 2, height: 2, channels: 4, background: c } }).png().toBuffer();
    const gif = await sharp([await frame("#09c80044"), await frame("#0000ff")], { join: { animated: true } }).gif().toBuffer();
    putLibrary("p/dot.gif", gif);
    const res = await lib("p/dot.gif", { w: "160", still: true }), body = await bytes(res);
    expect([res.status, res.headers.get("content-type")]).toEqual([200, "image/webp"]);
    expect(body.length).toBeGreaterThanOrEqual(gif.length);
    expect(cacheFiles().some((n) => n.endsWith(".skip"))).toBe(false);
  });

  it("W4: a file replaced while its conversion waits is sent whole, new size and all, and converted next time", async () => {
    putLibrary("p/swap.png", await photoPng(300, 240));
    const release = await fillSlots();
    const pending = lib("p/swap.png", { w: "320" });
    await until(() => previews.previewStats().queued === 1, "the conversion queued");
    const replacement = await photoPng(400, 300);
    putLibrary("p/swap.png", replacement);
    await release();
    const res = await pending, body = await bytes(res);
    expect([res.status, res.headers.get("content-type"), res.headers.get("content-length"), res.headers.get("cache-control"), body.equals(replacement)])
      .toEqual([200, "image/png", String(replacement.length), "private, no-store", true]);
    expect(cacheFiles().some((n) => n.endsWith(".skip"))).toBe(false);
    // The stale view of the file is refused as changed each time: nothing is backed off or remembered.
    const stale = { ...sourceOf("p/swap.png"), mtimeMs: 1 };
    for (let i = 0; i < 2; i++) expect(await previews.mediaPreview(stale, 320)).toEqual({ kind: "original", transient: true, reason: "changed" });
    const next = await lib("p/swap.png", { w: "320" });
    expect([next.headers.get("content-type"), (await sharp(await bytes(next)).metadata()).width]).toEqual(["image/webp", 320]);
  });

  it("W6: two versions of a file within one millisecond have different preview keys and ETags", async () => {
    putLibrary("p/fast.png", await photoPng(300, 240));
    const src = sourceOf("p/fast.png"), base = Math.floor(src.mtimeMs) + 0.1;
    const a = { ...src, mtimeMs: base, ctimeMs: base }, b = { ...src, mtimeMs: base + 0.3, ctimeMs: base + 0.3 };
    expect(previews.previewKey(a, 320)).not.toBe(previews.previewKey(b, 320));
    subMs.by = 0.1; const first = (await lib("p/fast.png")).headers.get("etag");
    subMs.by = 0.4; const second = (await lib("p/fast.png")).headers.get("etag");
    expect(first).toMatch(/^"o/);
    expect(second).not.toBe(first);
  });
});
