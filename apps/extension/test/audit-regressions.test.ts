import assert from "node:assert/strict";
import { test } from "node:test";
import { captureStep } from "../src/capture-page.ts";
import { b64, gate, LOOP, mountPanel, PAGE, paired, PNG, tick, worker } from "./helpers.ts";

test("C15: captureStep scroll refuses to scroll a document without capture state", async () => {
  const g = globalThis as Record<string, unknown>;
  const keys = ["window", "document", "scrollX", "scrollY", "scrollTo", "requestAnimationFrame", "__stashCapture"];
  const saved = Object.fromEntries(keys.map((k) => [k, g[k]]));
  try {
    let scrolled = false;
    delete g.__stashCapture;
    Object.assign(g, {
      window: g,
      document: { documentElement: { style: {} } },
      scrollX: 0,
      scrollY: 42,
      scrollTo: () => { scrolled = true; },
      requestAnimationFrame: (f: () => void) => setTimeout(f, 0),
    });
    const out = await captureStep("scroll", 900);
    assert.equal(out, null);
    assert.equal(scrolled, false);
    assert.equal(g.scrollY, 42);
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete g[k]; else g[k] = v;
  }
});

test("C14: Scan More stops when SPA navigation changes pageUrl on the same documentId", async () => {
  const p = await mountPanel({ hold: ["scan", "alive", "scrollStep"] });
  await p.scan([{ url: "https://cdn.example.com/a.png", kind: "image", w: 400, h: 300, alt: "A" }], "doc-spa");
  assert.equal(p.cells().length, 1);
  await p.click("scan-more");
  await p.reply("scrollStep", 0);
  await p.reply("scrollStep", 800);
  for (let i = 0; i < 200 && !p.held.some((h) => h.msg.type === "scan"); i++) await tick(10);
  await p.reply("scan", {
    pageUrl: "https://page.example/other-route",
    pageTitle: "Other Route",
    documentId: "doc-spa",
    items: [{ url: "https://cdn.example.com/b.png", kind: "image", w: 400, h: 300, alt: "B" }],
  });
  while (p.held.some((h) => h.msg.type === "scrollStep")) await p.reply("scrollStep", 0);
  assert.equal(p.cells().length, 1);
  assert.match(p.note() ?? "", /page changed/i);
});

test("C16: overlapping badge timers cancel prior timer and clear stale error title", async () => {
  const timers: Array<{ fn: () => void; cleared: boolean }> = [];
  const realSetTimeout = globalThis.setTimeout, realClearTimeout = globalThis.clearTimeout;
  const w = await worker({ store: paired(LOOP), perms: ["http://127.0.0.1/*", "http://localhost/*"] });
  const g = globalThis as unknown as {
    setTimeout: (fn: () => void, ms?: number) => unknown;
    clearTimeout: (id: unknown) => void;
  };
  g.setTimeout = (fn: () => void, ms?: number) => {
    if (ms === 3000) { const entry = { fn, cleared: false }; timers.push(entry); return entry; }
    return realSetTimeout(fn, ms);
  };
  g.clearTimeout = (id: unknown) => {
    if (id && typeof id === "object" && "cleared" in id) { (id as { cleared: boolean }).cleared = true; return; }
    realClearTimeout(id as ReturnType<typeof setTimeout>);
  };
  try {
    assert.equal(await w.menu({ menuItemId: "save-video" }), "failed");
    assert.equal(await w.menu({ menuItemId: "save-link", linkUrl: PAGE }), "stashed");
    assert.equal(timers.length, 2);
    assert.equal(timers[0]!.cleared, true);
    assert.equal(timers[1]!.cleared, false);
    assert.equal(w.titles.at(-1), "Stash House Saver");
    timers[0]!.fn();
    assert.equal(w.badges.at(-1), "✓");
    timers[1]!.fn();
    assert.equal(w.badges.at(-1), "");
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  }
});

test("svgPng mutex: aborting a queued thumb render preserves mutual exclusion for the active render", async () => {
  const firstHold = gate<void>();
  let active = 0, maxActive = 0, entered = 0;
  const okSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1"/></svg>';
  const w = await worker({
    store: paired(LOOP),
    perms: ["http://127.0.0.1/*", "http://localhost/*"],
    inject: {
      rebuildSvg: async () => {
        active++;
        entered++;
        maxActive = Math.max(maxActive, active);
        if (entered === 1) await firstHold.wait;
        active--;
        return { svg: okSvg, w: 1, h: 1 };
      },
      svgToPng: async () => ({ b64: b64(PNG), w: 1, h: 1 }),
    },
  });
  const p1 = "11111111-1111-4111-8111-111111111111";
  const p2 = "22222222-2222-4222-8222-222222222222";
  const p3 = "33333333-3333-4333-8333-333333333333";
  const req1 = w.panel({ type: "thumb", tabId: 7, documentId: "doc-1", url: "inline-svg:0:1", svg: { index: 0, hash: 1 }, panel: p1, scanId: 1 });
  await tick(20);
  const req2 = w.panel({ type: "thumb", tabId: 7, documentId: "doc-1", url: "inline-svg:1:2", svg: { index: 1, hash: 2 }, panel: p2, scanId: 1 });
  const req3 = w.panel({ type: "thumb", tabId: 7, documentId: "doc-1", url: "inline-svg:2:3", svg: { index: 2, hash: 3 }, panel: p3, scanId: 1 });
  await tick(20);
  await w.panel({ type: "cancelThumbs", panel: p2, scanId: 2 });
  await tick(30);
  assert.equal(entered, 1);
  assert.equal(maxActive, 1);
  firstHold.open();
  await Promise.all([req1, req2, req3]);
  assert.equal(entered, 2);
  assert.equal(maxActive, 1);
});

