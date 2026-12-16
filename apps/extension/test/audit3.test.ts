// Not in tsc (no @types/node in this package); Node strips the types and runs it.
// Wave 3 audit fixes (2026-12-15, low and plausible findings): the pure parts, one test per finding id.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Client, fitMeta, type SaveMeta } from "../src/api.ts";
import { cropRect } from "../src/capture.ts";
import { Pairing, type PairDeps, type PairToken } from "../src/pairing.ts";
import * as results from "../src/panel/results.ts";
const { blockedRows } = results;
import type { Candidate } from "../src/scan.ts";
import { scanMore, SCAN_MORE_WALL_MS } from "../src/scan-more.ts";
import { thumbDataUrl, type ThumbDeps } from "../src/thumb.ts";

const meta = (pageUrl: string): SaveMeta => ({ kind: "image", pageUrl, pageTitle: "T", method: "panel", clientSaveId: "c1", extVersion: "0.1.0" });

test("opus-extension-r1-1: a page URL over 2048 characters is cut to fit the server (fragment, then query, then origin)", () => {
  const short = "https://site.example/a?b=1#c";
  assert.equal(fitMeta(meta(short)).pageUrl, short, "a short address is unchanged");
  const longHash = `https://site.example/path?q=1#${"h".repeat(3000)}`;
  assert.equal(fitMeta(meta(longHash)).pageUrl, "https://site.example/path?q=1", "the fragment goes first");
  const longQuery = `https://site.example/path?${"q".repeat(3000)}#x`;
  assert.equal(fitMeta(meta(longQuery)).pageUrl, "https://site.example/path", "then the query");
  const longPath = `https://site.example/${"p".repeat(3000)}`;
  assert.equal(fitMeta(meta(longPath)).pageUrl, "https://site.example/", "then the origin");
  for (const u of [longHash, longQuery, longPath]) assert.ok(fitMeta(meta(u)).pageUrl.length <= 2048);
});

test("opus-extension-r1-1 (review W1): a link save keeps its destination; an oversized one is refused, not trimmed", async () => {
  const link = (pageUrl: string, assetUrl?: string): SaveMeta => ({ kind: "link", pageUrl, pageTitle: "T", method: "menu", clientSaveId: "c1", extVersion: "0.1.0", ...(assetUrl === undefined ? {} : { assetUrl }) });
  const tooLong = /longer than 2,048 characters/;
  const longSearch = `https://search.example/results?q=${"x".repeat(3000)}`;
  // The page itself is the link: trimming it would bookmark the search home page and still report success.
  assert.throws(() => fitMeta(link(longSearch)), tooLong);
  // A right-clicked link that is too long is refused too (dropping it would save the page instead).
  assert.throws(() => fitMeta(link("https://site.example/", longSearch)), tooLong);
  // A link that fits keeps its target; only the page it was found on (provenance) is trimmed.
  const kept = fitMeta(link(longSearch, "https://dest.example/a"));
  assert.equal(kept.assetUrl, "https://dest.example/a");
  assert.equal(kept.pageUrl, "https://search.example/results");
  // Media provenance is still trimmed as before.
  assert.equal(fitMeta(meta(longSearch)).pageUrl, "https://search.example/results");
  // The refusal happens before anything is sent.
  const g = globalThis as { fetch: typeof fetch };
  const real = g.fetch;
  let sent = 0;
  g.fetch = (async () => { sent++; throw new Error("not reached"); }) as typeof fetch;
  try {
    await assert.rejects(new Client("https://stash.example", "tok").save(link(longSearch), null), tooLong);
    assert.equal(sent, 0);
  } finally {
    g.fetch = real;
  }
});

test("astra-extension-r1-2: a region dragged past the top or left edge crops only the selected part", () => {
  // Pressed at x=100, y=80 and dragged to x=-50, y=-20 at scale 1: the visible selection is 0..100 × 0..80.
  assert.deepEqual(cropRect({ x: -50, y: -20, w: 150, h: 100 }, 1, 1000, 800), { x: 0, y: 0, w: 100, h: 80 });
  assert.deepEqual(cropRect({ x: -10, y: 5, w: 60, h: 40 }, 2, 2000, 1600), { x: 0, y: 10, w: 100, h: 80 });
  assert.equal(cropRect({ x: -50, y: 0, w: 50, h: 40 }, 1, 1000, 800), null, "wholly off screen");
});

test("neon-extension-r1-7: after the wall limit the restore still gets its own step bound and reports the page back", async () => {
  let t = 0;
  const end = await scanMore(
    {
      begin: async () => 300,
      step: async () => void (t += SCAN_MORE_WALL_MS + 1), // the first step runs past the whole run's limit
      wait: async () => undefined,
      collect: async () => 1,
      // The real restore is a panel → worker → page round trip: it answers after a turn of the event loop.
      restore: (to) => new Promise((r) => setImmediate(() => r(to))),
      stopped: () => false,
    },
    { now: () => t, timer: (ms) => new Promise((r) => (ms <= 0 ? r() : setTimeout(r, ms))) },
  );
  assert.equal(end.reason, "time");
  assert.equal(end.back, true, "the page did scroll back");
});

