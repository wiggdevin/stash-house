// Saver remote pair, fix batch 1: the regression tests for the independent review of 37c0529
// (.tmp/review-saver-remote-pair-sol.md). Each test names its finding. The worker runs from source with a fake chrome
// that behaves like real Chrome where the review measured it (test/remote-harness.ts). No network, no real Chrome.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as api from "../src/api.ts";
import { HOVER_ORIGINS } from "../src/hover-logic.ts";
import * as access from "../src/server-access.ts";
import { gate, json, LOOP, OTHER, OTHER_PATTERN, paired, pairedOld, pending, REMOTE, REMOTE_PATTERN, tick, TOKEN_2, tokenBody, worker } from "./remote-harness.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const src = (p: string) => readFileSync(join(here, "..", p), "utf8");
const LOOP_2 = "http://localhost:5341";
const calls = (log: string[]) => log.filter((l) => /^(GET|POST) /.test(l));
const PNG_1PX = "https://cdn.example.test/a.png";

// --- BLOCK 1: the credential and the pending attempt are bound to the origin that issued them -------------------------

test("B1: Start is refused while this browser holds a credential: unpair first; nothing is sent, nothing changes", async () => {
  const w = await worker({ store: paired(REMOTE), perms: [REMOTE_PATTERN, OTHER_PATTERN] });
  const r = await w.panel({ type: "pair", server: OTHER });
  assert.equal(r.ok, false);
  assert.equal(r.error, "This browser is already paired with stash.example.test:5690. Unpair first.");
  assert.deepEqual(calls(w.log), []);
  assert.equal(w.store.token, paired(REMOTE).token);
  assert.equal(w.store.tokenOrigin, REMOTE);
  assert.equal(w.store.pair, undefined);
  // The stale panel's click asked Chrome for the other host: that grant is given back (WARN 2).
  assert.equal(w.perms.has(OTHER_PATTERN), false);
  assert.equal(w.perms.has(REMOTE_PATTERN), true, "the paired server keeps its access");
});

test("B1: every call with the credential goes to the origin bound to it, never to a changed address field", async () => {
  const w = await worker({ store: paired(LOOP, { serverUrl: REMOTE }), perms: [REMOTE_PATTERN] });
  assert.equal((await w.panel({ type: "boards" })).ok, true);
  const st = await w.panel({ type: "status" });
  assert.equal(st.data.server, LOOP);
  assert.equal((await w.panel({ type: "unpair" })).ok, true);
  assert.deepEqual(calls(w.log), [`GET ${LOOP}/api/ext/boards as aaa`, `GET ${LOOP}/api/ext/me as aaa`, `POST ${LOOP}/api/ext/me/revoke as aaa`]);
});

test("B1: a stored origin that is not a valid server address is not called; the person is asked to pair again", async () => {
  const w = await worker({ store: paired("https://*", { serverUrl: "https://*" }), perms: ["https://*/*"] });
  const r = await w.panel({ type: "boards" });
  assert.equal(r.ok, false);
  assert.match(r.error!, /Pair again/);
  assert.deepEqual(calls(w.log), []);
});

test("B1: poll and Cancel use the attempt's own origin; the token is stored bound to it", async () => {
  const w = await worker({ store: { serverUrl: OTHER, pair: pending(REMOTE) }, perms: [REMOTE_PATTERN, OTHER_PATTERN], api: (u) => (u.pathname === "/api/ext/pair/poll" ? json(tokenBody()) : undefined) });
  const r = await w.panel({ type: "pollPair" });
  assert.equal(r.data.state, "paired", r.error);
  assert.deepEqual(calls(w.log), [`POST ${REMOTE}/api/ext/pair/poll`]);
  assert.equal(w.store.tokenOrigin, REMOTE);
  assert.equal(w.store.token, TOKEN_2);
  const c = await worker({ store: { serverUrl: OTHER, pair: pending(REMOTE) }, perms: [REMOTE_PATTERN, OTHER_PATTERN] });
  assert.equal((await c.panel({ type: "cancelPair" })).ok, true);
  assert.deepEqual(calls(c.log), [`POST ${REMOTE}/api/ext/pair/cancel`]);
});

