import assert from "node:assert/strict";
import { test } from "node:test";
import { asPairStart, asPairToken, asRecent, Client, coverPath, fitMeta, normalServerUrl, REPLAY_HEADER, type SaveMeta } from "../src/api.ts";
import { cropRect } from "../src/capture.ts";
import { HOVER_ORIGINS, HOVER_RELEASE_FAILED, setHover } from "../src/hover-logic.ts";
import { PanelScanJobs, PANELS_MAX, ScanJobs } from "../src/jobs.ts";
import { BodyTooLarge, fetchMedia, mediaDataUrl, MediaError, mediaUrlAllowed, readCapped } from "../src/media.ts";
import { Pairing, type PairDeps, type PairToken } from "../src/pairing.ts";
import { fillCache, keepOnly } from "../src/panel/cache.ts";
import { blockedRows, retryRows } from "../src/panel/results.ts";
import { fetchInPage, type Candidate } from "../src/scan.ts";
import { scanMore, SCAN_MORE_WALL_MS } from "../src/scan-more.ts";
import { guardedGrab, guardedPick, TAB_CHANGED_MESSAGE, TabChanged, tabGuard, tabWatch, type TabEvents, type TabFacts } from "../src/tab-guard.ts";
import { decodeAllowed, imageSize, THUMB_EDGE, thumbDataUrl, thumbSize, type ThumbDeps } from "../src/thumb.ts";
import { covers, fakeTabEvents, PNG, src, tick, withFetch } from "./helpers.ts";

const sw = src("src/sw.ts"), panel = src("src/panel/panel.ts"), css = src("src/panel/panel.css");
const manifest = JSON.parse(src("manifest.json"));
const TOK = "shx_" + "a".repeat(43);

// --- API guards, fitMeta, coverPath, Client ---
test("api: response guards (pairStart, pairToken, recent)", () => {
  const ps = { pairId: "pr_1", userCode: "ABCD-EF23", approveUrl: "http://127.0.0.1:5356/connect-extension", expiresAt: new Date(Date.now() + 365 * 86_400_000).toISOString() };
  assert.equal(asPairStart(ps).userCode, "ABCD-EF23");
  assert.throws(() => asPairStart({ ...ps, userCode: "<b>hi</b>" }));
  assert.throws(() => asPairStart(null));
  const pt = { token: TOK, tokenId: "cr_1", scopes: ["saves:create"], expiresAt: "x" };
  assert.equal(asPairToken(pt).tokenId, "cr_1");
  assert.throws(() => asPairToken({ ...pt, token: "sht_" + "a".repeat(43) }));
  assert.throws(() => asPairToken({ ...pt, scopes: [1] }));
  const item = { id: "u_1", kind: "image", title: "T", createdAt: "2026-12-08T00:00:00Z", rights: { basis: "unreviewed" }, provenance: { sourceUrl: "https://x.example/a.png" } };
  assert.equal(asRecent({ items: [item] })[0]!.rights.basis, "unreviewed");
  assert.throws(() => asRecent({ items: [{ ...item, rights: {} }] }));
  assert.throws(() => asRecent({}));
});

test("api: normalServerUrl accepts loopback http and valid https origins", () => {
  for (const [raw, want] of [
    ["http://127.0.0.1:5356/x", "http://127.0.0.1:5356"], ["http://localhost:5340", "http://localhost:5340"],
    [" https://stash.example.test:5690/connect-extension?x=1#y ", "https://stash.example.test:5690"],
    ["https://stash.example.test", "https://stash.example.test"], ["HTTPS://Stash.Example.Test:443/", "https://stash.example.test"],
    ["http://stash.example.test:5690", null], ["http://127.0.0.1.evil.example", null], ["http://user@127.0.0.1:5356", null],
    ["https://user@stash.example.test", null], ["https://user:pw@stash.example.test", null], ["https://:pw@stash.example.test", null],
    ["ftp://stash.example.test", null], ["ws://127.0.0.1:5341", null], ["wss://stash.example.test", null],
    ["file:///tmp/x", null], ["chrome-extension://abc/", null], ["javascript:alert(1)", null], ["data:text/plain,x", null], ["stash.example.test", null], ["", null],
  ] as const) assert.equal(normalServerUrl(raw), want, raw);
});

