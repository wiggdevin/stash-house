// Saver panel design fixes (review design/1d WARN 17). Node strips the types; the panel needs chrome.* and a DOM, so
// its parts are checked from the source, like panel.test.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { asRecent, Client, coverPath } from "../src/api.ts";

const panel = readFileSync(new URL("../src/panel/panel.ts", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/panel/panel.css", import.meta.url), "utf8");
const sw = readFileSync(new URL("../src/sw.ts", import.meta.url), "utf8");

const asset = (role: string, kind: string, path: string, root = "store", poster: unknown = null) => ({ role, kind, media: { root, path }, poster });

test("recent saves carry a same-server cover path: the item cover, then a cover asset, an image, a video poster", () => {
  const of = (...assets: unknown[]) => ({ assets });
  // A Saver save stores its image as the item's own cover (live check on .tmp/data-1d, 2026-12-08).
  assert.equal(coverPath({ cover: { media: { root: "store", path: "uploads/u_1.jpg" }, width: 500, height: 751 }, assets: [] }), "/media/store/uploads/u_1.jpg");
  assert.equal(coverPath(of(asset("shot", "image", "a/1.png"), asset("cover", "image", "a/c 1.png"))), "/media/store/a/c%201.png");
  assert.equal(coverPath(of(asset("entry", "video", "v.mp4", "library", { root: "library", path: "v.jpg" }))), "/media/library/v.jpg");
  assert.equal(coverPath(of(asset("cover", "image", "https://x.example/a.png", "remote"))), null, "a remote ref is never fetched");
  assert.equal(coverPath(of(asset("cover", "image", "../secret.png"))), null);
  assert.equal(coverPath(undefined), null);
  const item = { id: "u_1", kind: "image", title: "T", createdAt: "2026-12-08T00:00:00Z", rights: { basis: "unreviewed" }, cover: { media: { root: "store", path: "x.png" } }, assets: [] };
  assert.equal(asRecent({ items: [item] })[0]!.cover, "/media/store/x.png");
});

test("a cover is fetched from the paired server by item id, with its token and no redirects", async () => {
  const seen: { url: string; init: RequestInit }[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } });
  }) as typeof fetch;
  try {
    const token = "shx_" + "a".repeat(43);
    const c = new Client("http://127.0.0.1:5374", token);
    assert.equal((await c.cover("u_1", 10)).size, 3);
    await assert.rejects(c.cover("/api/ext/me", 10));
    await assert.rejects(c.cover("u_1", 2), /too large/);
    assert.equal(seen[0]!.url, "http://127.0.0.1:5374/api/ext/saves/u_1/cover");
    assert.equal(seen[0]!.init.credentials, "omit");
    assert.equal(seen[0]!.init.redirect, "error");
    assert.equal(new Headers(seen[0]!.init.headers).get("authorization"), `Bearer ${token}`);
  } finally {
    globalThis.fetch = real;
  }
});

test("recent rows show a worker thumbnail and the save time; the panel loads no URL itself", () => {
  assert.match(panel, /type: "recentThumb", itemId: r\.id/);
  assert.match(sw, /case "recentThumb":[\s\S]*?thumbDataUrl\(/); // a small re-encoded data: URL (2F fix 1; thumb.ts ends in mediaDataUrl)
  assert.match(panel, /el\("time", \{[^}]*dateTime: r\.createdAt/);
  assert.match(css, /\.recent \.thumb \{[^}]*width: 40px/);
});

test("the save result sits in a reserved line under Save, so the panel does not shift", () => {
  assert.match(panel, /id: "page-note"/);
  assert.doesNotMatch(panel, /message = `Saved/);
  assert.match(css, /\.note \{[^}]*min-height: 1\.4em/);
});

test("a disabled primary button is quiet (no bright gray), small images are never upscaled, radii match /connect-extension", () => {
  assert.match(css, /button\.primary:disabled \{[^}]*background: transparent[^}]*color: var\(--muted\)/);
  assert.doesNotMatch(css, /button:disabled \{[^}]*opacity/);
  assert.match(css, /\.cell img\.small \{ object-fit: scale-down/);
  assert.match(panel, /onload: noUpscale/);
  assert.match(css, /section \{[^}]*border-radius: 12px/);
});

test("the pairing screen has a Cancel that forgets the attempt", () => {
  assert.match(panel, /id: "cancel-pair"[\s\S]*?type: "cancelPair"/);
  assert.match(sw, /case "cancelPair":\s*return pairing\.cancel\(\)/); // pairing.ts drops the attempt (review 2z W2)
  // Fix 1 WARN 2: the drop also gives back the attempt's host grant.
  assert.match(sw, /drop: dropAttempt,/);
  assert.match(sw, /async function dropAttempt\([^)]*\)[^{]*\{\s*await chrome\.storage\.local\.remove\("pair"\)/);
});
