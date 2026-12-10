// Saver remote pair, fix batch 2: the regression tests for the verification of a5cf217
// (.tmp/verify-saver-remote-pair-sol.md). Each test names its item in the lead's fix batch 2. The worker runs from
// source with a fake chrome (test/remote-harness.ts). Messages are compared as text, so a test fails on its own
// assertion when the code under test is older.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as api from "../src/api.ts";
import { HOVER_ORIGINS } from "../src/hover-logic.ts";
import * as access from "../src/server-access.ts";
import { gate, json, LOOP, OTHER, OTHER_PATTERN, paired, REMOTE, REMOTE_PATTERN, tick, TOKEN, TOKEN_2, worker } from "./remote-harness.ts";

const PNG = (i: number) => `https://cdn.example.test/${i}.png`;
const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ url: PNG(i), kind: "image", w: 400, h: 400, alt: "" }));
const CHANGED = "Not stashed: the pairing changed while stashing.";
const UNSEEN = /^Saver cannot see this tab yet\. Click the Saver icon/;
const sends = (log: string[]) => log.filter((l) => l.includes("/api/ext/saves"));
const ENDED = "This browser's pairing ended (revoked or expired). Pair again.";

// --- Item 1: a batch row is sent only while the pairing it started with is still the stored one ----------------------

test("item 1: the pairing changes while a row is being prepared: that row is not sent, the batch stops, no board is stored", async () => {
  const held = gate();
  let first = true;
  const w = await worker({ store: paired(LOOP, { defaultBoardId: "b0" }), page: async () => (first ? ((first = false), await held.wait) : undefined) });
  const save = w.panel({ type: "save", tabId: 7, windowId: 1, documentId: "doc-1", items: rows(3), pageUrl: "https://page.example.test/", pageTitle: "", boardId: "b2" });
  await tick(20);
  assert.equal(w.pageFetches.length, 1, "row 0 is downloading");
  Object.assign(w.store, { token: TOKEN_2, tokenId: "t9" }); // re-paired during row 0's download
  held.open();
  const r = await save;
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(sends(w.log), [], "nothing was sent with either credential");
  assert.deepEqual(r.data.map((x: { error?: string }) => x.error), [CHANGED, CHANGED, CHANGED]);
  assert.equal(w.pageFetches.length, 1, "the rows after it are not prepared");
  assert.equal(w.store.defaultBoardId, "b0", "the board choice of the old pairing is not stored");
});

test("item 1: Unpair during a row's preparation: the row is not sent and the board choice is not written back", async () => {
  const held = gate();
  const w = await worker({ store: paired(LOOP, { defaultBoardId: "b0" }), page: () => held.wait });
  const save = w.panel({ type: "save", tabId: 7, windowId: 1, documentId: "doc-1", items: rows(2), pageUrl: "https://page.example.test/", pageTitle: "", boardId: "b2" });
  await tick(20);
  assert.equal((await w.panel({ type: "unpair" })).ok, true);
  held.open();
  const r = await save;
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(sends(w.log), []);
  assert.equal(r.data[0].error, CHANGED);
  assert.equal(w.store.defaultBoardId, undefined, "Unpair removed it; the batch does not put it back");
  assert.equal(w.store.token, undefined);
});

test("item 1 control: an unchanged pairing sends every row and stores the board", async () => {
  const w = await worker({ store: paired(LOOP) });
  const r = await w.panel({ type: "save", tabId: 7, windowId: 1, documentId: "doc-1", items: rows(2), pageUrl: "https://page.example.test/", pageTitle: "", boardId: "b2" });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(r.data.map((x: { error?: string }) => x.error), [undefined, undefined]);
  assert.equal(sends(w.log).length, 2);
  assert.equal(w.store.defaultBoardId, "b2");
});

// --- Item 2: on an https pairing, a tab whose address cannot be read is refused (fail closed) ------------------------

const HIDDEN = { id: 7, url: "", noScript: true };
const hidden = async (extra: object = {}) => worker({ store: paired(REMOTE, { defaultBoardId: "b1" }), perms: [REMOTE_PATTERN], tabs: [HIDDEN], scanItems: [{ url: PNG(1), kind: "image", w: 400, h: 400, alt: "" }], ...extra });
const injected = (log: string[], name: string) => log.some((l) => l === `inject 7 ${name}`);

test("item 2: Scan of a tab whose address Chrome hides and whose document cannot be asked: no scan runs; the panel asks for the icon click", async () => {
  const w = await hidden();
  const r = await w.panel({ type: "scan", tabId: 7, cap: 60 });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(r.data, { needsClick: true });
  assert.equal(injected(w.log, "scanPage"), false, w.log.join("\n"));
});