test("api: fitMeta trims text/provenance URLs, drops bad sizes, and refuses oversized link targets", async () => {
  const base = (over: Partial<SaveMeta> = {}): SaveMeta => ({ kind: "image", pageUrl: "https://p.example", pageTitle: "T", method: "panel", clientSaveId: "c1", extVersion: "0.1.0", ...over });
  const f = fitMeta(base({ pageTitle: "t".repeat(300), alt: "a".repeat(600), width: 0, height: 10.5, assetUrl: "data:x" }));
  assert.equal(f.pageTitle.length, 200);
  assert.equal(f.alt!.length, 500);
  assert.equal("width" in f || "height" in f || "assetUrl" in f, false);

  const short = "https://site.example/a?b=1#c";
  assert.equal(fitMeta(base({ pageUrl: short })).pageUrl, short);
  const longHash = `https://site.example/path?q=1#${"h".repeat(3000)}`;
  const longQuery = `https://site.example/path?${"q".repeat(3000)}#x`;
  const longPath = `https://site.example/${"p".repeat(3000)}`;
  assert.equal(fitMeta(base({ pageUrl: longHash })).pageUrl, "https://site.example/path?q=1");
  assert.equal(fitMeta(base({ pageUrl: longQuery })).pageUrl, "https://site.example/path");
  assert.equal(fitMeta(base({ pageUrl: longPath })).pageUrl, "https://site.example/");
  for (const u of [longHash, longQuery, longPath]) assert.ok(fitMeta(base({ pageUrl: u })).pageUrl.length <= 2048);

  const longSearch = `https://search.example/results?q=${"x".repeat(3000)}`;
  assert.throws(() => fitMeta(base({ kind: "link", method: "menu", pageUrl: longSearch })), /longer than 2,048 characters/);
  assert.throws(() => fitMeta(base({ kind: "link", method: "menu", pageUrl: "https://site.example/", assetUrl: longSearch })), /longer than 2,048 characters/);
  const kept = fitMeta(base({ kind: "link", method: "menu", pageUrl: longSearch, assetUrl: "https://dest.example/a" }));
  assert.deepEqual([kept.assetUrl, kept.pageUrl], ["https://dest.example/a", "https://search.example/results"]);
  await withFetch(() => { throw new Error("not reached"); }, async (calls) => {
    await assert.rejects(new Client("https://stash.example", "tok").save(base({ kind: "link", method: "menu", pageUrl: longSearch }), null), /longer than 2,048 characters/);
    assert.equal(calls.length, 0);
  });
});

test("api: coverPath resolves local store/library covers and ignores remote/traversal paths", () => {
  const asset = (role: string, kind: string, path: string, root = "store", poster: unknown = null) => ({ role, kind, media: { root, path }, poster });
  assert.equal(coverPath({ cover: { media: { root: "store", path: "uploads/u_1.jpg" } }, assets: [] }), "/media/store/uploads/u_1.jpg");
  assert.equal(coverPath({ assets: [asset("shot", "image", "a/1.png"), asset("cover", "image", "a/c 1.png")] }), "/media/store/a/c%201.png");
  assert.equal(coverPath({ assets: [asset("entry", "video", "v.mp4", "library", { root: "library", path: "v.jpg" })] }), "/media/library/v.jpg");
  for (const bad of [{ assets: [asset("cover", "image", "https://x.example/a.png", "remote")] }, { assets: [asset("cover", "image", "../secret.png")] }, undefined]) {
    assert.equal(coverPath(bad), null);
  }
  const item = { id: "u_1", kind: "image", title: "T", createdAt: "2026-12-08T00:00:00Z", rights: { basis: "unreviewed" }, cover: { media: { root: "store", path: "x.png" } }, assets: [] };
  assert.equal(asRecent({ items: [item] })[0]!.cover, "/media/store/x.png");
});

const streamOf = (chunks: number[], onPull?: () => void) => {
  let i = 0;
  return new ReadableStream<Uint8Array>({ pull(c) { onPull?.(); i < chunks.length ? c.enqueue(new Uint8Array(chunks[i++]!)) : c.close(); } });
};

test("api: Client revokeSelf, cover (capped, no res.blob, no redirects), replay header, and pairCancel", async () => {
  const c = new Client("http://127.0.0.1:5374", TOK);
  await withFetch(() => Response.json({ revoked: true }), async (calls) => {
    await c.revokeSelf();
    assert.equal(calls[0]!.url, "http://127.0.0.1:5374/api/ext/me/revoke");
    assert.equal(calls[0]!.init.method, "POST");
    assert.equal(calls[0]!.init.credentials, "omit");
    assert.equal(new Headers(calls[0]!.init.headers).get("authorization"), `Bearer ${TOK}`);
  });
  await withFetch(() => {
    const r = new Response(streamOf([600, 600]), { headers: { "content-type": "image/png" } });
    r.blob = () => assert.fail("res.blob() must not be called");
    return r;
  }, async (calls) => {
    assert.equal((await c.cover("u_1", 2000)).size, 1200);
    await assert.rejects(c.cover("/api/ext/me", 10));
    await assert.rejects(c.cover("u_1", 1000), /Cover is too large/);
    assert.equal(calls[0]!.url, "http://127.0.0.1:5374/api/ext/saves/u_1/cover");
    assert.equal(calls[0]!.init.credentials, "omit");
    assert.equal(calls[0]!.init.redirect, "error");
    assert.equal(new Headers(calls[0]!.init.headers).get("authorization"), `Bearer ${TOK}`);
  });
  await withFetch((u) => (u.endsWith("/cover") ? new Response(new Uint8Array(4), { headers: { "content-type": "image/png" } }) : Response.json({ items: [], expiresAt: "x" })), async (calls) => {
    await c.me(); await c.recent(3); await c.cover("u_1", 100);
    assert.equal(calls.length, 3);
    for (const k of calls) assert.equal(k.init.redirect, "error", k.url);
  });
  const item = { id: "u_1", kind: "image", title: "T", createdAt: "x", rights: { basis: "unreviewed" }, provenance: {} };
  await withFetch(() => Response.json({ item, saves: [] }, { status: 201 }), async (calls) => {
    const meta: SaveMeta = { kind: "image", pageUrl: "https://p.example", pageTitle: "P", method: "capture-full", clientSaveId: "3f0e6c1a-0000-4000-8000-000000000001", extVersion: "0.1.0" };
    await c.save(meta, new Blob(["x"], { type: "image/png" }));
    assert.equal(new Headers(calls[0]!.init.headers).get(REPLAY_HEADER), meta.clientSaveId);
  });
  const answer = (status: number, asJson: boolean) => (asJson ? Response.json({ error: "x" }, { status }) : new Response("<html>", { status, headers: { "content-type": "text/html" } }));
  for (const [status, asJson, want] of [[200, true, true], [410, true, true], [404, true, true], [404, false, false], [405, false, false]] as const) {
    await withFetch(() => answer(status, asJson), async (calls) => {
      assert.equal(await new Client("http://127.0.0.1:5458", null).pairCancel("pr_1", "v"), want);
      assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), { pairId: "pr_1", verifier: "v" });
      assert.equal(new Headers(calls[0]!.init.headers).get("authorization"), null);
    });
  }
  await withFetch(() => answer(403, true), async () => assert.rejects(new Client("http://127.0.0.1:5458", null).pairCancel("pr_1", "bad")));
});

