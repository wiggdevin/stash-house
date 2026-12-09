// Slice 2F review fixes on the Saver side (node --test; Node strips the types; fetch and the decoder are injected).
// 1 small thumbnails with a decoded-size limit; 2 superseded scans cancel and never fill the cache; 3 covers use the
// capped reader; 5 authenticated calls refuse redirects; 6 the replay header; 7 Cancel ends the pairing on the server.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Client, REPLAY_HEADER, type SaveMeta } from "../src/api.ts";
import { ScanJobs } from "../src/jobs.ts";
import { fetchMedia, MediaError, readCapped, BodyTooLarge } from "../src/media.ts";
import { fillCache, keepOnly } from "../src/panel/cache.ts";
import { decodeAllowed, imageSize, thumbDataUrl, thumbSize, THUMB_EDGE, type ThumbDeps } from "../src/thumb.ts";

const be32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const le16 = (n: number) => [n & 255, (n >>> 8) & 255];
const le24 = (n: number) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255];
const asc = (s: string) => [...s].map((c) => c.charCodeAt(0));
function png(w: number, h: number) {
  return new Uint8Array([0x89, ...asc("PNG"), 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, ...asc("IHDR"), ...be32(w), ...be32(h), 8, 6, 0, 0, 0, 0, 0, 0, 0]);
}
const gif = (w: number, h: number) => new Uint8Array([...asc("GIF89a"), ...le16(w), ...le16(h), 0, 0, 0]);
// SOI, an APP0 segment to skip, then SOF2 (progressive) with height then width.
const jpeg = (w: number, h: number) => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 6, 1, 2, 3, 4, 0xff, 0xc2, 0, 11, 8, h >> 8, h & 255, w >> 8, w & 255, 3, 0, 0, 0, 0]);
const riff = (chunk: string, body: number[]) => new Uint8Array([...asc("RIFF"), 0, 0, 0, 0, ...asc("WEBP"), ...asc(chunk), 0, 0, 0, 0, ...body, ...new Array(20).fill(0)]);
const webpX = (w: number, h: number) => riff("VP8X", [0, 0, 0, 0, ...le24(w - 1), ...le24(h - 1)]);
const webpLossy = (w: number, h: number) => riff("VP8 ", [0, 0, 0, 0x9d, 0x01, 0x2a, ...le16(w), ...le16(h)]);
function webpLossless(w: number, h: number) {
  const bits = ((w - 1) & 0x3fff) | (((h - 1) & 0x3fff) << 14);
  return riff("VP8L", [0x2f, bits & 255, (bits >>> 8) & 255, (bits >>> 16) & 255, (bits >>> 24) & 255]);
}
const avif = (w: number, h: number) => new Uint8Array([0, 0, 0, 20, ...asc("ftypavif"), 0, 0, 0, 0, ...asc("mif1"), 0, 0, 0, 20, ...asc("ispe"), 0, 0, 0, 0, ...be32(w), ...be32(h)]);