test("B1: a token that arrives after Cancel is revoked on its own attempt's origin", async () => {
  const held = gate();
  const w = await worker({
    store: { serverUrl: OTHER, pair: pending(REMOTE) },
    perms: [REMOTE_PATTERN, OTHER_PATTERN],
    api: async (u) => (u.pathname === "/api/ext/pair/poll" ? (await held.wait, json(tokenBody())) : undefined),
  });
  const poll = w.panel({ type: "pollPair" });
  await tick();
  const cancel = w.panel({ type: "cancelPair" });
  held.open();
  assert.equal((await poll).data.state, "closed");
  assert.equal((await cancel).ok, true);
  assert.ok(w.log.includes(`POST ${REMOTE}/api/ext/me/revoke as bbb`), w.log.join("\n"));
  assert.equal(w.store.token, undefined);
});

test("B1: Unpair waits its turn behind a poll that is out: a token that poll brings back is revoked, not kept", async () => {
  const held = gate();
  const w = await worker({ store: { pair: pending(REMOTE) }, perms: [REMOTE_PATTERN], api: async (u) => (u.pathname === "/api/ext/pair/poll" ? (await held.wait, json(tokenBody())) : undefined) });
  const poll = w.panel({ type: "pollPair" });
  await tick();
  const unpair = w.panel({ type: "unpair" });
  await tick();
  held.open();
  await poll;
  const u = await unpair;
  assert.equal(u.ok, true, u.error);
  assert.equal(w.store.token, undefined, "no credential is left after Unpair");
  assert.ok(w.log.includes(`POST ${REMOTE}/api/ext/me/revoke as bbb`), w.log.join("\n"));
});

test("B1: a 401 removes the credential only if it is still the one that was checked", async () => {
  const held = gate();
  const w = await worker({ store: paired(LOOP), api: async (u) => (u.pathname === "/api/ext/me" ? (await held.wait, json({ error: "unauthorized" }, 401)) : undefined) });
  const status = w.panel({ type: "status" });
  await tick();
  Object.assign(w.store, { token: TOKEN_2, tokenId: "t2" }); // a newer credential landed meanwhile
  held.open();
  await status;
  assert.equal(w.store.tokenId, "t2");
  assert.equal(w.store.token, TOKEN_2);
});

test("B1: a multi-row stash is bound to the pairing it started with; unsent rows stop when the pairing changes", async () => {
  let saves = 0;
  const w = await worker({
    store: paired(LOOP),
    api: (u) => {
      if (u.pathname !== "/api/ext/saves") return undefined;
      saves++;
      Object.assign(w.store, { token: TOKEN_2, tokenId: "t9" }); // re-paired while the batch runs
      return undefined;
    },
  });
  const items = [0, 1, 2].map((i) => ({ url: `https://cdn.example.test/${i}.png`, kind: "image", w: 400, h: 400, alt: "" }));
  const r = await w.panel({ type: "save", tabId: 7, windowId: 1, documentId: "doc-1", items, pageUrl: "https://page.example.test/", pageTitle: "" });
  assert.equal(r.ok, true, r.error);
  assert.equal(saves, 1);
  assert.equal(r.data[0].error, undefined, r.data[0].error);
  assert.equal(r.data[1].error, "Not stashed: the pairing changed while stashing.");
  assert.equal(r.data[2].error, "Not stashed: the pairing changed while stashing.");
});

test("B1 upgrade: a credential the current Saver stored (token and serverUrl, no bound origin) keeps working", async () => {
  const w = await worker({ store: pairedOld(LOOP_2) });
  const st = await w.panel({ type: "status" });
  assert.equal(st.data.paired, true);
  assert.equal(st.data.server, LOOP_2);
  assert.equal((await w.panel({ type: "boards" })).ok, true);
  assert.equal(w.store.tokenOrigin, LOOP_2, "bound on read");
  // A start is refused for it too, like any credential.
  assert.match((await w.panel({ type: "pair", server: LOOP })).error!, /Unpair first/);
  const def = await worker({ store: pairedOld(undefined) });
  assert.equal((await def.panel({ type: "boards" })).ok, true);
  assert.deepEqual(calls(def.log), [`GET ${LOOP}/api/ext/boards as aaa`], "no serverUrl: the old default server");
  const { origin: _o, ...oldPair } = pending(LOOP_2);
  const p = await worker({ store: { serverUrl: LOOP_2, pair: oldPair }, api: (u) => (u.pathname === "/api/ext/pair/poll" ? json(tokenBody()) : undefined) });
  assert.equal((await p.panel({ type: "pollPair" })).data.state, "paired");
  assert.equal(p.store.tokenOrigin, LOOP_2);
});