// --- Media URL policy, fetchMedia, readCapped, fetchInPage, mediaDataUrl ---
test("media: URL policy allows public http(s) and refuses private/local/non-http/userinfo", () => {
  for (const u of ["https://cdn.example.com/a.png", "http://images.example.org:8080/x.jpg", "https://93.184.216.34/a.png", "https://[2606:4700::1111]/a.png", "http://172.32.0.1/x.png"]) {
    assert.equal(mediaUrlAllowed(u), true, u);
  }
  for (const u of [
    "http://127.0.0.1:5372/secret.png", "http://127.1/secret.png", "http://2130706433/secret.png", "http://0x7f000001/secret.png",
    "http://localhost/secret.png", "http://LOCALHOST./secret.png", "http://app.localhost/x.png", "http://printer.local/x.png",
    "http://0.0.0.0/x.png", "http://10.0.0.5/x.png", "http://172.16.3.4/x.png", "http://172.31.255.255/x.png", "http://192.168.1.20/x.png",
    "http://169.254.169.254/latest/meta-data", "http://100.64.1.1/x.png", "http://[::1]/x.png", "http://[::]/x.png",
    "http://[fd00::1]/x.png", "http://[fe80::1]/x.png", "http://[::ffff:127.0.0.1]/x.png", "http://[::ffff:c0a8:0101]/x.png",
    "http://intranet/x.png", "ftp://cdn.example.com/a.png", "file:///etc/passwd", "data:image/png;base64,AAAA",
    "blob:https://x.example/1", "chrome-extension://abc/x.png", "https://user:pw@cdn.example.com/a.png", "not a url",
  ]) assert.equal(mediaUrlAllowed(u), false, u);
});

const streamed = (chunk: Uint8Array, count: number, everyMs: number, signal?: AbortSignal | null, headers: Record<string, string> = {}) => {
  const sent = { chunks: 0 };
  const body = new ReadableStream<Uint8Array>({
    async pull(ctl) {
      if (signal?.aborted) return ctl.error(signal.reason);
      if (sent.chunks >= count) return ctl.close();
      await tick(everyMs);
      sent.chunks++; ctl.enqueue(chunk);
    },
  }, { highWaterMark: 0 });
  return { sent, res: new Response(body, { headers }) };
};

