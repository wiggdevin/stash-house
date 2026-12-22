// @vitest-environment node
// Previews of /media/library and /media/store pictures (`?w=`). Every picture here is made in the test with sharp.
import { rmSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, statSync, utimesSync, writeFileSync, writeSync, ftruncateSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { crc32 } from "node:zlib";
import sharp from "sharp";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getIdentityStore } from "@stash/data";
import { MEDIA_PREVIEW_WIDTHS, mediaPreviewSet, mediaPreviewUrl } from "@stash/schema";
import * as libraryMedia from "@/app/media/library/[...path]/route";
import * as storeMedia from "@/app/media/store/[...path]/route";
import * as previews from "@/library/server/media-preview";
import { libraryMediaVersion, storePinned } from "@/library/server/media-version";
import { proxy } from "@/proxy";
import { googleReq, setupGoogleWorkspace } from "../auth/harness";

vi.mock("@/library/server/media-preview", async (original) => {
  const m = await original<typeof import("@/library/server/media-preview")>();
  return { ...m, mediaPreview: vi.fn(m.mediaPreview) };
});
const lookups = vi.mocked(previews.mediaPreview);

const noise = (w: number, h: number, channels: 3 | 4 = 3) =>
  sharp({ create: { width: w, height: h, channels, background: { r: 120, g: 80, b: 40, alpha: 1 }, noise: { type: "gaussian", mean: 128, sigma: 60 } } });
