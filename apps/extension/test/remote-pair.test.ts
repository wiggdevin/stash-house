// Saver remote pair: pairing with and stashing to a Stash House at an https address (a team server behind an https
// proxy), besides loopback http. The pure steps (server-access.ts), then the real sw.ts bundled with a fake chrome.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { HOVER_ORIGINS } from "../src/hover-logic.ts";
import * as access from "../src/server-access.ts";
import { LOOP, paired, REMOTE, REMOTE_PATTERN, worker } from "./remote-harness.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const src = (p: string) => readFileSync(join(here, "..", p), "utf8");

test("pattern: an https server needs its host on every port (no port in a match pattern); loopback needs nothing", () => {
  assert.equal(access.serverPattern(REMOTE), REMOTE_PATTERN);
  assert.equal(access.serverPattern("https://stash.example.test"), REMOTE_PATTERN);
  assert.equal(access.serverPattern(LOOP), null);
  assert.equal(access.serverPattern("http://localhost:5340"), null);
});

test("pair click: an https address asks Chrome for its origin at once, in the click, before anything is awaited or sent", async () => {
  const calls: string[] = [];
  const done = access.pairClick(`${REMOTE}/x`, {
    request: async (o) => (calls.push(`request ${o.join(",")}`), true),
    pair: async (s) => void calls.push(`pair ${s}`),
  });
  assert.deepEqual(calls, [`request ${REMOTE_PATTERN}`], "asked synchronously, nothing sent yet");
  await done;
  assert.deepEqual(calls, [`request ${REMOTE_PATTERN}`, `pair ${REMOTE}`]);
});

test("pair click: a declined prompt starts no pairing and says why in plain words", async () => {
  const sent: string[] = [];
  await assert.rejects(
    access.pairClick(REMOTE, { request: async () => false, pair: async (s) => void sent.push(s) }),
    (e: Error) => e.message === "Chrome did not allow Saver to reach stash.example.test:5690. Pairing did not start.",
  );
  assert.deepEqual(sent, []);
});

test("pair click: loopback asks for no permission; a bad address asks nothing and sends nothing", async () => {
  const asked: string[][] = [];
  const sent: string[] = [];
  const deps = { request: async (o: string[]) => (asked.push(o), true), pair: async (s: string) => void sent.push(s) };
  await access.pairClick("http://127.0.0.1:5340", deps);
  await access.pairClick("http://localhost:5341/", deps);
  for (const bad of ["http://stash.example.test", "https://u:p@stash.example.test", "ftp://stash.example.test"]) {
    await assert.rejects(access.pairClick(bad, deps), (e: Error) => e.message === access.BAD_SERVER, bad);
  }
  assert.deepEqual(asked, []);
  assert.deepEqual(sent, ["http://127.0.0.1:5340", "http://localhost:5341"]);
  assert.equal(access.BAD_SERVER, "Server must be http://127.0.0.1:<port>, http://localhost:<port> or https://<your server>");
});