test("media: fetchMedia enforces policy, no redirects, no credentials, caps, deadline, cancel, and readCapped", async () => {
  let called = 0;
  const f = (async () => (called++, new Response(PNG))) as typeof fetch;
  await assert.rejects(fetchMedia("http://127.0.0.1:5372/s.png", { fetch: f }), (e: unknown) => e instanceof MediaError && e.refused);
  await assert.rejects(fetchMedia("http://192.168.0.2/x.png", { fetch: f }), MediaError);
  assert.equal(called, 0);

  const calls: RequestInit[] = [];
  const opaque = (async (_u: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push(init);
    const r = new Response(null, { status: 200 });
    Object.defineProperty(r, "type", { value: "opaqueredirect" });
    Object.defineProperty(r, "status", { value: 0 });
    return r;
  }) as typeof fetch;
  await assert.rejects(fetchMedia("https://redirect.example/r.png", { fetch: opaque }), (e: unknown) => e instanceof MediaError && e.refused);
  assert.equal(calls[0]!.redirect, "manual");
  const landed = (async () => {
    const r = new Response(PNG, { status: 200 });
    Object.defineProperty(r, "url", { value: "http://127.0.0.1:5372/secret.png" });
    Object.defineProperty(r, "redirected", { value: true });
    return r;
  }) as typeof fetch;
  await assert.rejects(fetchMedia("https://redirect.example/r.png", { fetch: landed }), (e: unknown) => e instanceof MediaError && e.refused);

  let okInit: RequestInit = {};
  const okBlob = await fetchMedia("https://cdn.example.com/a.png", { fetch: (async (_u: RequestInfo | URL, init: RequestInit = {}) => ((okInit = init), new Response(PNG, { headers: { "content-type": "image/png" } }))) as typeof fetch });
  assert.equal(okBlob.size, PNG.byteLength);
  assert.deepEqual([okInit.credentials, okInit.referrerPolicy], ["omit", "no-referrer"]);
  const h = new Headers(okInit.headers);
  assert.equal(h.has("authorization") || h.has("cookie"), false);

  let sent = { chunks: 0 };
  const t0 = Date.now();
  await assert.rejects(fetchMedia("https://cdn.example.com/slow.png", { fetch: (async (_u, i) => ((sent = streamed(new Uint8Array(10), 1000, 20, i?.signal).sent), streamed(new Uint8Array(10), 1000, 20, i?.signal).res)) as typeof fetch, timeoutMs: 120 }), (e: unknown) => e instanceof MediaError && /timed out/.test(e.message));
  assert.ok(Date.now() - t0 < 1000);
  await assert.rejects(fetchMedia("https://cdn.example.com/big.png", { fetch: (async (_u, i) => { const s = streamed(new Uint8Array(1024), 10_000, 0, i?.signal); sent = s.sent; return s.res; }) as typeof fetch, max: 4096 }), (e: unknown) => e instanceof MediaError && /larger/.test(e.message));
  assert.ok(sent.chunks <= 6);
  sent = { chunks: 1 };
  await assert.rejects(fetchMedia("https://cdn.example.com/big.png", { fetch: (async (_u, i) => { const s = streamed(new Uint8Array(1024), 10, 0, i?.signal, { "content-length": "10240" }); sent = s.sent; return s.res; }) as typeof fetch, max: 4096 }), (e: unknown) => e instanceof MediaError && /larger/.test(e.message));
  assert.equal(sent.chunks, 0);
  const whole = await fetchMedia("https://cdn.example.com/ok.png", { fetch: (async (_u, i) => streamed(new Uint8Array(1024), 3, 5, i?.signal, { "content-type": "image/png" }).res) as typeof fetch, max: 4096, timeoutMs: 1000 });
  assert.deepEqual([whole.size, whole.type], [3072, "image/png"]);

  const ctl = new AbortController();
  const slow: typeof fetch = (_u, i) => new Promise((_r, rej) => i?.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError"))));
  const p = fetchMedia("https://cdn.example.com/a.png", { fetch: slow, signal: ctl.signal });
  ctl.abort();
  await assert.rejects(p, (e) => e instanceof MediaError && e.message === "Cancelled" && e.refused);
  let ran = false;
  await assert.rejects(fetchMedia("https://cdn.example.com/a.png", { fetch: (async () => ((ran = true), new Response("x"))) as typeof fetch, signal: AbortSignal.abort() }), (e) => e instanceof MediaError && e.message === "Cancelled");
  assert.equal(ran, false);

  let pulls = 0;
  await assert.rejects(readCapped(new Response(streamOf([10], () => pulls++), { headers: { "content-length": "999" } }), 100), BodyTooLarge);
  assert.equal(pulls, 0);
  await assert.rejects(readCapped(new Response(streamOf([60, 60, 60, 60], () => pulls++)), 100), BodyTooLarge);
  assert.ok(pulls <= 3);
  assert.equal((await readCapped(new Response(streamOf([40, 40])), 100)).size, 80);

  await withFetch((_u, i) => streamed(new Uint8Array(1024), 10_000, 0, i.signal).res, async (inits) => {
    assert.deepEqual(await fetchInPage("https://cdn.example.com/big.png", 4096, 1000), { error: "too large" });
    assert.deepEqual([inits[0]!.init.redirect, inits[0]!.init.credentials], ["error", "omit"]);
  });
  await withFetch((_u, i) => streamed(new Uint8Array(10), 1000, 20, i.signal).res, async () => {
    assert.deepEqual(await fetchInPage("https://cdn.example.com/slow.png", 1 << 20, 120), { error: "timed out" });
  });
  assert.equal(await mediaDataUrl(new Blob([PNG], { type: "image/png" })), `data:image/png;base64,${Buffer.from(PNG).toString("base64")}`);
  for (const type of ["text/html", "", "application/octet-stream"]) await assert.rejects(mediaDataUrl(new Blob([PNG], { type })), MediaError);
});

// --- Thumbnails & imageSize ---
const be32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const le16 = (n: number) => [n & 255, (n >>> 8) & 255], le24 = (n: number) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255];
const asc = (s: string) => [...s].map((c) => c.charCodeAt(0));
const mkPng = (w: number, h: number) => new Uint8Array([0x89, ...asc("PNG"), 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, ...asc("IHDR"), ...be32(w), ...be32(h), 8, 6, 0, 0, 0, 0, 0, 0, 0]);
const riff = (chunk: string, body: number[]) => new Uint8Array([...asc("RIFF"), 0, 0, 0, 0, ...asc("WEBP"), ...asc(chunk), 0, 0, 0, 0, ...body, ...new Array(20).fill(0)]);
const exifJpeg = (w: number, h: number, o?: number) => {
  const app1 = o === undefined ? [] : [0xff, 0xe1, 0, 34, ...asc("Exif"), 0, 0, 0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, o, 0, 0, 0, 0, 0, 0];
  return new Uint8Array([0xff, 0xd8, ...app1, 0xff, 0xc0, 0, 11, 8, h >> 8, h & 255, w >> 8, w & 255, 1, 1, 0x11, 0, 0, 0, 0]);
};