test("astra-extension-r1-4: allowing one blocked site keeps the other sites' Allow-and-retry rows", () => {
  const retryRows = (results as any).retryRows as typeof results.retryRows;
  assert.equal(typeof retryRows, "function", "results.ts has a merge for a one-site retry");
  const c = (url: string): Candidate => ({ url, kind: "image", w: 100, h: 100, alt: "" });
  const a = c("https://a.example/1.jpg");
  const b = c("https://b.example/2.jpg");
  const first = blockedRows([a, b], [
    { index: 0, url: a.url, error: "blocked", needsAccess: "https://a.example/*" },
    { index: 1, url: b.url, error: "blocked", needsAccess: "https://b.example/*" },
  ]);
  assert.equal(first.length, 2);
  // The person allows a.example; its retry succeeds.
  const after = retryRows(first, "https://a.example/*", [a], [{ index: 0, url: a.url }]);
  assert.deepEqual(after, [{ origin: "https://b.example/*", items: [b] }], "b.example's row stays");
  // A retry that is still blocked keeps its own row too.
  const still = retryRows(first, "https://a.example/*", [a], [{ index: 0, url: a.url, error: "blocked", needsAccess: "https://a.example/*" }]);
  assert.deepEqual(still.map((r) => r.origin).sort(), ["https://a.example/*", "https://b.example/*"]);
});

/** A JPEG header: an Exif APP1 with Orientation `o` (when given), then a baseline SOF of w × h. */
function exifJpeg(w: number, h: number, o?: number): Uint8Array {
  const app1 = o === undefined ? [] : [
    0xff, 0xe1, 0, 34, ...[..."Exif"].map((ch) => ch.charCodeAt(0)), 0, 0,
    0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, // big-endian TIFF, IFD0 at 8
    0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, o, 0, 0, // one entry: Orientation, SHORT, 1, value o
    0, 0, 0, 0,
  ];
  return new Uint8Array([0xff, 0xd8, ...app1, 0xff, 0xc0, 0, 11, 8, h >> 8, h & 255, w >> 8, w & 255, 1, 1, 0x11, 0, 0, 0, 0]);
}
test("opus-extension-r3-1: an EXIF-rotated JPEG (orientation 5–8) is decoded to a thumbnail of its shown, rotated shape", async () => {
  const sizes: { w: number; h: number }[] = [];
  const deps: ThumbDeps = {
    createImageBitmap: async (_b, o) => (sizes.push({ w: o.resizeWidth, h: o.resizeHeight }), { close() {} } as unknown as ImageBitmap),
    canvas: (w, h) => ({ getContext: () => ({ drawImage: () => undefined }), convertToBlob: async (o) => new Blob([new Uint8Array(w + h)], { type: o.type }) }),
  };
  await thumbDataUrl(new Blob([exifJpeg(4000, 3000, 6)], { type: "image/jpeg" }), deps);
  await thumbDataUrl(new Blob([exifJpeg(4000, 3000, 1)], { type: "image/jpeg" }), deps);
  await thumbDataUrl(new Blob([exifJpeg(4000, 3000)], { type: "image/jpeg" }), deps);
  assert.deepEqual(sizes, [{ w: 180, h: 240 }, { w: 240, h: 180 }, { w: 240, h: 180 }]);
});

test("neon-extension-r1-3: a Cancel while the token is being stored also gives back the attempt's grant (drop gets the pair)", async () => {
  const log: string[] = [];
  const state = { pair: { pairId: "p1" } as { pairId: string } | null, token: null as PairToken | null };
  let answer!: (v: PairToken | null | "closed") => void;
  let stored!: () => void;
  const deps: PairDeps<{ pairId: string }> = {
    pending: async () => ({ pair: state.pair, paired: !!state.token }),
    poll: () => new Promise((r) => (answer = r)),
    keep: async (t) => {
      state.token = t;
      state.pair = null; // keep forgets the attempt, as sw.ts does
      await new Promise<void>((r) => (stored = r));
    },
    forget: async () => void (state.token = null),
    drop: async (pair) => void log.push(`drop ${pair ? pair.pairId : "none"}`),
    revoke: async () => undefined,
    cancelOnServer: async () => true,
  };
  const p = new Pairing(deps);
  const polled = p.poll();
  await new Promise((r) => setImmediate(r));
  answer({ token: "t", tokenId: "t1", expiresAt: "2027-01-01T00:00:00.000Z" });
  await new Promise((r) => setImmediate(r));
  const cancelled = p.cancel();
  stored();
  assert.equal((await polled).state, "closed");
  await cancelled;
  assert.ok(log.includes("drop p1"), `the attempt's own grant is released: ${JSON.stringify(log)}`);
});