test("svgPng mutex: aborting the active render holds the lock past 5s and prevents abandoned svgToPng", async (t) => {
  const firstHold = gate<void>();
  let active = 0, maxActive = 0, entered = 0, svgToPngCalls = 0;
  const okSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1"/></svg>';
  const w = await worker({
    store: paired(LOOP),
    perms: ["http://127.0.0.1/*", "http://localhost/*"],
    inject: {
      rebuildSvg: async () => {
        active++;
        entered++;
        maxActive = Math.max(maxActive, active);
        if (entered === 1) await firstHold.wait;
        active--;
        return { svg: okSvg, w: 1, h: 1 };
      },
      svgToPng: async () => {
        svgToPngCalls++;
        return { b64: b64(PNG), w: 1, h: 1 };
      },
    },
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const p1 = "44444444-4444-4444-8444-444444444444";
    const p2 = "55555555-5555-4555-8555-555555555555";
    const req1 = w.panel({ type: "thumb", tabId: 7, documentId: "doc-1", url: "inline-svg:0:1", svg: { index: 0, hash: 1 }, panel: p1, scanId: 1 });
    for (let i = 0; i < 20 && entered < 1; i++) await Promise.resolve();
    const req2 = w.panel({ type: "thumb", tabId: 7, documentId: "doc-1", url: "inline-svg:1:2", svg: { index: 1, hash: 2 }, panel: p2, scanId: 1 });
    for (let i = 0; i < 20; i++) await Promise.resolve();
    // Cancel the ACTIVE render (p1), then advance past the 5,000 ms timeout: req2 must STILL wait for req1's drawSvg.
    await w.panel({ type: "cancelThumbs", panel: p1, scanId: 2 });
    await req1;
    t.mock.timers.tick(5100);
    for (let i = 0; i < 40; i++) await Promise.resolve();
    assert.equal(entered, 1);
    assert.equal(maxActive, 1);
    firstHold.open();
    await req2;
    assert.equal(entered, 2);
    assert.equal(maxActive, 1);
    // Abandoned req1 must never proceed into svgToPng; only req2 calls svgToPng.
    assert.equal(svgToPngCalls, 1);
  } finally {
    t.mock.timers.reset();
  }
});

test("svgPng mutex: permanently hung cancelled render releases lock within bounded recovery window", async (t) => {
  const okSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1"/></svg>';
  const neverResolves = new Promise<never>(() => {});
  let hungEntered = 0;
  const wHung = await worker({
    store: paired(LOOP),
    perms: ["http://127.0.0.1/*", "http://localhost/*"],
    inject: {
      rebuildSvg: async () => {
        hungEntered++;
        if (hungEntered === 1) return await neverResolves;
        return { svg: okSvg, w: 1, h: 1 };
      },
      svgToPng: async () => ({ b64: b64(PNG), w: 1, h: 1 }),
    },
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const p3 = "66666666-6666-4666-8666-666666666666";
    const p4 = "77777777-7777-4777-8777-777777777777";
    const req3 = wHung.panel({ type: "thumb", tabId: 7, documentId: "doc-1", url: "inline-svg:0:1", svg: { index: 0, hash: 1 }, panel: p3, scanId: 1 });
    for (let i = 0; i < 20 && hungEntered < 1; i++) await Promise.resolve();
    const req4 = wHung.panel({ type: "thumb", tabId: 7, documentId: "doc-1", url: "inline-svg:1:2", svg: { index: 1, hash: 2 }, panel: p4, scanId: 1 });
    for (let i = 0; i < 20; i++) await Promise.resolve();
    await wHung.panel({ type: "cancelThumbs", panel: p3, scanId: 2 });
    await req3;
    t.mock.timers.tick(5100);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    assert.equal(hungEntered, 1);
    t.mock.timers.tick(10_100);
    await req4;
    assert.equal(hungEntered, 2);
  } finally {
    t.mock.timers.reset();
  }
});