test("fix 1: imageSize reads PNG, GIF, JPEG, WebP (VP8X, VP8, VP8L) and AVIF headers; unknown bytes give null", () => {
  assert.deepEqual(imageSize(png(5000, 3000)), { w: 5000, h: 3000 });
  assert.deepEqual(imageSize(gif(320, 200)), { w: 320, h: 200 });
  assert.deepEqual(imageSize(jpeg(1920, 1080)), { w: 1920, h: 1080 });
  assert.deepEqual(imageSize(webpX(4000, 2500)), { w: 4000, h: 2500 });
  assert.deepEqual(imageSize(webpLossy(800, 600)), { w: 800, h: 600 });
  assert.deepEqual(imageSize(webpLossless(640, 480)), { w: 640, h: 480 });
  assert.deepEqual(imageSize(avif(1024, 768)), { w: 1024, h: 768 });
  assert.equal(imageSize(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>")), null);
  assert.equal(imageSize(png(1, 1).subarray(0, 20)), null, "a cut-short header is unknown");
});

test("fix 1: the decode limit and the thumbnail size", () => {
  assert.equal(decodeAllowed(6000, 6000), true);
  assert.equal(decodeAllowed(50_000, 50_000), false);
  assert.equal(decodeAllowed(16_385, 10), false);
  assert.equal(decodeAllowed(0, 10), false);
  assert.deepEqual(thumbSize(4000, 2000), { w: THUMB_EDGE, h: THUMB_EDGE / 2 });
  assert.deepEqual(thumbSize(100, 50), { w: 100, h: 50 }, "never enlarged");
});

function fakeDeps() {
  const calls: { decode: { w: number; h: number }[]; closed: number } = { decode: [], closed: 0 };
  const deps: ThumbDeps = {
    createImageBitmap: async (_b, o) => {
      calls.decode.push({ w: o.resizeWidth, h: o.resizeHeight });
      return { close: () => void calls.closed++ } as unknown as ImageBitmap;
    },
    canvas: (w, h) => ({
      getContext: () => ({ drawImage: () => undefined }),
      convertToBlob: async (o) => new Blob([new Uint8Array(w * h > 0 ? 900 : 0)], { type: o.type }),
    }),
  };
  return { deps, calls };
}

test("fix 1: a large image becomes a small WebP thumbnail, decoded straight to thumbnail size; the bitmap is closed", async () => {
  const { deps, calls } = fakeDeps();
  const big = new Blob([png(6000, 4000), new Uint8Array(3 * 1024 * 1024)], { type: "image/png" });
  const url = await thumbDataUrl(big, deps);
  assert.match(url, /^data:image\/webp;base64,/);
  assert.ok(url.length < 2000, `thumbnail is small (${url.length} chars), not the 3 MB file`);
  assert.deepEqual(calls.decode, [{ w: 240, h: 160 }]);
  assert.equal(calls.closed, 1);
});

test("fix 1: an image over the decoded-size limit, or of an unknown type, is refused before any decode", async () => {
  const { deps, calls } = fakeDeps();
  // A 45-byte PNG that declares 50,000 × 50,000 pixels: refused from its header.
  await assert.rejects(thumbDataUrl(new Blob([png(50_000, 50_000)], { type: "image/png" }), deps), (e) => e instanceof MediaError && e.refused);
  await assert.rejects(thumbDataUrl(new Blob(["<svg/>"], { type: "image/svg+xml" }), deps), (e) => e instanceof MediaError && e.refused);
  assert.equal(calls.decode.length, 0, "the decoder was never called");
});

test("fix 2: a newer scan aborts the older scan's downloads; an old scan's late request gets an aborted signal", () => {
  const jobs = new ScanJobs();
  const a = jobs.signal(1);
  assert.equal(a.aborted, false);
  assert.equal(jobs.signal(1), a, "one signal per scan");
  jobs.cancelBefore(2);
  assert.equal(a.aborted, true);
  assert.equal(jobs.signal(1).aborted, true, "a request for the old scan arrives after the new scan");
  const b = jobs.signal(2);
  assert.equal(b.aborted, false);
  const c = jobs.signal(3);
  assert.equal(b.aborted, true);
  assert.equal(c.aborted, false);
});

test("fix 2: fetchMedia stops when the scan's signal aborts (mid-download and before start)", async () => {
  const ctl = new AbortController();
  const slow: typeof fetch = (_u, init) =>
    new Promise((_res, rej) => init?.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError"))));
  const p = fetchMedia("https://cdn.example.com/a.png", { fetch: slow, signal: ctl.signal });
  ctl.abort();
  await assert.rejects(p, (e) => e instanceof MediaError && e.message === "Cancelled" && e.refused);
  let called = false;
  await assert.rejects(
    fetchMedia("https://cdn.example.com/a.png", { fetch: (async () => ((called = true), new Response("x"))) as typeof fetch, signal: AbortSignal.abort() }),
    (e) => e instanceof MediaError && e.message === "Cancelled",
  );
  assert.equal(called, false, "no request once cancelled");
});

test("fix 2: a superseded fill starts no new downloads and caches no late result; keepOnly evicts", async () => {
  const cache = new Map<string, string>();
  let current = true;
  const started: string[] = [];
  const shown: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const run = fillCache({
    items: ["a", "b", "c", "d"],
    key: (k) => k,
    cache,
    isCurrent: () => current,
    get: async (k) => {
      started.push(k);
      await gate;
      return `data:${k}`;
    },
    show: (k) => shown.push(k),
    workers: 2,
  });
  current = false; // a newer scan replaced this one while a and b download
  release();
  await run;
  assert.deepEqual(started, ["a", "b"]);
  assert.equal(cache.size, 0, "the old results did not enter the cache");
  assert.deepEqual(shown, []);

  const fresh = new Map([["x", "data:x"]]);
  let gets = 0;
  await fillCache({ items: ["x", "y"], key: (k) => k, cache: fresh, isCurrent: () => true, get: async (k) => (gets++, k === "y" ? Promise.reject(new Error("no")) : k), show: () => undefined });
  assert.equal(gets, 1, "cached keys are not fetched again");
  assert.equal(fresh.get("y"), "", "a failed download caches 'no preview'");
  keepOnly(fresh, ["y"]);
  assert.deepEqual([...fresh.keys()], ["y"]);
});

function streamOf(chunks: number[], onPull?: () => void) {
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(c) {
      onPull?.();
      if (i < chunks.length) c.enqueue(new Uint8Array(chunks[i++]!));
      else c.close();
    },
  });
}

test("fix 3: readCapped refuses a declared size over the cap without reading, and stops a stream at the cap", async () => {
  let pulls = 0;
  const declared = new Response(streamOf([10], () => pulls++), { headers: { "content-length": "999" } });
  await assert.rejects(readCapped(declared, 100), BodyTooLarge);
  assert.equal(pulls, 0);
  let pulled = 0;
  await assert.rejects(readCapped(new Response(streamOf([60, 60, 60, 60], () => pulled++)), 100), BodyTooLarge);
  assert.ok(pulled <= 3, `stopped at the chunk over the cap (${pulled} pulls)`);
  assert.equal((await readCapped(new Response(streamOf([40, 40])), 100)).size, 80);
});

async function withFetch<T>(fake: (u: string, init: RequestInit) => Response | Promise<Response>, fn: (calls: { url: string; init: RequestInit }[]) => Promise<T>) {
  const real = globalThis.fetch;
  const calls: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = (async (u: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({ url: String(u), init });
    return fake(String(u), init);
  }) as typeof fetch;
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = real;
  }
}