test("item 2: thumbnails (the worker-side byte path), Scan more, stash and captures of such a tab are refused in plain words", async () => {
  const w = await hidden();
  const thumb = await w.panel({ type: "thumb", tabId: 7, url: PNG(1), panel: "p", scanId: 1 });
  assert.equal(thumb.ok, false);
  assert.match(thumb.error!, UNSEEN);
  assert.deepEqual(w.pageFetches, [], "no byte was read for the thumbnail");
  const scroll = await w.panel({ type: "scrollStep", tabId: 7, documentId: "doc-1", step: "begin", y: 0 });
  assert.match(scroll.error!, UNSEEN);
  assert.equal(injected(w.log, "scrollStep"), false);
  const save = await w.panel({ type: "save", tabId: 7, windowId: 1, documentId: "doc-1", items: rows(1), pageUrl: "https://page.example.test/", pageTitle: "" });
  assert.match(save.error!, UNSEEN);
  for (const kind of ["visible", "full", "region"]) {
    const cap = await w.panel({ type: "capture", tabId: 7, kind, boardId: "b1" });
    assert.match(cap.error!, UNSEEN, kind);
  }
  assert.equal(w.log.includes("captureVisibleTab"), false);
  assert.deepEqual(sends(w.log), []);
});

test("item 2: the context menu with no readable page address and no readable document does nothing and says why", async () => {
  const w = await hidden();
  await w.fire("menu", { menuItemId: "save-image", srcUrl: PNG(1), frameId: 0 }, { id: 7, title: "Page" });
  await w.fire("menu", { menuItemId: "save-link", linkUrl: "https://page.example.test/x" }, { id: 7, title: "Page" });
  assert.deepEqual(sends(w.log), []);
  assert.deepEqual(w.pageFetches, []);
  assert.ok(w.titles.some((t) => UNSEEN.test(t.replace(/^Stash House Saver: /, ""))), w.titles.join("\n"));
});

test("item 2: the menu still works when Chrome gives the page address in the click (an ordinary site, tab address hidden)", async () => {
  const w = await hidden();
  await w.fire("menu", { menuItemId: "save-link", pageUrl: "https://page.example.test/", linkUrl: "https://page.example.test/x" }, { id: 7, title: "Page" });
  assert.equal(sends(w.log).length, 1, w.log.join("\n"));
});

test("item 2: a hover message whose frame address Chrome does not give is refused on an https pairing", async () => {
  const w = await worker({ store: paired(REMOTE, { hover: true }), perms: [REMOTE_PATTERN, ...HOVER_ORIGINS] });
  const r = await w.content({ type: "hover-save", kind: "image", url: PNG(1), alt: "", w: 400, h: 400 }, "https://page.example.test/", null);
  assert.equal(r.ok, false);
  assert.match(r.error!, UNSEEN);
  assert.deepEqual(sends(w.log), []);
  assert.deepEqual(w.pageFetches, []);
});

test("item 2 control: a hidden tab address whose document answers is still checked and admitted (activeTab flow)", async () => {
  const w = await worker({ store: paired(REMOTE), perms: [REMOTE_PATTERN], tabs: [{ id: 7, url: "", docUrl: "https://page.example.test/" }], scanItems: [] });
  const r = await w.panel({ type: "scan", tabId: 7, cap: 60 });
  assert.equal(r.ok, true, r.error);
  assert.ok(injected(w.log, "scanPage"));
});

test("item 2 control: loopback is unchanged: a hidden, unreadable tab still goes to the scan (which asks for the click)", async () => {
  const w = await worker({ store: paired(LOOP), tabs: [{ id: 7, url: "", noScript: true }], scanItems: [] });
  const r = await w.panel({ type: "scan", tabId: 7, cap: 60 });
  assert.deepEqual(r.data, { needsClick: true });
  assert.ok(injected(w.log, "scanPage"), "the scan itself was tried, as before");
  assert.equal(injected(w.log, "docAddress"), false, "loopback asks for no address");
});

// --- Item 3: a 401 for a credential that is no longer the stored one answers with a fresh status ----------------------

/** A server that answers /me with 401 for the first credential only, held until the test opens it. */
const old401 = (held: { wait: Promise<void> }) => async (u: URL, init: RequestInit) => {
  if (u.pathname !== "/api/ext/me") return undefined;
  if ((init.headers as Headers).get("authorization") !== `Bearer ${TOKEN}`) return undefined;
  await held.wait;
  return json({ error: "unauthorized" }, 401);
};

test("item 3: a newer credential for another server landed during the check: the reply describes that one", async () => {
  const held = gate();
  const w = await worker({ store: paired(REMOTE), perms: [REMOTE_PATTERN, OTHER_PATTERN], api: old401(held) });
  const status = w.panel({ type: "status" });
  await tick();
  Object.assign(w.store, { token: TOKEN_2, tokenId: "t2", tokenOrigin: OTHER, serverUrl: OTHER, expiresAt: "2027-02-02T00:00:00Z" });
  held.open();
  const r = await status;
  assert.equal(r.ok, true, r.error);
  assert.equal(r.data.paired, true);
  assert.equal(r.data.server, OTHER, "the server of the stored credential, not the one checked");
  assert.equal(r.data.note, undefined);
  assert.equal(w.store.token, TOKEN_2);
});