const photoPng = (w = 1200, h = 900) => noise(w, h).png().toBuffer();
/** Left half opaque noise, right half fully transparent. */
const transparentPng = async () => sharp({ create: { width: 800, height: 600, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
  .composite([{ input: await noise(400, 600).png().toBuffer(), left: 0, top: 0 }]).png().toBuffer();
/** 1000 x 400 pixels stored, EXIF orientation 6: shown as 400 x 1000. */
const rotatedJpeg = () => noise(1000, 400).jpeg({ quality: 95 }).withMetadata({ orientation: 6 }).toBuffer();
const frames = async () => [await noise(400, 300).png().toBuffer(), await noise(400, 300).png().toBuffer()];
const animatedWebp = async () => sharp(await frames(), { join: { animated: true } }).webp({ quality: 100 }).toBuffer();
const animatedGif = async () => sharp(await frames(), { join: { animated: true } }).gif().toBuffer();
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

function lib(path: string, opts: { w?: string | string[]; method?: "GET" | "HEAD"; token?: string; scope?: string; headers?: Record<string, string> } = {}) {
  const ws = Array.isArray(opts.w) ? opts.w : opts.w === undefined ? [] : [opts.w];
  const q = ws.length ? "?" + ws.map((w) => `w=${encodeURIComponent(w)}`).join("&") : "";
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
});
afterEach(() => vi.unstubAllEnvs());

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
    putLibrary("p/photo.png", await photoPng());
    for (const w of ["100", "321", "abc", "", "-320", "320.0", "1e3", ["320", "640"]]) expect((await lib("p/photo.png", { w })).status, String(w)).toBe(400);
    for (const w of MEDIA_PREVIEW_WIDTHS) {
      const res = await lib("p/photo.png", { w: String(w) }), meta = await sharp(await bytes(res)).metadata();
      expect([res.status, res.headers.get("content-type"), meta.format, meta.width]).toEqual([200, "image/webp", "webp", Math.min(w, 1200)]);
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

  it("a GIF's preview is a still of its first frame", async () => {
    const gif = await animatedGif();
    putLibrary("p/anim.gif", gif);
    const res = await lib("p/anim.gif", { w: "320" }), meta = await sharp(await bytes(res)).metadata();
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
    // The deterministic refusals are remembered, so they are not converted again.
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

  it("runs at most four conversions at once and keeps the cache under its size limit", async () => {
    for (let i = 0; i < 10; i++) putLibrary(`p/many-${i}.png`, await photoPng(900, 700));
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
    expect((await lib("p/photo.png", { headers: { "if-none-match": oetag, range: "bytes=0-0" } })).status).toBe(206);
    expect((await lib("p/photo.png", { headers: { range: `bytes=${png.length}-` } })).status).toBe(416);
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

describe("versioned URLs, the remote origin and the server-wide cap", () => {
  const ONE_HOUR = "private, max-age=3600", ONE_YEAR = "private, max-age=31536000, immutable";
  const openMode = () => { vi.stubEnv("STASH_AUTH_MODE", "open"); vi.stubEnv("STASH_PUBLIC_ORIGIN", undefined); };
  const local = (path: string, q: string, headers: Record<string, string> = {}) =>
    libraryMedia.GET(new NextRequest(`http://127.0.0.1:5694/media/library/${path}${q}`, { headers: { host: "127.0.0.1:5694", "sec-fetch-site": "same-origin", ...headers } }), { params: Promise.resolve({ path: path.split("/") }) });
  const old = new Date("2026-12-01T00:00:00Z");

  it("library: a current v on a file older than the library stamp is kept a year; anything else an hour", async () => {
    openMode();
    putLibrary("p/photo.png", await photoPng()); utimesSync(join(library, "p/photo.png"), old, old);
    const token = libraryMediaVersion()!.token;
    const pinned = await local("p/photo.png", `?w=320&v=${token}`), plain = await local("p/photo.png", "?w=320");
    expect([pinned.status, pinned.headers.get("content-type"), pinned.headers.get("cache-control")]).toEqual([200, "image/webp", ONE_YEAR]);
    // v is not part of the preview: same ETag, same bytes, one conversion.
    expect([plain.headers.get("cache-control"), plain.headers.get("etag")]).toEqual([ONE_HOUR, pinned.headers.get("etag")]);
    expect((await bytes(plain)).equals(await bytes(pinned))).toBe(true);
    expect(previews.previewStats().conversions).toBe(1);
    // A stale, repeated or bare v, and v on an original, never pin and never fail.
    for (const q of ["?w=320&v=stale", `?w=320&v=${token}&v=${token}`, `?w=320&v=`, `?v=${token}`]) {
      const res = await local("p/photo.png", q);
      expect([res.status, res.headers.get("cache-control")], q).toEqual([200, ONE_HOUR]);
    }
    expect((await local("p/photo.png", `?w=320&v=${token}`, { "if-none-match": pinned.headers.get("etag")! })).status).toBe(304);
    // A file replaced after the library's stamp is not pinned, even with the current v.
    utimesSync(join(library, "p/photo.png"), new Date(), new Date());
    expect((await local("p/photo.png", `?w=320&v=${token}`)).headers.get("cache-control")).toBe(ONE_HOUR);
    // A busy or failed preview standing in as the original is still not stored, v or not.
    rmSync(cacheDir(), { recursive: true }); writeFileSync(cacheDir(), "not a folder");
    putLibrary("p/other.png", await photoPng()); utimesSync(join(library, "p/other.png"), old, old);
    expect((await local("p/other.png", `?w=320&v=${token}`)).headers.get("cache-control")).toBe("private, no-store");
  });

  it("store: write-once uploads are pinned with no v; other store paths are not", () => {
    expect(storePinned(`uploads/u_${"c".repeat(32)}.png`)).toBe(true);
    for (const p of ["makes/m_1/cover.png", `uploads/u_${"c".repeat(31)}.png`, `uploads/u_${"c".repeat(32)}.png/x`]) expect(storePinned(p), p).toBe(false);
  });

  it("the remote origin (STASH_OPEN_REMOTE_ORIGIN) gets the same checks, bytes and ETag as 127.0.0.1, from one conversion", async () => {
    openMode();
    const host = "team-host.example:5692", origin = `https://${host}`;
    vi.stubEnv("STASH_OPEN_REMOTE_ORIGIN", origin); vi.stubEnv("STASH_OPEN_REMOTE_SYNC_HOST", "team-host.example:5693"); vi.stubEnv("STASH_WEB_PORT", "5694");
    putLibrary("p/photo.png", await photoPng()); utimesSync(join(library, "p/photo.png"), old, old);
    const token = libraryMediaVersion()!.token;
    const [here, remote] = await Promise.all([local("p/photo.png", `?w=640&v=${token}`), local("p/photo.png", `?w=640&v=${token}`, { host })]);
    expect([here.status, remote.status, remote.headers.get("content-type"), remote.headers.get("cache-control")]).toEqual([200, 200, "image/webp", ONE_YEAR]);
    expect(remote.headers.get("etag")).toBe(here.headers.get("etag"));
    expect((await bytes(remote)).equals(await bytes(here))).toBe(true);
    expect(previews.previewStats().conversions).toBe(1);
    lookups.mockClear();
    for (const h of [{ host: "foreign.example" }, { host, "sec-fetch-site": "cross-site" }, { host, "sec-fetch-site": "same-site" }] as Record<string, string>[]) {
      expect((await local("p/photo.png", "?w=640", h)).status, JSON.stringify(h)).toBe(403);
    }
    expect(lookups).not.toHaveBeenCalled();
  });

  it("a /w/<workspace> media URL keeps ?w= and v= through the proxy's rewrite", async () => {
    const r = googleReq("/w/personal/media/library/p/a.png?w=320&v=abc123", owner, "GET", undefined, "");
    r.headers.set("sec-fetch-site", "same-origin");
    const res = await proxy(r), target = new URL(res.headers.get("x-middleware-rewrite")!);
    expect([target.pathname, target.search]).toEqual(["/media/library/p/a.png", "?w=320&v=abc123"]);
  });

  it("the conversion limit is for the whole server: many callers in two workspaces stay at four at once", async () => {
    for (let i = 0; i < 6; i++) putLibrary(`p/cap-${i}.png`, await photoPng(900, 700));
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
    expect(mediaPreviewSet("/media/library/a.gif", 480, 320, null, true)?.src).toBe("/media/library/a.gif?w=320");
    for (const u of ["/media/library/a.gif", "/media/library/a.svg", "/media/store/a.mp4", "https://x.test/a.png", "/api/x.png", "/media/library/a.png?x=1"]) {
      expect(mediaPreviewUrl(u, 320)).toBe(u); expect(mediaPreviewSet(u)).toBeNull();
    }
    expect(mediaPreviewSet("/w/team/media/store/uploads/u.jpg", 500)).toEqual({
      src: "/w/team/media/store/uploads/u.jpg?w=640",
      srcSet: "/w/team/media/store/uploads/u.jpg?w=160 160w, /w/team/media/store/uploads/u.jpg?w=320 320w, /w/team/media/store/uploads/u.jpg?w=640 500w",
    });
    expect(mediaPreviewSet("/media/library/a.png", 120)).toBeNull();
    // The library's version rides on library URLs only; a bad token is dropped.
    expect(mediaPreviewSet("/w/team/media/library/a.png", 300, 320, "abc123")).toEqual({
      src: "/w/team/media/library/a.png?w=320&v=abc123", srcSet: "/w/team/media/library/a.png?w=160&v=abc123 160w, /w/team/media/library/a.png?w=320&v=abc123 300w",
    });
    expect(mediaPreviewUrl("/media/store/uploads/u.png", 320, "abc123")).toBe("/media/store/uploads/u.png?w=320");
    expect(mediaPreviewUrl("/media/library/a.png", 320, "a&b")).toBe("/media/library/a.png?w=320");
    expect(mediaPreviewSet("/media/library/a.png", null, 160)?.srcSet.split(", ")).toHaveLength(MEDIA_PREVIEW_WIDTHS.length);
  });
});