test("fix 3: a recent cover is read through the capped reader, never res.blob()", async () => {
  await withFetch(
    () => {
      const r = new Response(streamOf([600, 600]), { headers: { "content-type": "image/png" } });
      r.blob = () => assert.fail("res.blob() must not be called");
      return r;
    },
    async () => {
      const c = new Client("http://127.0.0.1:5458", "shx_" + "a".repeat(43));
      await assert.rejects(c.media("/media/store/a.png", 1000), /Cover is too large/);
      assert.equal((await c.media("/media/store/a.png", 2000)).size, 1200);
    },
  );
});

test("fix 5: every authenticated call and the cover fetch refuse redirects", async () => {
  await withFetch(
    (u) => (u.includes("/media/") ? new Response(new Uint8Array(4), { headers: { "content-type": "image/png" } }) : Response.json({ items: [], expiresAt: "x" })),
    async (calls) => {
      const c = new Client("http://127.0.0.1:5458", "shx_" + "a".repeat(43));
      await c.me();
      await c.recent(3);
      await c.media("/media/store/a.png", 100);
      assert.equal(calls.length, 3);
      for (const k of calls) assert.equal(k.init.redirect, "error", k.url);
    },
  );
});

test("fix 6: a save sends its clientSaveId as the replay header", async () => {
  const item = { id: "u_1", kind: "image", title: "T", createdAt: "x", rights: { basis: "unreviewed" }, provenance: {} };
  await withFetch(
    () => Response.json({ item, saves: [] }, { status: 201 }),
    async (calls) => {
      const meta: SaveMeta = { kind: "image", pageUrl: "https://p.example", pageTitle: "P", method: "capture-full", clientSaveId: "3f0e6c1a-0000-4000-8000-000000000001", extVersion: "0.1.0" };
      await new Client("http://127.0.0.1:5458", "shx_" + "a".repeat(43)).save(meta, new Blob(["x"], { type: "image/png" }));
      assert.equal(new Headers(calls[0]!.init.headers).get(REPLAY_HEADER), meta.clientSaveId);
    },
  );
});

test("fix 7: pairCancel posts the verifier; closed or gone → true; a server without the route → false; 403 throws", async () => {
  const answer = (status: number, json: boolean) => (json ? Response.json({ error: "x" }, { status }) : new Response("<html>", { status, headers: { "content-type": "text/html" } }));
  for (const [status, json, want] of [[200, true, true], [410, true, true], [404, true, true], [404, false, false], [405, false, false]] as const) {
    await withFetch(
      () => answer(status, json),
      async (calls) => {
        assert.equal(await new Client("http://127.0.0.1:5458", null).pairCancel("pr_1", "v"), want, `${status} json=${json}`);
        assert.equal(calls[0]!.url, "http://127.0.0.1:5458/api/ext/pair/cancel");
        assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), { pairId: "pr_1", verifier: "v" });
        assert.equal(new Headers(calls[0]!.init.headers).get("authorization"), null, "no token on pairing calls");
      },
    );
  }
  await withFetch(() => answer(403, true), async () => assert.rejects(new Client("http://127.0.0.1:5458", null).pairCancel("pr_1", "bad")));
});
