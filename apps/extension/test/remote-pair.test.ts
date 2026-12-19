import assert from "node:assert/strict";
import { test } from "node:test";
import * as api from "../src/api.ts";
import { HOVER_ORIGINS } from "../src/hover-logic.ts";
import { MEDIA_THUMB_MAX_BYTES } from "../src/media.ts";
import { fillCache } from "../src/panel/cache.ts";
import * as access from "../src/server-access.ts";
import {
  gate, json, LOOP, mountPanel, OTHER, OTHER_PATTERN, paired, pairedOld, pending, PNG,
  REMOTE, REMOTE_PATTERN, settle, src, tick, TOKEN, TOKEN_2, tokenBody, worker,
} from "./helpers.ts";

const LOOP_2 = "http://localhost:5341";
const PNG_URL = "https://cdn.example.test/a.png";
const calls = (log: string[]) => log.filter((l) => /^(GET|POST) /.test(l));
const sends = (log: string[]) => log.filter((l) => l.includes("/api/ext/saves"));
const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ url: `https://cdn.example.test/${i}.png`, kind: "image", w: 400, h: 400, alt: "" }));
const CHANGED = "Not stashed: the pairing changed while stashing.";
const UNSEEN = /^Saver cannot see this tab yet\. Click the Saver icon/;
const ENDED = "This browser's pairing ended (revoked or expired). Pair again.";

