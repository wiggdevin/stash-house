// Review 2z fixes on the Saver side (node --test; Node strips the types; chrome.* is injected or read as source).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { HOVER_ORIGINS, HOVER_RELEASE_FAILED, setHover } from "../src/hover-logic.ts";
import { PanelScanJobs, PANELS_MAX } from "../src/jobs.ts";
import { Pairing, type PairDeps, type PairToken } from "../src/pairing.ts";
import { guardedGrab, TAB_CHANGED_MESSAGE, tabGuard, TabChanged, tabWatch, type TabEvents, type TabFacts } from "../src/tab-guard.ts";

const sw = readFileSync(new URL("../src/sw.ts", import.meta.url), "utf8");
const page = (over: Partial<TabFacts> = {}): TabFacts => ({ activeTabId: 7, url: "https://a.example/x", documentId: "doc-1", ...over });
/** A reader that answers from a list of facts, then repeats the last one. */
function reader(...facts: TabFacts[]) {
  let i = 0;
  return async () => facts[Math.min(i++, facts.length - 1)]!;
}

test("B1: a capture of a tab that is not the window's active tab is refused before any pixels are taken", async () => {
  await assert.rejects(tabGuard(7, reader(page({ activeTabId: 8 }))), TabChanged);
});

test("B1: a switch to another tab during the capture discards the frame", async () => {
  const guard = await tabGuard(7, reader(page(), page(), page({ activeTabId: 8, url: "https://b.example/" })));
  let captured = 0;
  await assert.rejects(
    guardedGrab(guard, async () => {
      captured++;
      return "pixels";
    }),
    (e: unknown) => e instanceof TabChanged && e.message === TAB_CHANGED_MESSAGE,
  );
  assert.equal(captured, 1, "the capture ran, but its pixels are dropped by the after-check");
});

test("B1: a navigation or reload of the same tab (new URL or new document) also cancels", async () => {
  const nav = await tabGuard(7, reader(page(), page({ url: "https://a.example/y" })));
  await assert.rejects(nav.check(), TabChanged);
  const reload = await tabGuard(7, reader(page(), page({ documentId: "doc-2" })));
  await assert.rejects(reload.check(), TabChanged);
  const same = await tabGuard(7, reader(page()));
  assert.equal(await guardedGrab(same, async () => "pixels"), "pixels");
});