test("item 3: Unpair finished during the check: the reply says not paired", async () => {
  const held = gate();
  const w = await worker({ store: paired(REMOTE), perms: [REMOTE_PATTERN], api: old401(held) });
  const status = w.panel({ type: "status" });
  await tick();
  for (const k of ["token", "tokenId", "tokenOrigin", "expiresAt"]) delete w.store[k];
  held.open();
  const r = await status;
  assert.equal(r.ok, true, r.error);
  assert.equal(r.data.paired, false);
});

test("item 3: the same token id bound to another origin is another pairing: it is kept and described", async () => {
  const held = gate();
  const w = await worker({ store: paired(REMOTE), perms: [REMOTE_PATTERN, OTHER_PATTERN], api: old401(held) });
  const status = w.panel({ type: "status" });
  await tick();
  Object.assign(w.store, { token: TOKEN_2, tokenOrigin: OTHER, serverUrl: OTHER }); // tokenId stays "t1"
  held.open();
  const r = await status;
  assert.equal(w.store.token, TOKEN_2, "the newer credential stays");
  assert.equal(r.data.paired, true);
  assert.equal(r.data.server, OTHER);
});

// --- Item 4: a 401 on status forgets the pairing the way Unpair does --------------------------------------------------

const ended = (u: URL) => (u.pathname === "/api/ext/me" ? json({ error: "unauthorized" }, 401) : undefined);

test("item 4: a 401 on status gives back the server's host access and still names the server to pair again", async () => {
  const w = await worker({ store: paired(REMOTE, { defaultBoardId: "b1" }), perms: [REMOTE_PATTERN], api: ended });
  const r = await w.panel({ type: "status" });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.data.paired, false);
  assert.equal(r.data.note, ENDED);
  assert.equal(r.data.server, REMOTE, "the pair view shows the server that ended");
  assert.equal(w.perms.has(REMOTE_PATTERN), false, "the grant is given back");
  assert.equal(w.store.token, undefined);
  assert.equal(w.store.defaultBoardId, undefined, "as Unpair: the board choice goes with the pairing");
  assert.equal(r.data.defaultBoardId, null, "the reply is read after the cleanup");
});

test("item 4: with hover on, the grant is kept for hover and the hover registration is reconciled (removed: no pairing)", async () => {
  const w = await worker({ store: paired(REMOTE, { hover: true }), perms: [REMOTE_PATTERN, ...HOVER_ORIGINS], api: ended });
  assert.equal(w.registered.length, 1, "hover is registered while paired");
  const r = await w.panel({ type: "status" });
  assert.equal(r.data.paired, false);
  assert.equal(w.perms.has(REMOTE_PATTERN), true, "hover still holds every https page");
  assert.equal(w.registered.length, 0, "no pairing: the hover script is unregistered");
  assert.equal(r.data.hover, false);
});

// --- Item 5 (worker side): a reply that failed for lack of Chrome access to the server says so ------------------------

test("item 5: a data read or a poll without Chrome access to the server is marked, so the panel can refresh", async () => {
  const w = await worker({ store: paired(REMOTE) });
  const b = await w.panel({ type: "boards" });
  assert.equal(b.ok, false);
  assert.equal(b.noServerAccess, true);
  const p = await worker({ store: { pair: { pairId: "pr_1", verifier: "v".repeat(43), userCode: "ABCD-EF23", expiresAt: "2027-01-01T00:00:00Z", origin: REMOTE } } });
  const poll = await p.panel({ type: "pollPair" });
  assert.equal(poll.ok, false);
  assert.equal(poll.noServerAccess, true);
  // A media site that refuses is not a server access loss.
  const m = await worker({ store: paired(LOOP), api: (u) => (u.pathname === "/api/ext/boards" ? json({ error: "nope" }, 500) : undefined) });
  assert.equal((await m.panel({ type: "boards" })).noServerAccess, undefined);
});

// --- Item 6: localhost names over https are refused like IP literals --------------------------------------------------

test("item 6: https://localhost and https://*.localhost are refused in plain words; http loopback and look-alike names are not", () => {
  for (const raw of ["https://localhost", "https://localhost:5690", "https://app.localhost", "https://a.b.localhost:8443", "https://LOCALHOST"]) {
    const c = api.checkServer(raw);
    assert.ok("error" in c, raw);
    assert.match((c as { error: string }).error, /not localhost/, raw);
  }
  assert.deepEqual(api.checkServer("http://localhost:5340"), { origin: "http://localhost:5340" });
  assert.deepEqual(api.checkServer("http://127.0.0.1:5340"), { origin: "http://127.0.0.1:5340" });
  assert.deepEqual(api.checkServer("https://localhost.example.test"), { origin: "https://localhost.example.test" });
  assert.deepEqual(api.checkServer("https://mylocalhost.example.test"), { origin: "https://mylocalhost.example.test" });
});

test("item 6: the Pair click asks Chrome for nothing for https://localhost", async () => {
  let asked = 0;
  await assert.rejects(
    access.pairClick("https://localhost:5690", { request: async () => (asked++, true), pair: async () => ({}) }),
    /not localhost/,
  );
  assert.equal(asked, 0);
});