// --- BLOCK 2 and WARN 4: only a literal host name becomes a permission pattern ----------------------------------------

test("B2: wildcard, IP, empty-label, bad-character, trailing-dot and port-0 https addresses are refused; no pattern is built", () => {
  for (const bad of [
    "https://*",
    "https://*.example.test",
    "https://%2a.example.test",
    "https://ex_ample.test",
    "https://a..b",
    "https://-a.test",
    "https://192.0.2.1",
    "https://3221225985",
    "https://0x7f.1",
    "https://[2001:db8::1]:8443",
    "https://stash.example.test.",
    "https://stash.example.test:0",
  ]) {
    assert.equal(api.normalServerUrl(bad), null, bad);
    assert.ok("error" in api.checkServer(bad), bad);
  }
  const why = (raw: string) => (api.checkServer(raw) as { error: string }).error;
  assert.equal(why("https://192.0.2.1:8443"), "Use your server's name, not an IP address: an https team address is a name.");
  assert.equal(why("https://[2001:db8::1]"), "Use your server's name, not an IP address: an https team address is a name.");
  assert.equal(why("https://stash.example.test."), "Remove the dot at the end of the address.");
  assert.equal(why("https://stash.example.test:0"), "The port must be 1 to 65535.");
  assert.equal(why("https://*.example.test"), access.BAD_SERVER);
});

test("B2: real names still work: canonical case, default port dropped, IDN as punycode, a one-label name; loopback as before", () => {
  assert.equal(api.normalServerUrl("https://Stash.Example.Test:443/x?y#z"), "https://stash.example.test");
  assert.equal(api.normalServerUrl("https://stash.example.test:8443"), "https://stash.example.test:8443");
  assert.equal(api.normalServerUrl("https://bücher.example.test"), "https://xn--bcher-kva.example.test");
  assert.equal(api.normalServerUrl("https://stash"), "https://stash");
  assert.equal(api.normalServerUrl("http://127.1:5356"), "http://127.0.0.1:5356", "loopback parsing is unchanged");
  assert.equal(api.normalServerUrl("http://localhost:5341/x"), "http://localhost:5341");
  assert.equal(api.normalServerUrl("http://stash.example.test"), null);
});

test("B2: the Pair click asks Chrome for nothing on a refused address, and the worker refuses it again", async () => {
  const asked: string[][] = [];
  for (const bad of ["https://*", "https://192.0.2.1"]) {
    await assert.rejects(access.pairClick(bad, { request: async (o) => (asked.push(o), true), pair: async () => undefined }));
  }
  assert.deepEqual(asked, []);
  const w = await worker({ perms: ["https://*/*"] });
  const r = await w.panel({ type: "pair", server: "https://*" });
  assert.equal(r.ok, false);
  assert.equal(r.error, access.BAD_SERVER);
  assert.deepEqual(calls(w.log), []);
});