test("B1: every frame of every capture kind goes through the guard", () => {
  assert.equal((sw.match(/captureVisibleTab\(/g) ?? []).length, 1, "one capture call");
  assert.match(sw, /guardedGrab\(guard, \(\) => chrome\.tabs\.captureVisibleTab\(/);
  assert.match(sw, /const guard = await tabGuard\(tabId, \(\) => tabFacts\(tabId, tab\.windowId\), tabWatch\(tabId, tab\.windowId, chrome\.tabs\)\)/);
  assert.match(sw, /\} finally \{\s*guard\.release\(\);/);
  for (const fn of ["captureFull", "captureVisible", "captureRegion"]) assert.match(sw, new RegExp(`async function ${fn}\\([^)]*guard: TabGuard\\)`));
});

/** Fake chrome.tabs events: `fire` calls every listener added and not yet removed. */
function fakeEvents() {
  const make = <A extends unknown[]>() => {
    const ls = new Set<(...a: A) => void>();
    return { ls, addListener: (cb: (...a: A) => void) => void ls.add(cb), removeListener: (cb: (...a: A) => void) => void ls.delete(cb), fire: (...a: A) => ls.forEach((cb) => cb(...a)) };
  };
  return { onActivated: make<[{ tabId: number; windowId: number }]>(), onUpdated: make<[number, { url?: string; status?: string }]>(), onRemoved: make<[number]>() };
}

test("B1 verify: a switch away and back between the before and after checks still cancels the capture", async () => {
  const ev = fakeEvents();
  const guard = await tabGuard(7, reader(page()), tabWatch(7, 1, ev as TabEvents));
  await assert.rejects(
    guardedGrab(guard, async () => {
      ev.onActivated.fire({ tabId: 8, windowId: 1 }); // away
      ev.onActivated.fire({ tabId: 7, windowId: 1 }); // and back: the polled facts look the same
      return "pixels";
    }),
    TabChanged,
  );
  await assert.rejects(guard.check(), TabChanged, "spoiled for the rest of the capture");
  guard.release();
  assert.equal(ev.onActivated.ls.size + ev.onUpdated.ls.size + ev.onRemoved.ls.size, 0, "listeners are removed");
});

test("B1 verify: a reload of the tab, or its close, spoils the guard; other tabs and windows and title changes do not", async () => {
  for (const spoil of [(ev: ReturnType<typeof fakeEvents>) => ev.onUpdated.fire(7, { status: "loading" }), (ev: ReturnType<typeof fakeEvents>) => ev.onUpdated.fire(7, { url: "https://a.example/x#2" }), (ev: ReturnType<typeof fakeEvents>) => ev.onRemoved.fire(7)]) {
    const ev = fakeEvents();
    const guard = await tabGuard(7, reader(page()), tabWatch(7, 1, ev as TabEvents));
    spoil(ev);
    await assert.rejects(guard.check(), TabChanged);
    guard.release();
  }
  const ev = fakeEvents();
  const guard = await tabGuard(7, reader(page()), tabWatch(7, 1, ev as TabEvents));
  ev.onActivated.fire({ tabId: 3, windowId: 2 });
  ev.onUpdated.fire(9, { status: "loading" });
  ev.onUpdated.fire(7, { status: "complete" });
  ev.onRemoved.fire(9);
  assert.equal(await guardedGrab(guard, async () => "pixels"), "pixels");
  guard.release();
});

test("B1 verify: a refused start removes its listeners", async () => {
  const ev = fakeEvents();
  await assert.rejects(tabGuard(7, reader(page({ activeTabId: 8 })), tabWatch(7, 1, ev as TabEvents)), TabChanged);
  assert.equal(ev.onActivated.ls.size, 0);
});

/** A fake pairing store and server; `answer` resolves the poll that is out on the network. */
function fakePairing() {
  const log: string[] = [];
  const state = { pair: { pairId: "p1" } as { pairId: string } | null, token: null as PairToken | null };
  let answer!: (v: PairToken | null | "closed") => void;
  const deps: PairDeps<{ pairId: string }> = {
    pending: async () => ({ pair: state.pair, paired: !!state.token }),
    poll: () => {
      log.push("poll");
      return new Promise((r) => (answer = r));
    },
    keep: async (t) => {
      log.push("keep");
      state.token = t;
      state.pair = null;
    },
    forget: async (t) => {
      log.push(`forget ${t.tokenId}`);
      if (state.token?.tokenId === t.tokenId) state.token = null;
    },
    drop: async () => {
      log.push("drop");
      state.pair = null;
    },
    revoke: async (t) => void log.push(`revoke ${t.tokenId}`),
    cancelOnServer: async () => (log.push("cancel"), true),
  };
  return { deps, state, log, answer: (v: PairToken | null | "closed") => answer(v) };
}
const TOKEN: PairToken = { token: "ext_secret", tokenId: "t1", expiresAt: "2027-01-01T00:00:00.000Z" };
const tick = () => new Promise((r) => setImmediate(r));

test("W2: a Cancel pressed while a poll is out waits for it, and the token that poll collected is revoked, not kept", async () => {
  const f = fakePairing();
  const p = new Pairing(f.deps);
  const polled = p.poll();
  await tick(); // the poll is now out on the network
  const cancelled = p.cancel();
  await tick();
  assert.deepEqual(f.log, ["poll"], "Cancel does not run while the poll is out");
  f.answer(TOKEN); // the server approved just before the cancel
  assert.deepEqual(await polled, { state: "closed", revoked: true });
  assert.deepEqual(await cancelled, { ok: true, serverClosed: true });
  assert.deepEqual(f.log, ["poll", "revoke t1", "cancel", "drop"]);
  assert.equal(f.state.token, null, "this browser holds no token");
});

test("W2 verify: a Cancel pressed while the token is being stored takes it back out and revokes it", async () => {
  const f = fakePairing();
  let stored!: () => void;
  const keep = f.deps.keep;
  f.deps.keep = async (t) => {
    await keep(t);
    await new Promise<void>((r) => (stored = r)); // the storage write is still settling
  };
  const p = new Pairing(f.deps);
  const polled = p.poll();
  await tick();
  f.answer(TOKEN);
  await tick();
  assert.deepEqual(f.log, ["poll", "keep"]);
  const cancelled = p.cancel();
  stored();
  assert.deepEqual(await polled, { state: "closed", revoked: true });
  await cancelled;
  assert.equal(f.state.token, null, "this browser holds no token");
  assert.deepEqual(f.log.slice(0, 4), ["poll", "keep", "forget t1", "revoke t1"]);
});

test("W2: a poll asked after a Cancel does not reach the server; without a Cancel a token is kept", async () => {
  const f = fakePairing();
  const p = new Pairing(f.deps);
  const cancelled = p.cancel();
  const late = p.poll();
  await cancelled;
  assert.deepEqual(await late, { state: "closed" });
  assert.ok(!f.log.includes("poll"));

  const g = fakePairing();
  const q = new Pairing(g.deps);
  const polled = q.poll();
  await tick();
  g.answer(TOKEN);
  assert.deepEqual(await polled, { state: "paired" });
  assert.deepEqual(g.state.token, TOKEN);
});

test("W2: the worker routes Start, Poll and Cancel through the one pairing queue", () => {
  assert.match(sw, /case "pair":\s*return pairing\.run\(\(\) => startPair\(msg\.server\)\)/);
  assert.match(sw, /case "pollPair":\s*return pairing\.poll\(\)/);
  assert.match(sw, /case "cancelPair":\s*return pairing\.cancel\(\)/);
  assert.match(sw, /forget: async \(got\) => \{\s*if \(\(await load\(\)\)\.tokenId === got\.tokenId\) await chrome\.storage\.local\.remove\(\["token", "tokenId", "expiresAt"\]\)/);
  assert.doesNotMatch(sw, /async function pollPair/);
});

test("W3: a scan in one window's panel does not cancel another panel's thumbnails", () => {
  const jobs = new PanelScanJobs();
  const a = "panel-aaaaaaaa";
  const b = "panel-bbbbbbbb";
  const aFirst = jobs.of(a).signal(1);
  const bFirst = jobs.of(b).signal(1);
  jobs.of(b).cancelBefore(2); // window B scans again
  assert.equal(bFirst.aborted, true);
  assert.equal(aFirst.aborted, false, "window A's scan 1 keeps loading");
  jobs.of(a).cancelBefore(3);
  assert.equal(aFirst.aborted, true);
  assert.equal(jobs.of(b).signal(2).aborted, false, "B's newest scan is unaffected by A's numbers");
  assert.throws(() => jobs.of("x"), /Unknown panel/);
});

test("W3: old panels are dropped past the cap, and their downloads end", () => {
  const jobs = new PanelScanJobs();
  const first = jobs.of("panel-00000000").signal(1);
  for (let i = 1; i <= PANELS_MAX; i++) jobs.of(`panel-${String(i).padStart(8, "0")}`);
  assert.equal(first.aborted, true);
});

test("W3: the panel sends its own id with every thumbnail call", () => {
  const panel = readFileSync(new URL("../src/panel/panel.ts", import.meta.url), "utf8");
  assert.match(panel, /const PANEL_ID = crypto\.randomUUID\(\)/);
  assert.match(panel, /type: "cancelThumbs", panel: PANEL_ID, scanId/);
  assert.match(panel, /type: "thumb", tabId: s\.tabId, url: c\.url, panel: PANEL_ID, scanId/);
  assert.match(sw, /scanJobs\.of\(msg\.panel\)\.signal\(msg\.scanId\)/);
  assert.match(sw, /scanJobs\.of\(msg\.panel\)\.cancelBefore\(msg\.scanId\)/);
});

test("W4: turning Hover off gives back the broad host permission, after the script is gone", async () => {
  const log: string[] = [];
  const deps = {
    save: async (on: boolean) => void log.push(`save ${on}`),
    reconcile: async () => (log.push("reconcile"), { on: false }),
    release: async () => (log.push("release"), true),
  };
  assert.deepEqual(await setHover(false, deps), { on: false, released: true });
  assert.deepEqual(log, ["save false", "reconcile", "release"]);
  log.length = 0;
  await setHover(true, { ...deps, reconcile: async () => (log.push("reconcile"), { on: true }) });
  assert.deepEqual(log, ["save true", "reconcile"], "on keeps the permission the click just granted");
  // A failed release is not an error, but the answer says so.
  assert.deepEqual(await setHover(false, { ...deps, release: async () => Promise.reject(new Error("gone")) }), { on: false, released: false });
  assert.match(sw, /release: \(\) => chrome\.permissions\.remove\(\{ origins: HOVER_ORIGINS \}\)/);
  assert.deepEqual(HOVER_ORIGINS, ["https://*/*"], "live fix 1: https only, so removing it never covers the loopback app");
});

test("W4 verify: the permission is released even when the teardown throws, and a refused release reaches the panel", async () => {
  const log: string[] = [];
  await assert.rejects(
    setHover(false, {
      save: async () => void log.push("save"),
      reconcile: async () => {
        log.push("reconcile");
        throw new Error("unregister failed");
      },
      release: async () => (log.push("release"), true),
    }),
    /unregister failed/,
  );
  assert.deepEqual(log, ["save", "reconcile", "release"]);
  assert.deepEqual(await setHover(false, { save: async () => undefined, reconcile: async () => ({ on: false }), release: async () => false }), { on: false, released: false });
  const panel = readFileSync(new URL("../src/panel/panel.ts", import.meta.url), "utf8");
  assert.match(panel, /if \(r\.released === false\) throw new Error\(HOVER_RELEASE_FAILED\)/);
});