test("panel: the Pair button runs pairClick with chrome.permissions.request in the click itself; the hint names both forms", () => {
  const panel = src("src/panel/panel.ts");
  assert.match(panel, /id: "pair", onclick: \(\) => \{\s*(\/\/[^\n]*\s*)*const asked = pairClick\(server\.value, \{ request: \(origins\) => chrome\.permissions\.request\(\{ origins \}\)/);
  assert.match(panel, /placeholder: SERVER_FORMS/);
  assert.doesNotMatch(src("src/sw.ts"), /Server must be http:\/\/127\.0\.0\.1:<port> or http:\/\/localhost:<port>"/);
});

test("release: the old https origin goes on unpair or a new server, not when hover holds every https page or the host stays", async () => {
  const run = async (old: string | undefined, next: string | null, held: string[]) => {
    const removed: string[] = [];
    const out = await access.releaseServer(old, next, { contains: async (o) => o.every((x) => held.includes(x)), remove: async (o) => (removed.push(...o), true) });
    return { out, removed };
  };
  assert.deepEqual(await run(REMOTE, null, [REMOTE_PATTERN]), { out: "removed", removed: [REMOTE_PATTERN] }, "unpair");
  assert.deepEqual(await run(REMOTE, "https://other.example.test", [REMOTE_PATTERN]), { out: "removed", removed: [REMOTE_PATTERN] }, "another server");
  assert.deepEqual(await run(REMOTE, LOOP, [REMOTE_PATTERN]), { out: "removed", removed: [REMOTE_PATTERN] }, "back to loopback");
  assert.deepEqual(await run(REMOTE, "https://stash.example.test:443", [REMOTE_PATTERN]), { out: "kept", removed: [] }, "same host, other port: same pattern");
  assert.deepEqual(await run(REMOTE, null, [REMOTE_PATTERN, ...HOVER_ORIGINS]), { out: "kept", removed: [] }, "hover holds https://*/*");
  assert.deepEqual(await run(REMOTE, null, []), { out: "none", removed: [] }, "not held: nothing to give back");
  assert.deepEqual(await run(LOOP, null, []), { out: "none", removed: [] }, "loopback: the manifest's own permission is never removed");
  assert.deepEqual(await run(undefined, REMOTE, []), { out: "none", removed: [] });
});

test("own server: files on the paired https server are its own; other sites and a loopback pairing are not matched here", () => {
  assert.equal(access.onPairedServer(`${REMOTE}/media/store/ab/cd.png`, REMOTE), true);
  assert.equal(access.onPairedServer("https://stash.example.test/media/x.png", REMOTE), false, "another port is another origin");
  assert.equal(access.onPairedServer("https://cdn.example.test/a.png", REMOTE), false);
  assert.equal(access.onPairedServer(`${LOOP}/media/x.png`, LOOP), false, "loopback: media.ts refuses it already");
  assert.equal(access.onPairedServer("not a url", REMOTE), false);
});

test("no host name, domain suffix or tailnet name in the extension source", () => {
  for (const f of ["src/api.ts", "src/server-access.ts", "src/sw.ts", "src/panel/panel.ts"]) assert.doesNotMatch(src(f), /ts\.net|tailscale|tailnet/i, f);
});

// ---------------------------------------------------------------------------------------------------------------------
// The worker, bundled from source, with a fake chrome (test/remote-harness.ts).
test("worker: an https pair without the origin permission calls no server and says why", async () => {
  const w = await worker();
  const r = await w.panel({ type: "pair", server: REMOTE });
  assert.equal(r.ok, false);
  assert.equal(r.error, "Chrome did not allow Saver to reach stash.example.test:5690. Pairing did not start.");
  assert.equal(w.log.some((l) => /^(GET|POST) /.test(l)), false, "no server call");
  assert.equal(w.store.pair, undefined);
});

test("worker: an https pair with the permission asks the server and opens its approval page on the typed address", async () => {
  const w = await worker({ perms: [REMOTE_PATTERN] });
  const r = await w.panel({ type: "pair", server: REMOTE });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(w.log, [`contains ${REMOTE_PATTERN}`, `POST ${REMOTE}/api/ext/pair/start`, `tab ${REMOTE}/connect-extension`]);
  assert.equal(w.store.serverUrl, REMOTE);
});

test("worker: a loopback pair checks and asks for no permission, as before", async () => {
  const w = await worker();
  const r = await w.panel({ type: "pair", server: LOOP });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(w.log, [`POST ${LOOP}/api/ext/pair/start`, `tab ${LOOP}/connect-extension`]);
  assert.equal(w.log.some((l) => l.startsWith("remove")), false);
});

test("worker: unpair revokes on the https server first, then gives its origin back", async () => {
  const w = await worker({ store: paired(REMOTE), perms: [REMOTE_PATTERN] });
  const r = await w.panel({ type: "unpair" });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.data.revoked, true);
  const revoke = w.log.findIndex((l) => l.startsWith(`POST ${REMOTE}/api/ext/me/revoke`));
  const remove = w.log.indexOf(`remove ${REMOTE_PATTERN}`);
  assert.ok(revoke >= 0 && remove > revoke, w.log.join("\n"));
  assert.equal(w.perms.has(REMOTE_PATTERN), false);
});

test("worker: unpair keeps the origin while hover holds every https page; a loopback unpair removes nothing", async () => {
  const w = await worker({ store: paired(REMOTE), perms: [REMOTE_PATTERN, ...HOVER_ORIGINS] });
  assert.equal((await w.panel({ type: "unpair" })).ok, true);
  assert.equal(w.log.some((l) => l.startsWith("remove")), false, w.log.join("\n"));
  const l = await worker({ store: paired(LOOP) });
  assert.equal((await l.panel({ type: "unpair" })).ok, true);
  assert.equal(l.log.some((x) => x.startsWith("remove")), false);
});

test("worker: pairing with a different server gives the old https origin back; the same host on another port keeps it", async () => {
  const other = "https://other.example.test";
  const w = await worker({ store: { serverUrl: REMOTE }, perms: [REMOTE_PATTERN, "https://other.example.test/*"] });
  assert.equal((await w.panel({ type: "pair", server: other })).ok, true);
  assert.ok(w.log.indexOf("remove https://stash.example.test/*") > w.log.indexOf(`POST ${other}/api/ext/pair/start`), w.log.join("\n"));
  const same = await worker({ store: { serverUrl: REMOTE }, perms: [REMOTE_PATTERN] });
  assert.equal((await same.panel({ type: "pair", server: "https://stash.example.test" })).ok, true);
  assert.equal(same.log.some((l) => l.startsWith("remove")), false);
  const back = await worker({ store: { serverUrl: REMOTE }, perms: [REMOTE_PATTERN] });
  assert.equal((await back.panel({ type: "pair", server: LOOP })).ok, true);
  assert.equal(back.perms.has(REMOTE_PATTERN), false, "back to loopback releases the https origin");
});

test("worker: a paired https server whose access Chrome took away (hover off, site settings) is named, not called", async () => {
  const w = await worker({ store: paired(REMOTE) });
  const r = await w.panel({ type: "status" });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.data.paired, true);
  assert.equal(r.data.noAccess, true);
  assert.equal(w.log.some((l) => /^(GET|POST) /.test(l)), false);
  const ok = await worker({ store: paired(REMOTE), perms: [REMOTE_PATTERN] });
  const st = (await ok.panel({ type: "status" })).data;
  assert.equal(st.noAccess, undefined);
  assert.equal(st.offline, undefined);
  assert.ok(ok.log.some((l) => l.startsWith(`GET ${REMOTE}/api/ext/me `)));
});

test("worker: https pairing: hover is not registered or injected on the app, a hover stash there is refused, and the app's own file is refused in a stash from another page", async () => {
  const pageOfApp = `${REMOTE}/b/board-1`;
  const w = await worker({ store: paired(REMOTE, { hover: false, defaultBoardId: "b1" }), perms: [REMOTE_PATTERN, ...HOVER_ORIGINS], tabs: [{ id: 9, url: pageOfApp }, { id: 10, url: "https://page.example.test/" }] });
  assert.equal((await w.panel({ type: "setHover", on: true })).ok, true);
  assert.deepEqual(w.registered[0]?.excludeMatches, [REMOTE_PATTERN], "the hover script never loads on the paired server");
  assert.equal(w.log.includes("inject 9 file"), false, "an open app tab gets no hover script");
  assert.equal(w.log.includes("inject 10 file"), true);
  const hover = await w.content({ type: "hover-save", kind: "image", url: `${REMOTE}/media/store/ab/cd.png`, alt: "", w: 400, h: 400 }, pageOfApp);
  assert.equal(hover.ok, false);
  assert.equal(hover.error, access.OWN_PAGE);
  const scan = await w.panel({ type: "save", tabId: 7, windowId: 1, documentId: "doc-1", items: [{ url: `${REMOTE}/media/store/ab/cd.png`, kind: "image", w: 400, h: 400, alt: "" }], pageUrl: "https://page.example.test/", pageTitle: "", boardId: "b1" });
  assert.equal(scan.ok, true, scan.error);
  assert.match(scan.data[0].error, /your own Stash House/);
  assert.deepEqual(w.pageFetches, [], "the app's file was never read");
  assert.equal(w.log.some((l) => l.includes("/api/ext/saves")), false);
});

test("worker: a pairing that lands updates the hover script's exclusion to the new server", async () => {
  const w = await worker({ store: { serverUrl: REMOTE, hover: true, pair: { pairId: "pr_1", verifier: "v", userCode: "ABCD-EF23", expiresAt: "2027-01-01T00:00:00Z" } }, perms: [REMOTE_PATTERN, ...HOVER_ORIGINS] });
  w.registered.push({ id: "stash-hover", matches: HOVER_ORIGINS, excludeMatches: ["https://old.example.test/*"] });
  (globalThis as any).fetch = async () => new Response(JSON.stringify({ token: "shx_" + "b".repeat(43), tokenId: "t2", scopes: [], expiresAt: "2027-01-01T00:00:00Z" }), { status: 200, headers: { "content-type": "application/json" } });
  const r = await w.panel({ type: "pollPair" });
  assert.equal(r.data.state, "paired", r.error);
  assert.deepEqual(w.registered[0]!.excludeMatches, [REMOTE_PATTERN]);
});

test("worker: recent cover uses the paired origin and bearer; invalid answers become No preview", async () => {
  const { fillCache } = await import("../src/panel/cache.ts");
  const { MEDIA_THUMB_MAX_BYTES } = await import("../src/media.ts");
  const id = "u_" + "1".repeat(32);
  for (const server of [REMOTE, LOOP]) {
    const w = await worker({ store: paired(server), perms: [REMOTE_PATTERN] });
    const requests: { url: string; init: RequestInit }[] = [];
    const pngHead = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1]);
    const oldBitmap = globalThis.createImageBitmap;
    const oldCanvas = globalThis.OffscreenCanvas;
    globalThis.createImageBitmap = (async () => ({ close() {} })) as typeof createImageBitmap;
    globalThis.OffscreenCanvas = class {
      getContext() { return { drawImage() {} }; }
      async convertToBlob() { return new Blob(["thumb"], { type: "image/webp" }); }
    } as unknown as typeof OffscreenCanvas;
    let next = () => new Response(pngHead, { headers: { "content-type": "image/png" } });
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      requests.push({ url, init });
      return next();
    }) as typeof fetch;
    try {
      const result = await w.panel({ type: "recentThumb", itemId: id });
      assert.equal(result.ok, true, result.error);
      assert.match(result.data, /^data:image\/webp;base64,/);
      assert.equal(requests[0]?.url, `${server}/api/ext/saves/${id}/cover`);
      assert.equal(new Headers(requests[0]?.init.headers).get("authorization"), "Bearer shx_" + "a".repeat(43));
      assert.equal(requests[0]?.init.credentials, "omit");
      assert.equal(requests[0]?.init.redirect, "error");
      assert.equal((await w.panel({ type: "recentThumb", itemId: "https://foreign.example.test/" })).ok, false);
      assert.equal(requests.length, 1);
      for (const bad of [
        () => new Response(pngHead, { headers: { "content-type": "text/plain" } }),
        () => new Response(new Uint8Array(MEDIA_THUMB_MAX_BYTES + 1), { headers: { "content-type": "image/png" } }),
      ]) {
        next = bad;
        const cache = new Map<string, string>();
        let ok: boolean | undefined;
        await fillCache({
          items: [id], key: (itemId) => itemId, cache, isCurrent: () => true, show: () => {},
          get: async (itemId) => {
            const r = await w.panel({ type: "recentThumb", itemId });
            ok = r.ok;
            if (!r.ok) throw new Error(r.error);
            return r.data;
          },
        });
        assert.equal(ok, false);
        assert.equal(cache.get(id), "", "failed cover is the panel's No preview state");
      }
    } finally {
      globalThis.createImageBitmap = oldBitmap;
      globalThis.OffscreenCanvas = oldCanvas;
    }
  }
});
