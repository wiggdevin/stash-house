// Fixes for the defects found in the first real-Chrome run (docs/qa/design-companion/ext-real-chrome/README.md).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { HOVER_ORIGINS, setHover } from "../src/hover-logic.ts";
import { guardedPick, tabGuard, TabChanged, tabWatch, type TabEvents, type TabFacts } from "../src/tab-guard.ts";

const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8")) as {
  host_permissions: string[];
  optional_host_permissions: string[];
};

/** A match pattern's scheme and host covers an origin pattern (`*` host covers every host of that scheme). */
const covers = (pattern: string, origin: string) => {
  const [ps, ph] = /^(\*|https?):\/\/([^/]+)\//.exec(pattern)!.slice(1);
  const [os, oh] = /^(https?):\/\/([^/]+)\//.exec(origin)!.slice(1);
  return (ps === "*" || ps === os) && (ph === "*" || ph === oh);
};
/**
 * Chrome's granted host set as measured in Chrome for Testing 1255 (evidence/10-fresh.json, 10b-variants.json):
 * `remove` drops every granted origin a removed pattern covers, required hosts included.
 */
function chromePermissions(required: string[]) {
  let granted = [...required];
  return {
    request: (o: string[]) => void (granted = [...new Set([...granted, ...o])]),
    remove: async (o: string[]) => ((granted = granted.filter((g) => !o.some((p) => covers(p, g)))), true),
    getAll: () => [...granted],
  };
}