test("W4: the pairing hint says Chrome's permission covers the whole host", () => {
  assert.match(src("src/panel/panel.ts"), /Chrome's permission covers the whole host/);
});

// --- BLOCK 3: on an https pairing the Saver does not act on the paired app's own pages --------------------------------

const OWN_TAB = { id: 7, url: `${REMOTE}/b/board-1` };
const PAGE_TAB = { id: 8, url: "https://page.example.test/" };
const own = async (extra: object = {}) => worker({ store: paired(REMOTE, { defaultBoardId: "b1" }), perms: [REMOTE_PATTERN], tabs: [OWN_TAB, PAGE_TAB], scanItems: [{ url: PNG_1PX, kind: "image", w: 400, h: 400, alt: "" }], ...extra });

test("B3: Scan of the paired app's own page is refused in plain words, before any script runs in it", async () => {
  const w = await own();
  const r = await w.panel({ type: "scan", tabId: 7, cap: 60 });
  assert.equal(r.ok, false);
  assert.equal(r.error, access.OWN_PAGE);
  assert.equal(access.OWN_PAGE, "This is your Stash House. Open another site to stash from it.");
  assert.equal(w.log.some((l) => l.startsWith("inject 7")), false, w.log.join("\n"));
});

test("B3: a page whose tab address Chrome hides is checked by its document's own address", async () => {
  const w = await own({ tabs: [{ id: 7, url: "", docUrl: `${REMOTE}/b/board-1` }] });
  const r = await w.panel({ type: "scan", tabId: 7, cap: 60 });
  assert.equal(r.error, access.OWN_PAGE);
  assert.equal(w.log.includes("inject 7 scanPage"), false);
});

test("B3: a stash from the app's own page is refused whole: inline SVG and external media rows alike", async () => {
  const w = await own();
  const items = [
    { url: `${REMOTE}/b/board-1#svg-0`, kind: "image", w: 400, h: 400, alt: "", svg: { index: 0, hash: 1 } },
    { url: PNG_1PX, kind: "image", w: 400, h: 400, alt: "" },
  ];
  const r = await w.panel({ type: "save", tabId: 7, windowId: 1, documentId: "doc-1", items, pageUrl: OWN_TAB.url, pageTitle: "" });
  assert.equal(r.ok, false);
  assert.equal(r.error, access.OWN_PAGE);
  assert.deepEqual(w.pageFetches, []);
  assert.equal(w.log.some((l) => l.includes("/api/ext/saves")), false);
  assert.equal(w.log.some((l) => /inject 7 (rebuildSvg|svgToPng|fetchInPage)/.test(l)), false);
});

test("B3: thumbnails, Scan more scrolling and captures of the app's own page are refused", async () => {
  const w = await own();
  const thumb = await w.panel({ type: "thumb", tabId: 7, url: PNG_1PX, panel: "p", scanId: 1 });
  assert.equal(thumb.error, access.OWN_PAGE);
  const svgThumb = await w.panel({ type: "thumb", tabId: 7, url: "x", svg: { index: 0, hash: 1 }, panel: "p", scanId: 1, documentId: "doc-1" });
  assert.equal(svgThumb.error, access.OWN_PAGE);
  const scroll = await w.panel({ type: "scrollStep", tabId: 7, documentId: "doc-1", step: "begin", y: 0 });
  assert.equal(scroll.error, access.OWN_PAGE);
  for (const kind of ["visible", "full", "region"]) {
    const cap = await w.panel({ type: "capture", tabId: 7, kind, boardId: "b1" });
    assert.equal(cap.error, access.OWN_PAGE, kind);
  }
  assert.deepEqual(w.pageFetches, []);
  assert.equal(w.log.includes("captureVisibleTab"), false);
  assert.equal(w.log.some((l) => l.startsWith("inject 7")), false, w.log.join("\n"));
});

test("B3: the context menu and the region shortcut do nothing on the app's own page and say why", async () => {
  const w = await own();
  await w.fire("menu", { menuItemId: "save-link", pageUrl: OWN_TAB.url }, { id: 7, url: OWN_TAB.url, title: "Board" });
  await w.fire("menu", { menuItemId: "save-image", pageUrl: OWN_TAB.url, srcUrl: PNG_1PX, frameId: 0 }, { id: 7, url: OWN_TAB.url, title: "Board" });
  await w.fire("command", "capture-region", { id: 7, url: OWN_TAB.url, windowId: 1 });
  assert.equal(w.log.some((l) => l.includes("/api/ext/saves")), false);
  assert.deepEqual(w.pageFetches, []);
  assert.equal(w.log.some((l) => l.startsWith("inject 7")), false, w.log.join("\n"));
  assert.ok(w.titles.some((t) => t.includes(access.OWN_PAGE)), w.titles.join("\n"));
});

test("B3: a normal external page still scans and stashes; the same host on another port is another origin", async () => {
  const w = await own({ tabs: [OWN_TAB, PAGE_TAB, { id: 11, url: "https://stash.example.test/other-app" }] });
  const r = await w.panel({ type: "scan", tabId: 8, cap: 60 });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.data.items.length, 1);
  assert.equal((await w.panel({ type: "scan", tabId: 11, cap: 60 })).ok, true, "exact origin, not host-wide");
  const s = await w.panel({ type: "save", tabId: 8, windowId: 1, documentId: "doc-1", items: [{ url: PNG_1PX, kind: "image", w: 400, h: 400, alt: "" }], pageUrl: PAGE_TAB.url, pageTitle: "" });
  assert.equal(s.ok, true, s.error);
  assert.equal(s.data[0].error, undefined, s.data[0].error);
});