test("thumb: imageSize, decodeAllowed, thumbSize, EXIF orientation, and refusal before decode", async () => {
  const vp8l = ((639 & 0x3fff) | ((479 & 0x3fff) << 14));
  assert.deepEqual(imageSize(mkPng(5000, 3000)), { w: 5000, h: 3000 });
  assert.deepEqual(imageSize(new Uint8Array([...asc("GIF89a"), ...le16(320), ...le16(200), 0, 0, 0])), { w: 320, h: 200 });
  assert.deepEqual(imageSize(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 6, 1, 2, 3, 4, 0xff, 0xc2, 0, 11, 8, 1080 >> 8, 1080 & 255, 1920 >> 8, 1920 & 255, 3, 0, 0, 0, 0])), { w: 1920, h: 1080 });
  assert.deepEqual(imageSize(riff("VP8X", [0, 0, 0, 0, ...le24(3999), ...le24(2499)])), { w: 4000, h: 2500 });
  assert.deepEqual(imageSize(riff("VP8 ", [0, 0, 0, 0x9d, 0x01, 0x2a, ...le16(800), ...le16(600)])), { w: 800, h: 600 });
  assert.deepEqual(imageSize(riff("VP8L", [0x2f, vp8l & 255, (vp8l >>> 8) & 255, (vp8l >>> 16) & 255, (vp8l >>> 24) & 255])), { w: 640, h: 480 });
  assert.deepEqual(imageSize(new Uint8Array([0, 0, 0, 20, ...asc("ftypavif"), 0, 0, 0, 0, ...asc("mif1"), 0, 0, 0, 20, ...asc("ispe"), 0, 0, 0, 0, ...be32(1024), ...be32(768)])), { w: 1024, h: 768 });
  assert.equal(imageSize(new TextEncoder().encode("<svg/>")), null);
  assert.equal(imageSize(mkPng(1, 1).subarray(0, 20)), null);

  assert.deepEqual([decodeAllowed(6000, 6000), decodeAllowed(50_000, 50_000), decodeAllowed(16_385, 10), decodeAllowed(0, 10)], [true, false, false, false]);
  assert.deepEqual(thumbSize(4000, 2000), { w: THUMB_EDGE, h: THUMB_EDGE / 2 });
  assert.deepEqual(thumbSize(100, 50), { w: 100, h: 50 });

  const calls: { decode: { w: number; h: number }[]; closed: number } = { decode: [], closed: 0 };
  const deps: ThumbDeps = {
    createImageBitmap: async (_b, o) => (calls.decode.push({ w: o.resizeWidth, h: o.resizeHeight }), { close: () => void calls.closed++ } as unknown as ImageBitmap),
    canvas: (w, h) => ({ getContext: () => ({ drawImage: () => {} }), convertToBlob: async (o) => new Blob([new Uint8Array(w * h > 0 ? 900 : 0)], { type: o.type }) }),
  };
  const url = await thumbDataUrl(new Blob([mkPng(6000, 4000), new Uint8Array(3 * 1024 * 1024)], { type: "image/png" }), deps);
  assert.match(url, /^data:image\/webp;base64,/);
  assert.ok(url.length < 2000);
  assert.deepEqual(calls.decode, [{ w: 240, h: 160 }]);
  assert.equal(calls.closed, 1);

  calls.decode.length = 0;
  await assert.rejects(thumbDataUrl(new Blob([mkPng(50_000, 50_000)], { type: "image/png" }), deps), (e) => e instanceof MediaError && e.refused);
  await assert.rejects(thumbDataUrl(new Blob(["<svg/>"], { type: "image/svg+xml" }), deps), (e) => e instanceof MediaError && e.refused);
  assert.equal(calls.decode.length, 0);

  for (const o of [6, 1, undefined]) await thumbDataUrl(new Blob([exifJpeg(4000, 3000, o)], { type: "image/jpeg" }), deps);
  assert.deepEqual(calls.decode, [{ w: 180, h: 240 }, { w: 240, h: 180 }, { w: 240, h: 180 }]);
});

// --- ScanJobs, PanelScanJobs, fillCache, keepOnly, results ---
test("jobs & cache: ScanJobs/PanelScanJobs isolation, cap eviction, fillCache superseding, keepOnly, and retryRows", async () => {
  const jobs = new ScanJobs();
  const s1 = jobs.signal(1);
  assert.equal(jobs.signal(1), s1);
  jobs.cancelBefore(2);
  assert.equal(s1.aborted && jobs.signal(1).aborted, true);
  const s2 = jobs.signal(2);
  assert.equal(s2.aborted, false);
  assert.equal(jobs.signal(3).aborted, false);
  assert.equal(s2.aborted, true);

  const pj = new PanelScanJobs();
  const a1 = pj.of("panel-aaaaaaaa").signal(1), b1 = pj.of("panel-bbbbbbbb").signal(1);
  pj.of("panel-bbbbbbbb").cancelBefore(2);
  assert.deepEqual([b1.aborted, a1.aborted], [true, false]);
  pj.of("panel-aaaaaaaa").cancelBefore(3);
  assert.deepEqual([a1.aborted, pj.of("panel-bbbbbbbb").signal(2).aborted], [true, false]);
  assert.throws(() => pj.of("x"), /Unknown panel/);
  const oldest = pj.of("panel-00000000").signal(1);
  for (let i = 1; i <= PANELS_MAX; i++) pj.of(`panel-${String(i).padStart(8, "0")}`);
  assert.equal(oldest.aborted, true);

  const cache = new Map<string, string>(), started: string[] = [], shown: string[] = [];
  let current = true, release!: () => void;
  const g = new Promise<void>((r) => (release = r));
  const run = fillCache({ items: ["a", "b", "c", "d"], key: (k) => k, cache, isCurrent: () => current, get: async (k) => (started.push(k), await g, `data:${k}`), show: (k) => shown.push(k), workers: 2 });
  current = false; release(); await run;
  assert.deepEqual([started, cache.size, shown], [["a", "b"], 0, []]);
  const fresh = new Map([["x", "data:x"]]);
  let gets = 0;
  await fillCache({ items: ["x", "y"], key: (k) => k, cache: fresh, isCurrent: () => true, get: async (k) => (gets++, k === "y" ? Promise.reject(new Error("no")) : k), show: () => {} });
  assert.deepEqual([gets, fresh.get("y")], [1, ""]);
  keepOnly(fresh, ["y"]);
  assert.deepEqual([...fresh.keys()], ["y"]);

  const mk = (url: string): Candidate => ({ url, kind: "image", w: 100, h: 100, alt: "" });
  const ca = mk("https://a.example/1.jpg"), cb = mk("https://b.example/2.jpg");
  const first = blockedRows([ca, cb], [{ index: 0, url: ca.url, error: "blocked", needsAccess: "https://a.example/*" }, { index: 1, url: cb.url, error: "blocked", needsAccess: "https://b.example/*" }]);
  assert.deepEqual(retryRows(first, "https://a.example/*", [ca], [{ index: 0, url: ca.url }]), [{ origin: "https://b.example/*", items: [cb] }]);
  assert.deepEqual(retryRows(first, "https://a.example/*", [ca], [{ index: 0, url: ca.url, error: "blocked", needsAccess: "https://a.example/*" }]).map((r) => r.origin).sort(), ["https://a.example/*", "https://b.example/*"]);
});