test("D1: turning Hover off keeps the Saver's own server hosts and leaves no all-sites access", async () => {
  const perms = chromePermissions(manifest.host_permissions);
  for (const o of HOVER_ORIGINS) assert.ok(manifest.optional_host_permissions.includes(o), `${o} is declared optional`);
  perms.request(HOVER_ORIGINS); // the panel's toggle on
  assert.deepEqual(await setHover(false, { save: async () => undefined, reconcile: async () => ({ on: false }), release: () => perms.remove(HOVER_ORIGINS) }), { on: false, released: true });
  const after = perms.getAll();
  for (const h of ["http://127.0.0.1/*", "http://localhost/*"]) assert.ok(after.includes(h), `${h} survives hover off`);
  assert.deepEqual(after.filter((o) => /:\/\/\*\//.test(o)), [], "no wildcard host left");
  // Nothing optional may overlap a required host, or releasing it takes that host too.
  for (const o of manifest.optional_host_permissions) for (const r of manifest.host_permissions) assert.ok(!covers(o, r), `${o} covers ${r}`);
});

function fakeEvents() {
  const make = <A extends unknown[]>() => {
    const ls = new Set<(...a: A) => void>();
    return { ls, addListener: (cb: (...a: A) => void) => void ls.add(cb), removeListener: (cb: (...a: A) => void) => void ls.delete(cb), fire: (...a: A) => ls.forEach((cb) => cb(...a)) };
  };
  return { onActivated: make<[{ tabId: number; windowId: number }]>(), onUpdated: make<[number, { url?: string; status?: string }]>(), onRemoved: make<[number]>() };
}
const facts = (f: Partial<TabFacts> = {}): TabFacts => ({ activeTabId: 7, url: "http://fixture.test/quad", documentId: "doc-1", ...f });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("D3: a tab switch during a region pick ends it at once and takes the overlay down", async () => {
  const ev = fakeEvents();
  const guard = await tabGuard(7, async () => facts(), tabWatch(7, 1, ev as TabEvents));
  let cancelled = 0;
  const pick = new Promise<{ w: number } | null>(() => undefined); // the person never drags
  const out = guardedPick(guard, () => pick, async () => void (cancelled += 1));
  await sleep(5);
  ev.onActivated.fire({ tabId: 8, windowId: 1 });
  await assert.rejects(Promise.race([out, sleep(200).then(() => "still waiting")]) as Promise<unknown>, TabChanged);
  assert.equal(cancelled, 1, "the overlay is told to go");
  guard.release();
});

test("D5: a pick that ends with no region after a reload reads as a tab change, an Esc on the same page as a cancel", async () => {
  let now = facts();
  const ev = fakeEvents();
  const guard = await tabGuard(7, async () => now, tabWatch(7, 1, ev as TabEvents));
  now = facts({ documentId: "doc-2" }); // reloaded; the overlay died with the page
  await assert.rejects(guardedPick(guard, async () => null, async () => undefined), TabChanged);
  const calm = await tabGuard(7, async () => facts(), tabWatch(7, 1, fakeEvents() as TabEvents));
  assert.equal(await guardedPick(calm, async () => null, async () => undefined), null);
  // A pick whose script fails because the page went away is a tab change too.
  const gone = await tabGuard(7, async () => now, tabWatch(7, 1, fakeEvents() as TabEvents));
  now = facts({ documentId: "doc-3" });
  await assert.rejects(guardedPick(gone, async () => Promise.reject(new Error("Frame with ID 0 was removed.")), async () => undefined), TabChanged);
});

test("D5 (real Chrome): a pick that dies before the reload event, or while the page cannot be read, is a tab change", async () => {
  // Order seen in real Chrome: the pick rejects with "Frame with ID 0 was removed." first, the onUpdated loading event after.
  const ev = fakeEvents();
  const early = await tabGuard(7, async () => facts(), tabWatch(7, 1, ev as TabEvents));
  setTimeout(() => ev.onUpdated.fire(7, { status: "loading" }), 30);
  await assert.rejects(guardedPick(early, async () => Promise.reject(new Error("Frame with ID 0 was removed.")), async () => undefined, 500), TabChanged);
  // Mid-reload the page cannot be scripted, so the check's read fails: still a tab change, not the raw Chrome error.
  let reading = true;
  const blind = await tabGuard(7, async () => {
    if (!reading) throw new Error("Frame with ID 0 is showing error page");
    return facts();
  }, tabWatch(7, 1, fakeEvents() as TabEvents));
  reading = false;
  await assert.rejects(guardedPick(blind, async () => Promise.reject(new Error("Frame with ID 0 was removed.")), async () => undefined, 10), TabChanged);
  // Order traced in real Chrome on a reload: the pick resolves null, then reading the page fails, then "loading" arrives.
  reading = true;
  const torn = await tabGuard(7, async () => {
    if (!reading) throw new Error("Frame with ID 0 was removed.");
    return facts();
  }, tabWatch(7, 1, fakeEvents() as TabEvents));
  reading = false;
  await assert.rejects(guardedPick(torn, async () => null, async () => undefined), TabChanged);
});

test("D3, D5: the worker's region capture goes through guardedPick, with cancelPick to take the overlay down", () => {
  const sw = readFileSync(new URL("../src/sw.ts", import.meta.url), "utf8");
  assert.match(sw, /const r = await guardedPick\(guard, \(\) => inPage\(tabId, pickRegion, \[\]\), \(\) => inPage\(tabId, cancelPick, \[\]\)\);/);
});

test("D4: the drag hint shows during a region pick and comes down when the capture fails", () => {
  const panel = readFileSync(new URL("../src/panel/panel.ts", import.meta.url), "utf8");
  const body = /const go = \(kind[\s\S]*?\n {4}\}\);\n/.exec(panel)?.[0] ?? "";
  assert.match(body, /pageNote = \{ text: "Drag on the page to pick a region\. Esc cancels\.", bad: false \};\n\s+render\(\);[^\n]*\n\s+\}\n\s+let out: CaptureOut;\n\s+try \{\n\s+out = await ask<CaptureOut>\(\{ type: "capture"[^\n]*\n\s+\} catch \(e\) \{\n\s+if \(kind === "region"\) pageNote = null;[^\n]*\n\s+throw e;/);
});