test("B3: loopback is unchanged: a scan of the local app's page runs (its loopback files are refused by the media policy)", async () => {
  const w = await worker({ store: paired(LOOP), tabs: [{ id: 7, url: `${LOOP}/b/board-1` }], scanItems: [] });
  const r = await w.panel({ type: "scan", tabId: 7, cap: 60 });
  assert.equal(r.ok, true, r.error);
  assert.ok(w.log.includes("inject 7 scanPage"));
});

// --- BLOCK 4: the approval page is the fixed route on the bound origin; the start answer is checked first -------------

test("B4: the server's approveUrl path is ignored: the fixed /connect-extension opens on the validated origin", async () => {
  for (const approveUrl of ["javascript:alert(1)", "https://evil.example.test/x", "data:text/html,x", "/elsewhere"]) {
    const w = await worker({ perms: [REMOTE_PATTERN], api: (u) => (u.pathname === "/api/ext/pair/start" ? json({ pairId: "pr_1", userCode: "ABCD-EF23", approveUrl, expiresAt: "2027-01-01T00:00:00Z" }) : undefined) });
    assert.equal((await w.panel({ type: "pair", server: REMOTE })).ok, true, approveUrl);
    assert.deepEqual(w.log.filter((l) => l.startsWith("tab ")), [`tab ${REMOTE}/connect-extension`], approveUrl);
    assert.equal((w.store.pair as { origin?: string }).origin, REMOTE);
  }
});

test("B4: a malformed start answer leaves no pending pair, opens nothing and gives back the grant made for it", async () => {
  for (const body of [{ pairId: "pr_1", approveUrl: "x", expiresAt: "2027-01-01T00:00:00Z" }, { pairId: "pr_1", userCode: "ABCD-EF23", approveUrl: "x", expiresAt: "not a date" }, { pairId: "", userCode: "ABCD-EF23", approveUrl: "x", expiresAt: "2027-01-01T00:00:00Z" }]) {
    const w = await worker({ perms: [REMOTE_PATTERN], api: (u) => (u.pathname === "/api/ext/pair/start" ? json(body) : undefined) });
    const r = await w.panel({ type: "pair", server: REMOTE });
    assert.equal(r.ok, false, JSON.stringify(body));
    assert.equal(w.store.pair, undefined);
    assert.equal(w.store.serverUrl, undefined, "nothing written");
    assert.equal(w.log.some((l) => l.startsWith("tab ")), false);
    assert.equal(w.perms.has(REMOTE_PATTERN), false, "the grant for this attempt is given back");
  }
});

// --- WARN 1: no access to the server is named everywhere, and asked for again ------------------------------------------