// --- TabGuard & guardedPick ---
test("tab-guard: rejects inactive/switched/navigated/reloaded tabs and races region picks cleanly", async () => {
  const page = (over: Partial<TabFacts> = {}): TabFacts => ({ activeTabId: 7, url: "https://a.example/x", documentId: "doc-1", ...over });
  const reader = (...facts: TabFacts[]) => { let i = 0; return async () => facts[Math.min(i++, facts.length - 1)]!; };
  await assert.rejects(tabGuard(7, reader(page({ activeTabId: 8 }))), TabChanged);
  const g1 = await tabGuard(7, reader(page(), page(), page({ activeTabId: 8, url: "https://b.example/" })));
  await assert.rejects(guardedGrab(g1, async () => "pixels"), (e: unknown) => e instanceof TabChanged && e.message === TAB_CHANGED_MESSAGE);
  await assert.rejects((await tabGuard(7, reader(page(), page({ url: "https://a.example/y" })))).check(), TabChanged);
  await assert.rejects((await tabGuard(7, reader(page(), page({ documentId: "doc-2" })))).check(), TabChanged);
  assert.equal(await guardedGrab(await tabGuard(7, reader(page())), async () => "pixels"), "pixels");

  const ev = fakeTabEvents();
  const g2 = await tabGuard(7, reader(page()), tabWatch(7, 1, ev as TabEvents));
  await assert.rejects(guardedGrab(g2, async () => { ev.onActivated.fire({ tabId: 8, windowId: 1 }); ev.onActivated.fire({ tabId: 7, windowId: 1 }); return "px"; }), TabChanged);
  await assert.rejects(g2.check(), TabChanged);
  g2.release();
  assert.equal(ev.count(), 0);

  for (const spoil of [(e: ReturnType<typeof fakeTabEvents>) => e.onUpdated.fire(7, { status: "loading" }), (e: ReturnType<typeof fakeTabEvents>) => e.onUpdated.fire(7, { url: "https://a.example/x#2" }), (e: ReturnType<typeof fakeTabEvents>) => e.onRemoved.fire(7)]) {
    const e = fakeTabEvents(), g = await tabGuard(7, reader(page()), tabWatch(7, 1, e as TabEvents));
    spoil(e); await assert.rejects(g.check(), TabChanged); g.release();
  }
  const calmEv = fakeTabEvents(), calmG = await tabGuard(7, reader(page()), tabWatch(7, 1, calmEv as TabEvents));
  calmEv.onActivated.fire({ tabId: 3, windowId: 2 }); calmEv.onUpdated.fire(9, { status: "loading" }); calmEv.onUpdated.fire(7, { status: "complete" }); calmEv.onRemoved.fire(9);
  assert.equal(await guardedGrab(calmG, async () => "pixels"), "pixels"); calmG.release();
  const badEv = fakeTabEvents();
  await assert.rejects(tabGuard(7, reader(page({ activeTabId: 8 })), tabWatch(7, 1, badEv as TabEvents)), TabChanged);
  assert.equal(badEv.count(), 0);

  // guardedPick (D3, D5): tab switch cancels overlay, reload/dead script becomes TabChanged, Esc returns null
  const pEv = fakeTabEvents(), pg = await tabGuard(7, async () => page(), tabWatch(7, 1, pEv as TabEvents));
  let cancelled = 0;
  const out = guardedPick(pg, () => new Promise(() => {}), async () => void cancelled++);
  await tick(5); pEv.onActivated.fire({ tabId: 8, windowId: 1 });
  await assert.rejects(Promise.race([out, tick(200).then(() => "waiting")]) as Promise<unknown>, TabChanged);
  assert.equal(cancelled, 1); pg.release();

  let now = page(), reading = true;
  const gReload = await tabGuard(7, async () => now, tabWatch(7, 1, fakeTabEvents() as TabEvents));
  now = page({ documentId: "doc-2" });
  await assert.rejects(guardedPick(gReload, async () => null, async () => {}), TabChanged);
  assert.equal(await guardedPick(await tabGuard(7, async () => page(), tabWatch(7, 1, fakeTabEvents() as TabEvents)), async () => null, async () => {}), null);
  const gGone = await tabGuard(7, async () => now, tabWatch(7, 1, fakeTabEvents() as TabEvents));
  now = page({ documentId: "doc-3" });
  await assert.rejects(guardedPick(gGone, async () => Promise.reject(new Error("Frame with ID 0 was removed.")), async () => {}), TabChanged);

  const earlyEv = fakeTabEvents(), gEarly = await tabGuard(7, async () => page(), tabWatch(7, 1, earlyEv as TabEvents));
  setTimeout(() => earlyEv.onUpdated.fire(7, { status: "loading" }), 30);
  await assert.rejects(guardedPick(gEarly, async () => Promise.reject(new Error("Frame with ID 0 was removed.")), async () => {}, 500), TabChanged);
  const gBlind = await tabGuard(7, async () => { if (!reading) throw new Error("Frame removed"); return page(); }, tabWatch(7, 1, fakeTabEvents() as TabEvents));
  reading = false;
  await assert.rejects(guardedPick(gBlind, async () => Promise.reject(new Error("Frame removed")), async () => {}, 10), TabChanged);
  await assert.rejects(guardedPick(gBlind, async () => null, async () => {}), TabChanged);
});