// --- Pure server-access & checkServer rules ---
test("server-access: pattern, pairClick, releaseServer, onPairedServer, and checkServer host validation", async () => {
  assert.equal(access.serverPattern(REMOTE), REMOTE_PATTERN);
  assert.equal(access.serverPattern("https://stash.example.test"), REMOTE_PATTERN);
  assert.equal(access.serverPattern(LOOP), null);
  assert.equal(access.serverPattern("http://localhost:5340"), null);

  const log: string[] = [];
  const done = access.pairClick(`${REMOTE}/x`, { request: async (o) => (log.push(`req ${o}`), true), pair: async (s) => void log.push(`pair ${s}`) });
  assert.deepEqual(log, [`req ${REMOTE_PATTERN}`]);
  await done;
  assert.deepEqual(log, [`req ${REMOTE_PATTERN}`, `pair ${REMOTE}`]);

  const sent: string[] = [];
  await assert.rejects(access.pairClick(REMOTE, { request: async () => false, pair: async (s) => void sent.push(s) }), (e: Error) => e.message === "Chrome did not allow Saver to reach stash.example.test:5690. Pairing did not start.");
  assert.deepEqual(sent, []);

  const asked: string[][] = [];
  const deps = { request: async (o: string[]) => (asked.push(o), true), pair: async (s: string) => void sent.push(s) };
  await access.pairClick("http://127.0.0.1:5340", deps);
  await access.pairClick("http://localhost:5341/", deps);
  for (const bad of ["http://stash.example.test", "https://u:p@stash.example.test", "ftp://stash.example.test", "https://*", "https://192.0.2.1", "https://localhost:5690"]) {
    await assert.rejects(access.pairClick(bad, deps));
  }
  assert.deepEqual(asked, []);
  assert.deepEqual(sent, ["http://127.0.0.1:5340", "http://localhost:5341"]);

  for (const bad of ["https://*", "https://*.example.test", "https://%2a.example.test", "https://ex_ample.test", "https://a..b", "https://-a.test", "https://192.0.2.1", "https://3221225985", "https://0x7f.1", "https://[2001:db8::1]:8443", "https://stash.example.test.", "https://stash.example.test:0"]) {
    assert.equal(api.normalServerUrl(bad), null, bad);
    assert.ok("error" in api.checkServer(bad), bad);
  }
  const why = (raw: string) => (api.checkServer(raw) as { error: string }).error;
  assert.match(why("https://192.0.2.1:8443"), /not an IP address/);
  assert.match(why("https://[2001:db8::1]"), /not an IP address/);
  assert.match(why("https://stash.example.test."), /Remove the dot/);
  assert.match(why("https://stash.example.test:0"), /1 to 65535/);
  assert.equal(why("https://*.example.test"), access.BAD_SERVER);
  for (const raw of ["https://localhost", "https://localhost:5690", "https://app.localhost", "https://a.b.localhost:8443", "https://LOCALHOST"]) {
    assert.match(why(raw), /not localhost/, raw);
  }
  for (const [raw, want] of [
    ["https://Stash.Example.Test:443/x?y#z", "https://stash.example.test"], ["https://stash.example.test:8443", "https://stash.example.test:8443"],
    ["https://bücher.example.test", "https://xn--bcher-kva.example.test"], ["https://stash", "https://stash"],
    ["http://127.1:5356", "http://127.0.0.1:5356"], ["http://localhost:5341/x", "http://localhost:5341"],
    ["https://localhost.example.test", "https://localhost.example.test"], ["https://mylocalhost.example.test", "https://mylocalhost.example.test"],
  ] as const) assert.equal(api.normalServerUrl(raw), want, raw);

  const rel = async (old: string | undefined, next: string | null, held: string[]) => {
    const removed: string[] = [];
    const out = await access.releaseServer(old, next, { contains: async (o) => o.every((x) => held.includes(x)), remove: async (o) => (removed.push(...o), true) });
    return { out, removed };
  };
  assert.deepEqual(await rel(REMOTE, null, [REMOTE_PATTERN]), { out: "removed", removed: [REMOTE_PATTERN] });
  assert.deepEqual(await rel(REMOTE, OTHER, [REMOTE_PATTERN]), { out: "removed", removed: [REMOTE_PATTERN] });
  assert.deepEqual(await rel(REMOTE, LOOP, [REMOTE_PATTERN]), { out: "removed", removed: [REMOTE_PATTERN] });
  assert.deepEqual(await rel(REMOTE, "https://stash.example.test:443", [REMOTE_PATTERN]), { out: "kept", removed: [] });
  assert.deepEqual(await rel(REMOTE, null, [REMOTE_PATTERN, ...HOVER_ORIGINS]), { out: "kept", removed: [] });
  assert.deepEqual(await rel(REMOTE, null, []), { out: "none", removed: [] });
  assert.deepEqual(await rel(LOOP, null, []), { out: "none", removed: [] });
  assert.deepEqual(await rel(undefined, REMOTE, []), { out: "none", removed: [] });

  assert.equal(access.onPairedServer(`${REMOTE}/media/store/a.png`, REMOTE), true);
  assert.equal(access.onPairedServer("https://stash.example.test/media/x.png", REMOTE), false);
  assert.equal(access.onPairedServer("https://cdn.example.test/a.png", REMOTE), false);
  assert.equal(access.onPairedServer(`${LOOP}/media/x.png`, LOOP), false);
  assert.equal(access.onPairedServer("not a url", REMOTE), false);

  for (const f of ["src/api.ts", "src/server-access.ts", "src/sw.ts", "src/panel/panel.ts"]) assert.doesNotMatch(src(f), /ts\.net|tailscale|tailnet/i, f);
  assert.match(src("src/panel/panel.ts"), /Chrome's permission covers the whole host/);
  assert.match(src("src/panel/panel.ts"), /Turning it off also removes Saver's access to/);
});

// --- Bundled worker: pairing, unpair, origin binding, approval route, grant release ---
test("worker pair lifecycle: permissions, loopback, unpair revoke-before-release, server switch, and fixed /connect-extension", async () => {
  const noPerm = await worker();
  assert.equal((await noPerm.panel({ type: "pair", server: REMOTE })).ok, false);
  assert.deepEqual(calls(noPerm.log), []);
  assert.equal(noPerm.store.pair, undefined);

  const okHttps = await worker({ perms: [REMOTE_PATTERN] });
  assert.equal((await okHttps.panel({ type: "pair", server: REMOTE })).ok, true);
  assert.deepEqual(okHttps.log, [`contains ${REMOTE_PATTERN}`, `POST ${REMOTE}/api/ext/pair/start`, `tab ${REMOTE}/connect-extension`]);

  const okLoop = await worker();
  assert.equal((await okLoop.panel({ type: "pair", server: LOOP })).ok, true);
  assert.deepEqual(okLoop.log, [`POST ${LOOP}/api/ext/pair/start`, `tab ${LOOP}/connect-extension`]);

  const unp = await worker({ store: paired(REMOTE), perms: [REMOTE_PATTERN] });
  const ur = await unp.panel({ type: "unpair" });
  assert.equal(ur.ok && ur.data.revoked, true);
  assert.ok(unp.log.indexOf(`remove ${REMOTE_PATTERN}`) > unp.log.findIndex((l) => l.startsWith(`POST ${REMOTE}/api/ext/me/revoke`)));
  assert.equal(unp.perms.has(REMOTE_PATTERN), false);

  const hoverKeep = await worker({ store: paired(REMOTE), perms: [REMOTE_PATTERN, ...HOVER_ORIGINS] });
  assert.equal((await hoverKeep.panel({ type: "unpair" })).ok, true);
  assert.equal(hoverKeep.log.some((l) => l.startsWith("remove")), false);
  const loopUnp = await worker({ store: paired(LOOP) });
  assert.equal((await loopUnp.panel({ type: "unpair" })).ok, true);
  assert.equal(loopUnp.log.some((l) => l.startsWith("remove")), false);

  const sw1 = await worker({ store: { serverUrl: REMOTE }, perms: [REMOTE_PATTERN, OTHER_PATTERN] });
  assert.equal((await sw1.panel({ type: "pair", server: OTHER })).ok, true);
  assert.ok(sw1.log.indexOf(`remove ${REMOTE_PATTERN}`) > sw1.log.indexOf(`POST ${OTHER}/api/ext/pair/start`));
  const swSame = await worker({ store: { serverUrl: REMOTE }, perms: [REMOTE_PATTERN] });
  assert.equal((await swSame.panel({ type: "pair", server: "https://stash.example.test" })).ok, true);
  assert.equal(swSame.log.some((l) => l.startsWith("remove")), false);
  const swBack = await worker({ store: { serverUrl: REMOTE }, perms: [REMOTE_PATTERN] });
  assert.equal((await swBack.panel({ type: "pair", server: LOOP })).ok, true);
  assert.equal(swBack.perms.has(REMOTE_PATTERN), false);

  for (const approveUrl of ["javascript:alert(1)", "https://evil.example.test/x", "data:text/html,x", "/elsewhere"]) {
    const w = await worker({ perms: [REMOTE_PATTERN], api: (u) => (u.pathname === "/api/ext/pair/start" ? json({ pairId: "pr_1", userCode: "ABCD-EF23", approveUrl, expiresAt: "2027-01-01T00:00:00Z" }) : undefined) });
    assert.equal((await w.panel({ type: "pair", server: REMOTE })).ok, true);
    assert.deepEqual(w.log.filter((l) => l.startsWith("tab ")), [`tab ${REMOTE}/connect-extension`]);
  }
  for (const body of [{ pairId: "pr_1", approveUrl: "x", expiresAt: "2027-01-01T00:00:00Z" }, { pairId: "pr_1", userCode: "ABCD-EF23", approveUrl: "x", expiresAt: "not a date" }, { pairId: "", userCode: "ABCD-EF23", approveUrl: "x", expiresAt: "2027-01-01T00:00:00Z" }]) {
    const w = await worker({ perms: [REMOTE_PATTERN], api: (u) => (u.pathname === "/api/ext/pair/start" ? json(body) : undefined) });
    assert.equal((await w.panel({ type: "pair", server: REMOTE })).ok, false);
    assert.equal(w.store.pair, undefined);
    assert.equal(w.store.serverUrl, undefined);
    assert.equal(w.perms.has(REMOTE_PATTERN), false);
  }
});

test("worker origin binding & races: unpair-first, bound origin, legacy upgrade, cancel/unpair races, and 401 handling", async () => {
  const already = await worker({ store: paired(REMOTE), perms: [REMOTE_PATTERN, OTHER_PATTERN] });
  const r = await already.panel({ type: "pair", server: OTHER });
  assert.equal(r.ok, false);
  assert.match(r.error!, /Unpair first/);
  assert.deepEqual(calls(already.log), []);
  assert.deepEqual([already.perms.has(OTHER_PATTERN), already.perms.has(REMOTE_PATTERN)], [false, true]);

  const boundW = await worker({ store: paired(LOOP, { serverUrl: REMOTE }), perms: [REMOTE_PATTERN] });
  assert.equal((await boundW.panel({ type: "boards" })).ok, true);
  assert.equal((await boundW.panel({ type: "status" })).data.server, LOOP);
  assert.equal((await boundW.panel({ type: "unpair" })).ok, true);
  assert.deepEqual(calls(boundW.log), [`GET ${LOOP}/api/ext/boards as aaa`, `GET ${LOOP}/api/ext/me as aaa`, `POST ${LOOP}/api/ext/me/revoke as aaa`]);

  const badOrig = await worker({ store: paired("https://*", { serverUrl: "https://*" }), perms: ["https://*/*"] });
  assert.match((await badOrig.panel({ type: "boards" })).error!, /Pair again/);
  assert.deepEqual(calls(badOrig.log), []);

  const pollW = await worker({ store: { serverUrl: OTHER, pair: pending(REMOTE) }, perms: [REMOTE_PATTERN, OTHER_PATTERN], api: (u) => (u.pathname === "/api/ext/pair/poll" ? json(tokenBody()) : undefined) });
  assert.equal((await pollW.panel({ type: "pollPair" })).data.state, "paired");
  assert.deepEqual([pollW.store.tokenOrigin, pollW.store.token], [REMOTE, TOKEN_2]);
  const cancelW = await worker({ store: { serverUrl: OTHER, pair: pending(REMOTE) }, perms: [REMOTE_PATTERN, OTHER_PATTERN] });
  assert.equal((await cancelW.panel({ type: "cancelPair" })).ok, true);
  assert.deepEqual(calls(cancelW.log), [`POST ${REMOTE}/api/ext/pair/cancel`]);

  // Cancel and Unpair racing an in-flight poll
  for (const op of ["cancelPair", "unpair"] as const) {
    const held = gate();
    const w = await worker({ store: { serverUrl: OTHER, pair: pending(REMOTE) }, perms: [REMOTE_PATTERN, OTHER_PATTERN], api: async (u) => (u.pathname === "/api/ext/pair/poll" ? (await held.wait, json(tokenBody())) : undefined) });
    const p = w.panel({ type: "pollPair" }); await tick();
    const act = w.panel({ type: op }); await tick();
    held.open();
    await p; assert.equal((await act).ok, true);
    assert.ok(w.log.includes(`POST ${REMOTE}/api/ext/me/revoke as bbb`), op);
    assert.equal(w.store.token, undefined);
  }

  // Legacy credential upgrade without tokenOrigin / pair.origin
  const oldW = await worker({ store: pairedOld(LOOP_2) });
  assert.equal((await oldW.panel({ type: "status" })).data.server, LOOP_2);
  assert.equal((await oldW.panel({ type: "boards" })).ok, true);
  assert.equal(oldW.store.tokenOrigin, LOOP_2);
  assert.match((await oldW.panel({ type: "pair", server: LOOP })).error!, /Unpair first/);
  const defW = await worker({ store: pairedOld(undefined) });
  assert.equal((await defW.panel({ type: "boards" })).ok, true);
  assert.deepEqual(calls(defW.log), [`GET ${LOOP}/api/ext/boards as aaa`]);
  const { origin: _o, ...oldPair } = pending(LOOP_2);
  const oldP = await worker({ store: { serverUrl: LOOP_2, pair: oldPair }, api: (u) => (u.pathname === "/api/ext/pair/poll" ? json(tokenBody()) : undefined) });
  assert.equal((await oldP.panel({ type: "pollPair" })).data.state, "paired");
  assert.equal(oldP.store.tokenOrigin, LOOP_2);

  // Batch stops when pairing changes mid-batch or mid-download
  const held1 = gate();
  let first = true;
  const bW = await worker({ store: paired(LOOP, { defaultBoardId: "b0" }), page: async () => (first ? ((first = false), await held1.wait) : undefined) });
  const save1 = bW.panel({ type: "save", tabId: 7, windowId: 1, documentId: "doc-1", items: rows(3), pageUrl: "https://page.example.test/", pageTitle: "", boardId: "b2" });
  await tick(20);
  Object.assign(bW.store, { token: TOKEN_2, tokenId: "t9" });
  held1.open();
  const r1 = await save1;
  assert.deepEqual(sends(bW.log), []);
  assert.deepEqual(r1.data.map((x: { error?: string }) => x.error), [CHANGED, CHANGED, CHANGED]);
  assert.equal(bW.store.defaultBoardId, "b0");

  const held2 = gate();
  const uW = await worker({ store: paired(LOOP, { defaultBoardId: "b0" }), page: () => held2.wait });
  const save2 = uW.panel({ type: "save", tabId: 7, windowId: 1, documentId: "doc-1", items: rows(2), pageUrl: "https://page.example.test/", pageTitle: "", boardId: "b2" });
  await tick(20);
  assert.equal((await uW.panel({ type: "unpair" })).ok, true);
  held2.open();
  assert.equal((await save2).data[0].error, CHANGED);
  assert.equal(uW.store.defaultBoardId, undefined);

  const okBatch = await worker({ store: paired(LOOP) });
  assert.equal((await okBatch.panel({ type: "save", tabId: 7, windowId: 1, documentId: "doc-1", items: rows(2), pageUrl: "https://page.example.test/", pageTitle: "", boardId: "b2" })).data.every((x: any) => !x.error), true);
  assert.equal(okBatch.store.defaultBoardId, "b2");

  // 401 on status: cleans up matching pairing, leaves newer pairing untouched
  const old401 = (h: { wait: Promise<void> }) => async (u: URL, init: RequestInit) => u.pathname === "/api/ext/me" && (init.headers as Headers).get("authorization") === `Bearer ${TOKEN}` ? (await h.wait, json({ error: "unauthorized" }, 401)) : undefined;
  for (const mutate of [
    (s: Record<string, unknown>) => Object.assign(s, { token: TOKEN_2, tokenId: "t2", tokenOrigin: OTHER, serverUrl: OTHER }),
    (s: Record<string, unknown>) => Object.assign(s, { token: TOKEN_2, tokenOrigin: OTHER, serverUrl: OTHER }),
  ]) {
    const h = gate();
    const w = await worker({ store: paired(REMOTE), perms: [REMOTE_PATTERN, OTHER_PATTERN], api: old401(h) });
    const st = w.panel({ type: "status" }); await tick(); mutate(w.store); h.open();
    const res = await st;
    assert.deepEqual([res.data.paired, res.data.server, res.data.note, w.store.token], [true, OTHER, undefined, TOKEN_2]);
  }
  const hUnp = gate();
  const wUnp = await worker({ store: paired(REMOTE), perms: [REMOTE_PATTERN], api: old401(hUnp) });
  const stUnp = wUnp.panel({ type: "status" }); await tick();
  for (const k of ["token", "tokenId", "tokenOrigin", "expiresAt"]) delete wUnp.store[k];
  hUnp.open();
  assert.equal((await stUnp).data.paired, false);

  const ended = (u: URL) => (u.pathname === "/api/ext/me" ? json({ error: "unauthorized" }, 401) : undefined);
  const w401 = await worker({ store: paired(REMOTE, { defaultBoardId: "b1" }), perms: [REMOTE_PATTERN], api: ended });
  const r401 = await w401.panel({ type: "status" });
  assert.deepEqual([r401.data.paired, r401.data.note, r401.data.server, r401.data.defaultBoardId, w401.perms.has(REMOTE_PATTERN)], [false, ENDED, REMOTE, null, false]);
  const w401h = await worker({ store: paired(REMOTE, { hover: true }), perms: [REMOTE_PATTERN, ...HOVER_ORIGINS], api: ended });
  assert.equal((await w401h.panel({ type: "status" })).data.hover, false);
  assert.deepEqual([w401h.perms.has(REMOTE_PATTERN), w401h.registered.length], [true, 0]);
});

// --- Own-page refusal, hidden-tab fail-closed, missing access, hover exclusion, recentThumb ---
test("worker own-page, fail-closed hidden tabs, access loss, grant release, hover exclusion, and recentThumb", async () => {
  const OWN_TAB = { id: 7, url: `${REMOTE}/b/board-1` }, PAGE_TAB = { id: 8, url: "https://page.example.test/" };
  const own = (extra: object = {}) => worker({ store: paired(REMOTE, { defaultBoardId: "b1" }), perms: [REMOTE_PATTERN], tabs: [OWN_TAB, PAGE_TAB], scanItems: [{ url: PNG_URL, kind: "image", w: 400, h: 400, alt: "" }], ...extra });

  const w = await own();
  assert.equal((await w.panel({ type: "scan", tabId: 7, cap: 60 })).error, access.OWN_PAGE);
  assert.equal((await w.panel({ type: "save", tabId: 7, windowId: 1, documentId: "doc-1", items: [{ url: PNG_URL, kind: "image", w: 400, h: 400, alt: "" }], pageUrl: OWN_TAB.url, pageTitle: "" })).error, access.OWN_PAGE);
  assert.equal((await w.panel({ type: "thumb", tabId: 7, url: PNG_URL, panel: "p", scanId: 1 })).error, access.OWN_PAGE);
  assert.equal((await w.panel({ type: "scrollStep", tabId: 7, documentId: "doc-1", step: "begin", y: 0 })).error, access.OWN_PAGE);
  for (const kind of ["visible", "full", "region"]) assert.equal((await w.panel({ type: "capture", tabId: 7, kind, boardId: "b1" })).error, access.OWN_PAGE);
  await w.fire("menu", { menuItemId: "save-link", pageUrl: OWN_TAB.url }, { id: 7, url: OWN_TAB.url, title: "Board" });
  await w.fire("command", "capture-region", { id: 7, url: OWN_TAB.url, windowId: 1 });
  assert.equal(w.log.some((l) => l.startsWith("inject 7") || l.includes("/api/ext/saves")), false);
  assert.ok(w.titles.some((t) => t.includes(access.OWN_PAGE)));

  // Hidden tab URL resolved via docAddress -> own page refused, normal page admitted, unreadable fails closed
  assert.equal((await (await own({ tabs: [{ id: 7, url: "", docUrl: OWN_TAB.url }] })).panel({ type: "scan", tabId: 7, cap: 60 })).error, access.OWN_PAGE);
  assert.equal((await (await own({ tabs: [{ id: 7, url: "", docUrl: PAGE_TAB.url }] })).panel({ type: "scan", tabId: 7, cap: 60 })).ok, true);
  const wExt = await own({ tabs: [OWN_TAB, PAGE_TAB, { id: 11, url: "https://stash.example.test/other" }] });
  assert.equal((await wExt.panel({ type: "scan", tabId: 8, cap: 60 })).ok, true);
  assert.equal((await wExt.panel({ type: "scan", tabId: 11, cap: 60 })).ok, true);
  assert.equal((await (await worker({ store: paired(LOOP), tabs: [{ id: 7, url: `${LOOP}/b/1` }], scanItems: [] })).panel({ type: "scan", tabId: 7, cap: 60 })).ok, true);

  const hid = await own({ tabs: [{ id: 7, url: "", noScript: true }] });
  assert.deepEqual((await hid.panel({ type: "scan", tabId: 7, cap: 60 })).data, { needsClick: true });
  assert.match((await hid.panel({ type: "thumb", tabId: 7, url: PNG_URL, panel: "p", scanId: 1 })).error!, UNSEEN);
  assert.match((await hid.panel({ type: "scrollStep", tabId: 7, documentId: "doc-1", step: "begin", y: 0 })).error!, UNSEEN);
  assert.match((await hid.panel({ type: "save", tabId: 7, windowId: 1, documentId: "doc-1", items: rows(1), pageUrl: PAGE_TAB.url, pageTitle: "" })).error!, UNSEEN);
  for (const kind of ["visible", "full", "region"]) assert.match((await hid.panel({ type: "capture", tabId: 7, kind, boardId: "b1" })).error!, UNSEEN);
  await hid.fire("menu", { menuItemId: "save-image", srcUrl: PNG_URL, frameId: 0 }, { id: 7, title: "Page" });
  assert.deepEqual(sends(hid.log), []);
  await hid.fire("menu", { menuItemId: "save-link", pageUrl: PAGE_TAB.url, linkUrl: `${PAGE_TAB.url}x` }, { id: 7, title: "Page" });
  assert.equal(sends(hid.log).length, 1);
  const wLoopHid = await worker({ store: paired(LOOP), tabs: [{ id: 7, url: "", noScript: true }], scanItems: [] });
  assert.deepEqual((await wLoopHid.panel({ type: "scan", tabId: 7, cap: 60 })).data, { needsClick: true });
  assert.equal(wLoopHid.log.includes("inject 7 scanPage"), true);

  // Hover exclusion, own-file refusal, missing sender.url refusal, serial reconcile & persistAcrossSessions
  const wh = await worker({ store: paired(REMOTE, { hover: false, defaultBoardId: "b1" }), perms: [REMOTE_PATTERN, ...HOVER_ORIGINS], tabs: [{ id: 9, url: OWN_TAB.url }, { id: 10, url: PAGE_TAB.url }] });
  assert.equal((await wh.panel({ type: "setHover", on: true })).ok, true);
  assert.deepEqual(wh.registered[0]?.excludeMatches, [REMOTE_PATTERN]);
  assert.deepEqual([wh.log.includes("inject 9 file"), wh.log.includes("inject 10 file")], [false, true]);
  assert.equal((await wh.content({ type: "hover-save", kind: "image", url: `${REMOTE}/media/store/a.png`, alt: "", w: 400, h: 400 }, OWN_TAB.url)).error, access.OWN_PAGE);
  assert.match((await wh.content({ type: "hover-save", kind: "image", url: PNG_URL, alt: "", w: 400, h: 400 }, PAGE_TAB.url, null)).error!, UNSEEN);
  assert.match((await wh.panel({ type: "save", tabId: 7, windowId: 1, documentId: "doc-1", items: [{ url: `${REMOTE}/media/store/a.png`, kind: "image", w: 400, h: 400, alt: "" }], pageUrl: PAGE_TAB.url, pageTitle: "", boardId: "b1" })).data[0].error, /your own Stash House/);
  assert.equal((await wh.panel({ type: "setHover", on: false })).ok, true);
  assert.equal(wh.perms.has(REMOTE_PATTERN), false);
  assert.equal((await wh.panel({ type: "status" })).data.noAccess, true);
  for (const msg of [{ type: "boards" }, { type: "recent" }, { type: "createBoard", title: "x" }]) {
    const res = await wh.panel(msg);
    assert.equal(res.noServerAccess, true);
  }
  wh.perms.add(REMOTE_PATTERN);
  assert.equal((await wh.panel({ type: "status" })).data.noAccess, undefined);

  // Pending attempt without access, grant releases on fail/cancel/closed/expired, removeFails reporting
  const noAccP = await worker({ store: { pair: pending(REMOTE) } });
  assert.equal((await noAccP.panel({ type: "status" })).data.noAccess, true);
  assert.equal((await noAccP.panel({ type: "pollPair" })).noServerAccess, true);
  assert.equal((await noAccP.panel({ type: "cancelPair" })).ok, true);
  const w429 = await worker({ perms: [REMOTE_PATTERN], api: (u) => (u.pathname === "/api/ext/pair/start" ? json({ error: "too many" }, 429) : undefined) });
  assert.equal((await w429.panel({ type: "pair", server: REMOTE })).ok, false);
  assert.equal(w429.perms.has(REMOTE_PATTERN), false);
  const w410 = await worker({ store: { pair: pending(REMOTE) }, perms: [REMOTE_PATTERN], api: (u) => (u.pathname === "/api/ext/pair/poll" ? json({ error: "closed" }, 410) : undefined) });
  assert.equal((await w410.panel({ type: "pollPair" })).data.state, "closed");
  assert.equal(w410.perms.has(REMOTE_PATTERN), false);
  const wExp = await worker({ store: { pair: pending(REMOTE, { expiresAt: "2020-01-01T00:00:00Z" }) }, perms: [REMOTE_PATTERN] });
  assert.equal((await wExp.panel({ type: "status" })).data.pairing, null);
  assert.equal(wExp.perms.has(REMOTE_PATTERN), false);
  const wFailRel = await worker({ store: { pair: pending(REMOTE) }, perms: [REMOTE_PATTERN], removeFails: true });
  assert.equal((await wFailRel.panel({ type: "cancelPair" })).data.released, "failed");
  const wPairFailRel = await worker({ perms: [REMOTE_PATTERN], removeFails: true, api: (u) => (u.pathname === "/api/ext/pair/start" ? json({ error: "too many" }, 429) : undefined) });
  assert.match((await wPairFailRel.panel({ type: "pair", server: REMOTE })).error!, /Chrome did not give back/);

  // Hover exclusion update & serial reconcile
  const wUp = await worker({ store: { hover: true, pair: pending(REMOTE) }, perms: [REMOTE_PATTERN, ...HOVER_ORIGINS], api: (u) => (u.pathname === "/api/ext/pair/poll" ? json(tokenBody()) : undefined) });
  wUp.registered.push({ id: "stash-hover", matches: HOVER_ORIGINS, excludeMatches: ["https://old.example.test/*"], persistAcrossSessions: true });
  assert.equal((await wUp.panel({ type: "pollPair" })).data.state, "paired");
  assert.deepEqual([wUp.registered[0]!.excludeMatches, wUp.registered[0]!.persistAcrossSessions], [[REMOTE_PATTERN], true]);
  const wTwo = await worker({ store: paired(REMOTE, { hover: true }), perms: [REMOTE_PATTERN, ...HOVER_ORIGINS] });
  wTwo.registered.splice(0);
  await Promise.all([wTwo.fire("startup"), wTwo.fire("permRemoved", {})]);
  assert.equal(wTwo.registered.length, 1);

  // recentThumb on both REMOTE and LOOP
  const id = "u_" + "1".repeat(32);
  const oldBitmap = globalThis.createImageBitmap, oldCanvas = globalThis.OffscreenCanvas;
  globalThis.createImageBitmap = (async () => ({ close() {} })) as typeof createImageBitmap;
  globalThis.OffscreenCanvas = class { getContext() { return { drawImage() {} }; } async convertToBlob() { return new Blob(["thumb"], { type: "image/webp" }); } } as unknown as typeof OffscreenCanvas;
  try {
    for (const server of [REMOTE, LOOP]) {
      const wr = await worker({ store: paired(server), perms: [REMOTE_PATTERN] });
      const reqs: { url: string; init: RequestInit }[] = [];
      let next = () => new Response(PNG, { headers: { "content-type": "image/png" } });
      globalThis.fetch = (async (u: string, i: RequestInit) => (reqs.push({ url: u, init: i }), next())) as typeof fetch;
      const okR = await wr.panel({ type: "recentThumb", itemId: id });
      assert.match(okR.data, /^data:image\/webp;base64,/);
      assert.equal(reqs[0]?.url, `${server}/api/ext/saves/${id}/cover`);
      assert.equal((await wr.panel({ type: "recentThumb", itemId: "https://foreign.example.test/" })).ok, false);
      for (const bad of [() => new Response(PNG, { headers: { "content-type": "text/plain" } }), () => new Response(new Uint8Array(MEDIA_THUMB_MAX_BYTES + 1), { headers: { "content-type": "image/png" } })]) {
        next = bad;
        const cache = new Map<string, string>();
        await fillCache({ items: [id], key: (k) => k, cache, isCurrent: () => true, show: () => {}, get: async (k) => { const r2 = await wr.panel({ type: "recentThumb", itemId: k }); if (!r2.ok) throw new Error(r2.error); return r2.data; } });
        assert.equal(cache.get(id), "");
      }
    }
  } finally { globalThis.createImageBitmap = oldBitmap; globalThis.OffscreenCanvas = oldCanvas; }
});

// --- Panel remote-pair UI: access loss refresh, draftServer persistence, cancel-poll race ---
test("panel remote-pair: access-loss refresh, draftServer survives Deny/failure, and Cancel suppresses late closed poll", async () => {
  const ok = (data: unknown) => ({ ok: true, data });
  const NO_ACCESS = "Saver has no access to stash.example.test:5690 in Chrome. Allow it again, or Cancel.";
  const pend = (noAccess: boolean) => ({ paired: false, server: REMOTE, defaultBoardId: null, pairing: { userCode: "ABCD-EF23", expiresAt: "2027-01-01T00:00:00Z" }, hover: false, ...(noAccess ? { noAccess: true, note: NO_ACCESS } : {}) });

  let lost = false;
  const p1 = await mountPanel({ worker: (m) => (m.type === "status" ? ok(pend(lost)) : m.type === "pollPair" ? { ok: false, error: NO_ACCESS, status: 0, noServerAccess: true } : ok({})) });
  assert.equal(p1.$(".access"), null);
  lost = true; await p1.tickPoll();
  assert.ok(p1.$(".access"));
  assert.equal(p1.sent.filter((m) => m.type === "status").length, 2);

  let lost2 = false;
  const p2 = await mountPanel({
    worker: (m) => m.type === "status" ? ok({ paired: true, server: REMOTE, defaultBoardId: null, pairing: null, hover: false, ...(lost2 ? { noAccess: true, note: NO_ACCESS } : {}) })
      : m.type === "boards" ? ok([{ id: "b1", title: "Board", count: 1 }])
      : m.type === "recent" ? ok([])
      : m.type === "createBoard" ? { ok: false, error: NO_ACCESS, status: 0, noServerAccess: true } : ok({}),
  });
  lost2 = true;
  p2.app.querySelectorAll("input").find((i) => i.ariaLabel === "New board title")!.value = "New";
  await p2.app.querySelectorAll("button").find((b) => b.textContent === "Add")!.onclick!();
  await settle();
  assert.ok(p2.$(".access"));

  let statusReads = 0;
  const p3 = await mountPanel({ worker: (m) => (m.type === "status" ? (statusReads++, ok(pend(false))) : m.type === "pollPair" ? { ok: false, error: "Stash House did not answer", status: 0 } : ok({})) });
  await p3.tickPoll();
  assert.equal(statusReads, 1);

  const unpaired = () => ok({ paired: false, server: LOOP, defaultBoardId: null, pairing: null, hover: false });
  const dialog = gate<boolean>();
  const p4 = await mountPanel({ worker: (m) => (m.type === "status" ? unpaired() : ok({})), request: () => dialog.wait });
  assert.equal(p4.$("#server")!.value, LOOP);
  p4.$("#server")!.value = "https://new.example.test"; p4.$("#server")!.oninput?.();
  await p4.$("#pair")!.onclick!(); await settle();
  assert.equal(p4.$("#server")!.value, "https://new.example.test");
  dialog.open(false); await settle();
  assert.equal(p4.$("#server")!.value, "https://new.example.test");

  const p5 = await mountPanel({ worker: (m) => (m.type === "status" ? unpaired() : m.type === "pair" ? { ok: false, error: "Stash House did not answer", status: 0 } : ok({})) });
  p5.$("#server")!.value = "https://new.example.test"; p5.$("#server")!.oninput?.();
  await p5.$("#pair")!.onclick!(); await settle();
  assert.equal(p5.$("#server")!.value, "https://new.example.test");

  // Cancel while poll is in flight shows no "denied or timed out"
  let pairing = true, answer!: (v: unknown) => void;
  const p6 = await mountPanel({
    worker: (m) => m.type === "status" ? ok({ paired: false, server: LOOP, defaultBoardId: null, pairing: pairing ? { userCode: "ABCD-EF23", expiresAt: "2027-01-01T00:00:00Z" } : null, hover: false })
      : m.type === "pollPair" ? new Promise((r) => (answer = r))
      : m.type === "cancelPair" ? ((pairing = false), ok({})) : ok({}),
  });
  const ticking = p6.tickPoll(); await settle();
  p6.$("#cancel-pair")!.onclick!(); await settle();
  answer(ok({ state: "closed" })); await ticking; await settle();
  assert.doesNotMatch(p6.text(), /denied or timed out/);
});