test("W1: hover off takes the server's access; calls are refused in plain words, not sent; allowing it again works", async () => {
  const w = await worker({ store: paired(REMOTE, { hover: true }), perms: [REMOTE_PATTERN, ...HOVER_ORIGINS] });
  await w.fire("installed", {});
  assert.equal((await w.panel({ type: "setHover", on: false })).ok, true);
  assert.equal(w.perms.has(REMOTE_PATTERN), false, "real Chrome: https://*/* took the server's grant with it");
  const st = await w.panel({ type: "status" });
  assert.equal(st.data.noAccess, true);
  w.log.splice(0);
  for (const msg of [{ type: "boards" }, { type: "recent" }, { type: "createBoard", title: "x" }]) {
    const r = await w.panel(msg);
    assert.equal(r.error, "Saver has no access to stash.example.test:5690 in Chrome. Allow it to go on.", JSON.stringify(msg));
  }
  assert.equal(w.log.some((l) => /^(blocked )?(GET|POST) /.test(l)), false, w.log.join("\n"));
  w.perms.add(REMOTE_PATTERN); // the panel's Allow click
  const again = await w.panel({ type: "status" });
  assert.equal(again.data.noAccess, undefined);
  assert.equal((await w.panel({ type: "boards" })).ok, true);
});

test("W1: a pending https attempt without access is named, not polled; Cancel and Unpair still clean up locally", async () => {
  const w = await worker({ store: { pair: pending(REMOTE) } });
  const st = await w.panel({ type: "status" });
  assert.equal(st.data.noAccess, true);
  assert.equal(st.data.server, REMOTE);
  const poll = await w.panel({ type: "pollPair" });
  assert.equal(poll.ok, false);
  assert.equal(poll.error, "Saver has no access to stash.example.test:5690 in Chrome. Allow it again, or Cancel.");
  assert.equal(w.log.some((l) => /^(blocked )?(GET|POST) /.test(l)), false, w.log.join("\n"));
  assert.equal((await w.panel({ type: "cancelPair" })).ok, true);
  assert.equal(w.store.pair, undefined);
  const u = await worker({ store: paired(REMOTE) });
  const r = await u.panel({ type: "unpair" });
  assert.equal(r.ok, true);
  assert.equal(r.data.revoked, false);
  assert.equal(u.store.token, undefined);
});