// --- Pairing queue & Hover permission release ---
test("pairing: serial queue revokes/drops tokens collected during Cancel", async () => {
  const T: PairToken = { token: "ext_secret", tokenId: "t1", expiresAt: new Date(Date.now() + 365 * 86_400_000).toISOString() };
  const fake = () => {
    const log: string[] = [], state = { pair: { pairId: "p1" } as { pairId: string } | null, token: null as PairToken | null };
    let answer!: (v: PairToken | null | "closed") => void;
    const deps: PairDeps<{ pairId: string }> = {
      pending: async () => ({ pair: state.pair, paired: !!state.token }),
      poll: () => (log.push("poll"), new Promise((r) => (answer = r))),
      keep: async (t) => { log.push("keep"); state.token = t; state.pair = null; },
      forget: async (t) => { log.push(`forget ${t.tokenId}`); if (state.token?.tokenId === t.tokenId) state.token = null; },
      drop: async (pair) => { log.push(`drop ${pair ? pair.pairId : "none"}`); state.pair = null; },
      revoke: async (t) => void log.push(`revoke ${t.tokenId}`),
      cancelOnServer: async () => (log.push("cancel"), true),
    };
    return { deps, state, log, answer: (v: PairToken | null | "closed") => answer(v) };
  };
  const imm = () => new Promise((r) => setImmediate(r));

  const f1 = fake(), p1 = new Pairing(f1.deps);
  const poll1 = p1.poll(); await imm();
  const can1 = p1.cancel(); await imm();
  assert.deepEqual(f1.log, ["poll"]);
  f1.answer(T);
  assert.deepEqual(await poll1, { state: "closed", revoked: true });
  assert.deepEqual(await can1, { ok: true, serverClosed: true });
  assert.deepEqual(f1.log, ["poll", "revoke t1", "cancel", "drop p1"]);
  assert.equal(f1.state.token, null);

  const f2 = fake();
  let stored!: () => void;
  const origKeep = f2.deps.keep;
  f2.deps.keep = async (t, pair) => { await origKeep(t, pair); await new Promise<void>((r) => (stored = r)); };
  const p2 = new Pairing(f2.deps);
  const poll2 = p2.poll(); await imm();
  f2.answer(T); await imm();
  const can2 = p2.cancel(); stored();
  assert.deepEqual(await poll2, { state: "closed", revoked: true });
  await can2;
  assert.equal(f2.state.token, null);
  assert.deepEqual(f2.log.slice(0, 5), ["poll", "keep", "forget t1", "revoke t1", "drop p1"]);

  const f3 = fake(), p3 = new Pairing(f3.deps);
  const c3 = p3.cancel(), late = p3.poll(); await c3;
  assert.deepEqual(await late, { state: "closed" });
  assert.equal(f3.log.includes("poll"), false);

  const f4 = fake(), p4 = new Pairing(f4.deps);
  const poll4 = p4.poll(); await imm(); f4.answer(T);
  assert.deepEqual(await poll4, { state: "paired" });
  assert.deepEqual(f4.state.token, T);
});

test("hover permissions & setHover: releases broad https grant without touching required loopback hosts", async () => {
  let granted = [...(manifest.host_permissions as string[])];
  for (const o of HOVER_ORIGINS) assert.ok(manifest.optional_host_permissions.includes(o));
  for (const o of manifest.optional_host_permissions) for (const r of manifest.host_permissions) assert.ok(!covers(o, r));
  granted = [...new Set([...granted, ...HOVER_ORIGINS])];
  assert.deepEqual(await setHover(false, { save: async () => {}, reconcile: async () => ({ on: false }), release: async () => ((granted = granted.filter((g) => !HOVER_ORIGINS.some((p) => covers(p, g)))), true) }), { on: false, released: true });
  for (const h of ["http://127.0.0.1/*", "http://localhost/*"]) assert.ok(granted.includes(h));
  assert.deepEqual(granted.filter((o) => /:\/\/\*\//.test(o)), []);

  const log: string[] = [];
  const deps = { save: async (on: boolean) => void log.push(`save ${on}`), reconcile: async () => (log.push("reconcile"), { on: false }), release: async () => (log.push("release"), true) };
  assert.deepEqual(await setHover(false, deps), { on: false, released: true });
  assert.deepEqual(log, ["save false", "reconcile", "release"]);
  log.length = 0;
  await setHover(true, { ...deps, reconcile: async () => (log.push("reconcile"), { on: true }) });
  assert.deepEqual(log, ["save true", "reconcile"]);
  assert.deepEqual(await setHover(false, { ...deps, release: async () => Promise.reject(new Error("gone")) }), { on: false, released: false });
  assert.deepEqual(await setHover(false, { ...deps, release: async () => false }), { on: false, released: false });
  log.length = 0;
  await assert.rejects(setHover(false, { ...deps, reconcile: async () => { log.push("reconcile"); throw new Error("unregister failed"); } }), /unregister failed/);
  assert.deepEqual(log, ["save false", "reconcile", "release"]);
});

test("audit3: cropRect negative clamp and scanMore restore after wall limit", async () => {
  assert.deepEqual(cropRect({ x: -50, y: -20, w: 150, h: 100 }, 1, 1000, 800), { x: 0, y: 0, w: 100, h: 80 });
  assert.deepEqual(cropRect({ x: -10, y: 5, w: 60, h: 40 }, 2, 2000, 1600), { x: 0, y: 10, w: 100, h: 80 });
  assert.equal(cropRect({ x: -50, y: 0, w: 50, h: 40 }, 1, 1000, 800), null);
  let t = 0;
  const end = await scanMore(
    { begin: async () => 300, step: async () => void (t += SCAN_MORE_WALL_MS + 1), wait: async () => {}, collect: async () => 1, restore: (to) => new Promise((r) => setImmediate(() => r(to))), stopped: () => false },
    { now: () => t, timer: (ms) => new Promise((r) => (ms <= 0 ? r() : setTimeout(r, ms))) },
  );
  assert.deepEqual([end.reason, end.back], ["time", true]);
});

// --- Manifest, panel & worker static invariants ---
test("invariants: manifest, panel image/thumb safety, CSS, and worker wiring", () => {
  assert.equal(manifest.minimum_chrome_version, "121");
  assert.match(src("build.mjs"), /target: "chrome121"/);
  assert.ok(manifest.commands["capture-region"]);
  assert.deepEqual(manifest.optional_host_permissions, ["https://*/*"]);
  assert.deepEqual(manifest.host_permissions, ["http://127.0.0.1/*", "http://localhost/*"]);

  const imgs = [...panel.matchAll(/el\("img",\s*\{([^}]*)\}/g)].map((m) => m[1]!);
  assert.ok(imgs.length > 0);
  for (const props of imgs) assert.equal(/\bsrc:\s*([\w.]+)/.exec(props)?.[1], "thumb");
  assert.match(panel, /type:\s*"thumb"/);
  assert.doesNotMatch(panel, /\.src\s*=/);
  const thumbBody = /const thumbQueue = new ThumbQueue[\s\S]*?\nfunction loadThumbs[\s\S]*?\n}\n/.exec(panel)?.[0];
  assert.ok(thumbBody && !/\brender\(\)/.test(thumbBody) && /showThumb\(/.test(thumbBody));

  assert.match(panel, /type: "recentThumb", itemId: r\.id/);
  assert.match(panel, /el\("time", \{[^}]*dateTime: r\.createdAt/);
  assert.match(panel, /id: "page-note"/);
  assert.doesNotMatch(panel, /message = `Saved/);
  assert.match(panel, /onload: noUpscale/);
  assert.match(panel, /id: "cancel-pair"[\s\S]*?type: "cancelPair"/);
  assert.match(panel, /const PANEL_ID = crypto\.randomUUID\(\)/);
  assert.match(panel, /type: "cancelThumbs", panel: PANEL_ID, scanId/);
  assert.match(panel, /if \(r\.released === false\) throw new Error\(HOVER_RELEASE_FAILED\)/);
  assert.match(panel, /Drag on the page to pick a region\. Esc cancels\.[\s\S]*?render\(\);[\s\S]*?type: "capture"[\s\S]*?if \(kind === "region"\) pageNote = null/);

  assert.match(css, /\.recent \.thumb \{[^}]*width: 40px/);
  assert.match(css, /\.note \{[^}]*min-height: 1\.4em/);
  assert.match(css, /button\.primary:disabled \{[^}]*background: transparent[^}]*color: var\(--muted\)/);
  assert.doesNotMatch(css, /button:disabled \{[^}]*opacity/);
  assert.match(css, /\.cell img\.small \{ object-fit: scale-down/);
  assert.match(css, /section \{[^}]*border-radius: 12px/);

  assert.equal((sw.match(/captureVisibleTab\(/g) ?? []).length, 1);
  assert.match(sw, /guardedGrab\(guard, \(\) => chrome\.tabs\.captureVisibleTab\(/);
  assert.match(sw, /guardedPick\(guard, \(\) => inPage\(tabId, pickRegion, \[\]\), \(\) => inPage\(tabId, cancelPick, \[\]\)\)/);
  for (const fn of ["captureFull", "captureVisible", "captureRegion"]) assert.match(sw, new RegExp(`async function ${fn}\\([^)]*guard: TabGuard\\)`));
  assert.match(sw, /case "pair":\s*return pairing\.run\(\(\) => startPair\(msg\.server\)\)/);
  assert.match(sw, /case "pollPair":\s*return pairing\.poll\(\)/);
  assert.match(sw, /case "cancelPair":\s*return pairing\.cancel\(\)/);
  assert.match(sw, /case "recentThumb":[\s\S]*?thumbDataUrl\(/);
  assert.match(sw, /scanJobs\.of\(msg\.panel\)\.signal\(msg\.scanId\)/);
  assert.match(sw, /scanJobs\.of\(msg\.panel\)\.cancelBefore\(msg\.scanId\)/);
  assert.match(sw, /release: \(\) => chrome\.permissions\.remove\(\{ origins: HOVER_ORIGINS \}\)/);
});