test("W1: the panel loads no data while access is missing, offers Allow on a pending attempt, and the hover note warns", () => {
  const panel = src("src/panel/panel.ts");
  assert.match(panel, /if \(status\.paired && !status\.offline && !status\.noAccess\)/);
  assert.match(panel, /if \(status\.pairing && !status\.noAccess\) startPolling\(\)/);
  assert.match(panel, /s\.noAccess \? serverAccessRow\(s\.server\)/);
  assert.match(panel, /Turning it off also removes Saver's access to/);
});

// --- WARN 2: a grant made for a pairing is given back when that pairing ends without a credential ----------------------

test("W2: a failed start, a Cancel, a closed attempt and an expired one give the attempt's grant back", async () => {
  const fail = await worker({ perms: [REMOTE_PATTERN], api: (u) => (u.pathname === "/api/ext/pair/start" ? json({ error: "too many" }, 429) : undefined) });
  assert.equal((await fail.panel({ type: "pair", server: REMOTE })).ok, false);
  assert.equal(fail.perms.has(REMOTE_PATTERN), false, "failed start");
  const cancel = await worker({ store: { pair: pending(REMOTE) }, perms: [REMOTE_PATTERN] });
  const c = await cancel.panel({ type: "cancelPair" });
  assert.equal(c.data.released, "removed");
  assert.equal(cancel.perms.has(REMOTE_PATTERN), false, "cancel");
  const closed = await worker({ store: { pair: pending(REMOTE) }, perms: [REMOTE_PATTERN], api: (u) => (u.pathname === "/api/ext/pair/poll" ? json({ error: "closed" }, 410) : undefined) });
  assert.equal((await closed.panel({ type: "pollPair" })).data.state, "closed");
  assert.equal(closed.perms.has(REMOTE_PATTERN), false, "closed");
  const expired = await worker({ store: { pair: pending(REMOTE, { expiresAt: "2020-01-01T00:00:00Z" }) }, perms: [REMOTE_PATTERN] });
  const st = await expired.panel({ type: "status" });
  assert.equal(st.data.pairing, null);
  assert.equal(expired.store.pair, undefined);
  assert.equal(expired.perms.has(REMOTE_PATTERN), false, "expired with the panel closed");
});

test("W2: a grant still needed (hover holds every https page) is kept; a failed remove is reported, not swallowed", async () => {
  const kept = await worker({ store: { pair: pending(REMOTE) }, perms: [REMOTE_PATTERN, ...HOVER_ORIGINS] });
  assert.equal((await kept.panel({ type: "cancelPair" })).data.released, "kept");
  assert.equal(kept.perms.has(REMOTE_PATTERN), true);
  const failed = await worker({ store: { pair: pending(REMOTE) }, perms: [REMOTE_PATTERN], removeFails: true });
  assert.equal((await failed.panel({ type: "cancelPair" })).data.released, "failed");
  const unpair = await worker({ store: paired(REMOTE), perms: [REMOTE_PATTERN], removeFails: true });
  const u = await unpair.panel({ type: "unpair" });
  assert.equal(u.data.released, "failed");
  const start = await worker({ perms: [REMOTE_PATTERN], removeFails: true, api: (u2) => (u2.pathname === "/api/ext/pair/start" ? json({ error: "too many" }, 429) : undefined) });
  const s = await start.panel({ type: "pair", server: REMOTE });
  assert.match(s.error!, /Chrome did not give back Saver's access to stash\.example\.test:5690/);
  assert.equal(access.releaseFailed(REMOTE), "Chrome did not give back Saver's access to stash.example.test:5690. Remove it in Chrome's site settings.");
});

test("W2: the panel says when Chrome did not give a grant back", () => {
  const panel = src("src/panel/panel.ts");
  assert.match(panel, /released === "failed"/);
});

// --- WARN 3: one serial hover registration that keeps persisting and follows the bound server --------------------------

test("W3: an exclusion update keeps the script across sessions (Chrome turns it off when the field is left out)", async () => {
  const w = await worker({ store: { hover: true, pair: pending(REMOTE) }, perms: [REMOTE_PATTERN, ...HOVER_ORIGINS], api: (u) => (u.pathname === "/api/ext/pair/poll" ? json(tokenBody()) : undefined) });
  w.registered.push({ id: "stash-hover", matches: HOVER_ORIGINS, excludeMatches: ["https://old.example.test/*"], persistAcrossSessions: true });
  assert.equal((await w.panel({ type: "pollPair" })).data.state, "paired");
  assert.deepEqual(w.registered[0]!.excludeMatches, [REMOTE_PATTERN]);
  assert.equal(w.registered[0]!.persistAcrossSessions, true);
});

test("W3: a pairing that lands registers hover when it is wanted and missing (after an unpair took it away)", async () => {
  const w = await worker({ store: { hover: true, pair: pending(REMOTE) }, perms: [REMOTE_PATTERN, ...HOVER_ORIGINS], api: (u) => (u.pathname === "/api/ext/pair/poll" ? json(tokenBody()) : undefined) });
  assert.equal(w.registered.length, 0);
  assert.equal((await w.panel({ type: "pollPair" })).data.state, "paired");
  assert.equal(w.registered.length, 1);
  assert.deepEqual(w.registered[0]!.excludeMatches, [REMOTE_PATTERN]);
  assert.equal(w.registered[0]!.persistAcrossSessions, true);
});

test("W3: startup corrects a registered script whose exclusion is wrong; one registration runs at a time", async () => {
  const w = await worker({ store: paired(REMOTE, { hover: true }), perms: [REMOTE_PATTERN, ...HOVER_ORIGINS] });
  w.registered.splice(0, w.registered.length, { id: "stash-hover", matches: HOVER_ORIGINS, excludeMatches: ["https://old.example.test/*"], persistAcrossSessions: true });
  await w.fire("startup");
  assert.deepEqual(w.registered[0]!.excludeMatches, [REMOTE_PATTERN]);
  assert.equal(w.registered[0]!.persistAcrossSessions, true);
  // Two reconciles at once (startup and a permission event): one register, not two.
  const two = await worker({ store: paired(REMOTE, { hover: true }), perms: [REMOTE_PATTERN, ...HOVER_ORIGINS] });
  two.registered.splice(0);
  two.log.splice(0);
  await Promise.all([two.fire("startup"), two.fire("permRemoved", {})]);
  assert.equal(two.registered.length, 1, two.log.join("\n"));
});
