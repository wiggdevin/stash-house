// Live-fix review (GPT-6.2 Sol on 3897776..8c9f88f): the scheduling cases, run against the real panel and ScanLife.
// The panel is bundled from source and run on a small fake DOM and a fake chrome whose replies the test holds and
// releases, so every ordering is exact (no browser, no timers to race).
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { ScanJobs } from "../src/jobs.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const STALE = "This page changed since the scan. Scan again to stash from it.";
const NO_ACCESS = "Saver lost access to this page. Click the Saver icon and scan again.";
const PAGE = "https://page.example/gallery";
const IMG = { url: "https://cdn.example.com/a.png", kind: "image", w: 400, h: 300, alt: "" };

// --- A fake DOM: only what panel.ts uses (createElement, append, replaceChildren, querySelectorAll ".a .b", text).
type Kid = FakeNode | { text: string };
class FakeNode {
  kids: Kid[] = [];
  dataset: Record<string, string> = {};
  className = "";
  id = "";
  value = "";
  classList = { add() {}, remove() {}, toggle() {} };
  [k: string]: any;
  tagName: string;
  constructor(tagName: string) {
    this.tagName = tagName;
  }
  append(...k: (FakeNode | string)[]) {
    for (const x of k) this.kids.push(typeof x === "string" ? { text: x } : x);
  }
  replaceChildren(...k: (FakeNode | string)[]) {
    this.kids = [];
    this.append(...k);
  }
  get textContent(): string {
    return this.kids.map((k) => ("text" in k ? k.text : k.textContent)).join("");
  }
  set textContent(t: string) {
    this.kids = [{ text: t }];
  }
  *all(): Generator<FakeNode> {
    for (const k of this.kids)
      if (k instanceof FakeNode) {
        yield k;
        yield* k.all();
      }
  }
  querySelectorAll(sel: string): FakeNode[] {
    const [outer, inner] = sel.split(" ").map((c) => c.slice(1));
    const has = (n: FakeNode, c: string) => n.className.split(" ").includes(c);
    const out = new Set<FakeNode>();
    for (const o of this.all()) if (has(o, outer!)) for (const n of o.all()) if (has(n, inner!)) out.add(n);
    return [...out];
  }
}

type Held = { msg: any; resolve: (r: unknown) => void };
let bundle: string | null = null;
let loads = 0;
/** One panel, paired, on tab 7 in window 1. Messages named in `hold` wait until the test answers them. */
async function panel(hold: string[] = ["scan", "alive", "save"]) {
  bundle ??= (await build({ entryPoints: [join(here, "../src/panel/panel.ts")], bundle: true, format: "esm", write: false, target: "es2022", logLevel: "silent" })).outputFiles[0]!.text;
  const root = new FakeNode("main");
  const sent: any[] = [];
  const held: Held[] = [];
  const ls: Record<string, Set<(...a: any[]) => void>> = { activated: new Set(), updated: new Set(), removed: new Set(), replaced: new Set() };
  const ev = (k: string) => ({ addListener: (f: any) => void ls[k]!.add(f), removeListener: (f: any) => void ls[k]!.delete(f) });
  const active = { id: 7, windowId: 1 };
  const ok = (data: unknown) => ({ ok: true, data });
  const answer = (msg: any): unknown => {
    switch (msg.type) {
      case "status":
        return ok({ paired: true, server: "http://127.0.0.1:5999", defaultBoardId: "b1", pairing: null, hover: false });
      case "boards":
        return ok([{ id: "b1", title: "Board", count: 0 }]);
      case "recent":
        return ok([]);
      case "thumb":
        return ok("");
      default:
        return ok({ ok: true });
    }
  };
  (globalThis as any).document = { getElementById: () => root, createElement: (t: string) => new FakeNode(t) };
  (globalThis as any).chrome = {
    runtime: {
      sendMessage: (msg: any) => {
        sent.push(msg);
        if (hold.includes(msg.type)) return new Promise((resolve) => held.push({ msg, resolve }));
        return Promise.resolve(answer(msg));
      },
    },
    tabs: { query: async () => [{ id: active.id, windowId: active.windowId }], onActivated: ev("activated"), onUpdated: ev("updated"), onRemoved: ev("removed"), onReplaced: ev("replaced") },
    permissions: { request: async () => true },
  };
  const file = join(tmpdir(), `saver-panel-${process.pid}-${++loads}.mjs`);
  writeFileSync(file, bundle);
  try {
    await import(pathToFileURL(file).href);
  } finally {
    rmSync(file, { force: true });
  }
  const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  };
  await settle();
  const byId = (id: string) => [...root.all()].find((n) => n.id === id);
  /** The oldest held message of `type`, removed from the queue. */
  const take = (type: string) => {
    const i = held.findIndex((h) => h.msg.type === type);
    assert.ok(i >= 0, `a ${type} message is waiting`);
    return held.splice(i, 1)[0]!;
  };
  const reply = async (type: string, data: unknown) => {
    take(type).resolve(ok(data));
    await settle();
  };
  const fail = async (type: string, error: string) => {
    take(type).resolve({ ok: false, error, status: 0 });
    await settle();
  };
  const p = {
    sent,
    held,
    active,
    settle,
    take,
    reply,
    fail,
    click: async (id: string) => {
      const n = byId(id);
      assert.ok(n, `#${id} is on the panel`);
      n.onclick();
      await settle();
    },
    cells: () => root.querySelectorAll(".grid .cell"),
    note: () => byId("page-note")?.textContent ?? null,
    text: () => root.textContent,
    scanLabel: () => byId("scan")?.textContent,
    /** Tab events, as Chrome sends them. */
    activate: async (tabId: number, windowId = 1) => (ls.activated!.forEach((f) => f({ tabId, windowId })), await settle()),
    update: async (tabId: number, change: object) => (ls.updated!.forEach((f) => f(tabId, change, {})), await settle()),
    replace: async (added: number, removed: number) => (ls.replaced!.forEach((f) => f(added, removed)), await settle()),
    listeners: () => Object.values(ls).reduce((n, s) => n + s.size, 0),
    /** Scan tab 7 and show it: the scan answers with `items` in `doc`, the check before showing says "ok". */
    async scan(items: object[] = [IMG], doc = "doc-1") {
      await p.click("scan");
      await p.reply("scan", { pageUrl: PAGE, pageTitle: "Gallery", items, documentId: doc });
      await p.reply("alive", "ok");
    },
  };
  return p;
}

test("review BLOCK 1: a switch away and straight back is seen from the events themselves (no query to outrun)", async () => {
  const p = await panel();
  await p.scan();
  assert.equal(p.cells().length, 1);
  await p.activate(5, 2);
  assert.equal(p.cells().length, 1, "a tab of another window is not this panel's");
  // Away to tab 9 and back to tab 7 before anything else runs: both events in the same turn.
  p.active.id = 7;
  await p.activate(9);
  await p.activate(7);
  assert.equal(p.cells().length, 0, "the scan is dropped");
  assert.equal(p.note(), STALE);
  assert.equal(p.scanLabel(), "Scan again");
  assert.equal(p.listeners(), 0, "the watch is released");
});

test("review BLOCK 1: a switch during the scan drops its result before it is shown, even when the tab is back in front", async () => {
  const p = await panel();
  await p.click("scan");
  assert.ok(p.listeners() > 0, "the watch starts before the scan is asked for");
  await p.activate(9);
  await p.activate(7);
  await p.reply("scan", { pageUrl: PAGE, pageTitle: "Gallery", items: [IMG], documentId: "doc-1" });
  assert.equal(p.held.length, 0, "no check is even asked: the watch is already gone");
  assert.equal(p.cells().length, 0, "nothing from that scan is shown");
  assert.equal(p.note(), STALE);
});

test("review BLOCK 1: the check before showing a scan must say ok; a stale or lost-access answer shows its line, not the grid", async () => {
  for (const [answer, line] of [["stale", STALE], ["noAccess", NO_ACCESS], [true, STALE]] as const) {
    const p = await panel();
    await p.click("scan");
    await p.reply("scan", { pageUrl: PAGE, pageTitle: "Gallery", items: [IMG], documentId: "doc-1" });
    const check = p.take("alive");
    assert.deepEqual(check.msg, { type: "alive", tabId: 7, windowId: 1, documentId: "doc-1" });
    check.resolve({ ok: true, data: answer });
    await p.settle();
    assert.equal(p.cells().length, 0, `answer ${String(answer)}: no grid`);
    assert.equal(p.note(), line, `answer ${String(answer)}`);
  }
});

test("review WARN 1: a late probe of the previous scan never drops the scan that replaced it", async () => {
  const p = await panel();
  await p.scan();
  await p.update(7, { status: "loading" });
  const late = p.take("alive"); // scan A's probe, still out
  await p.scan([IMG, { ...IMG, url: "https://cdn.example.com/b.png" }], "doc-2");
  assert.equal(p.cells().length, 2, "scan B is shown");
  late.resolve({ ok: true, data: "stale" });
  await p.settle();
  assert.equal(p.cells().length, 2, "scan B stays");
  assert.equal(p.note(), "", "no stale line");
});

test("review WARN 1: dropping a stale scan cancels only its own thumbnails, never a newer scan's", async () => {
  const p = await panel();
  const jobs = new ScanJobs();
  const feed = () => {
    for (const m of p.sent.splice(0)) if (m.type === "cancelThumbs") jobs.cancelBefore(m.scanId);
  };
  await p.scan();
  const a = p.sent.find((m) => m.type === "thumb")!.scanId as number;
  feed();
  const aSignal = jobs.signal(a);
  // Scan A goes stale (a reload): its downloads stop.
  await p.update(7, { status: "loading" });
  await p.reply("alive", "stale");
  feed();
  assert.equal(p.note(), STALE);
  assert.equal(aSignal.aborted, true, "the stale scan's downloads are cancelled");
  // A new scan B is asked; it is in flight while nothing else happens, then shown. Its downloads are not cancelled.
  await p.click("scan");
  const b = p.sent.find((m) => m.type === "cancelThumbs")!.scanId as number;
  feed();
  await p.reply("scan", { pageUrl: PAGE, pageTitle: "Gallery", items: [IMG], documentId: "doc-2" });
  await p.reply("alive", "ok");
  feed();
  assert.ok(b > a);
  assert.equal(jobs.signal(b).aborted, false, "scan B's thumbnails are live");
  // Scan C replaces B while B is shown, and B's old tab update lands during C: B's watch is gone, C is not touched.
  await p.click("scan");
  const c = p.sent.find((m) => m.type === "cancelThumbs")!.scanId as number;
  feed();
  await p.update(7, { status: "loading" });
  assert.equal(p.held.filter((h) => h.msg.type === "alive").length, 0, "no probe for a replaced watch");
  await p.reply("scan", { pageUrl: PAGE, pageTitle: "Gallery", items: [IMG], documentId: "doc-3" });
  await p.reply("alive", "ok");
  feed();
  assert.equal(jobs.signal(c).aborted, false, "scan C's thumbnails are live");
  assert.equal(p.cells().length, 1);
});

test("review WARN 2: a replaced tab drops its scan at once", async () => {
  const p = await panel();
  await p.scan();
  await p.replace(12, 3);
  assert.equal(p.cells().length, 1, "another tab's replacement is not this scan's");
  await p.replace(12, 7);
  assert.equal(p.cells().length, 0);
  assert.equal(p.note(), STALE);
});

test("review WARN 3: a document the Saver can no longer check shows the lost-access line, and an update needs an explicit ok", async () => {
  const p = await panel();
  await p.scan();
  await p.update(7, { status: "complete" });
  await p.reply("alive", "noAccess");
  assert.equal(p.cells().length, 0);
  assert.equal(p.note(), NO_ACCESS);
  assert.equal(p.scanLabel(), "Scan again");
  // The old protocol's `true` is not an ok.
  const q = await panel();
  await q.scan();
  await q.update(7, { status: "complete" });
  await q.reply("alive", true);
  assert.equal(q.note(), STALE);
});

test("review BLOCK 2 / WARN 3 (panel): a stash is checked first, and the worker's refusal shows its own line", async () => {
  for (const [refusal, line] of [[STALE, STALE], [NO_ACCESS, NO_ACCESS]] as const) {
    const p = await panel();
    await p.scan();
    p.cells()[0]!.onclick();
    await p.settle();
    await p.click("save");
    await p.reply("alive", "ok");
    const save = p.take("save");
    assert.deepEqual({ ...save.msg, items: undefined }, { type: "save", tabId: 7, windowId: 1, documentId: "doc-1", items: undefined, pageUrl: PAGE, pageTitle: "Gallery", boardId: "b1", boardTitle: "Board" });
    save.resolve({ ok: false, error: refusal, status: 0 });
    await p.settle();
    assert.equal(p.cells().length, 0);
    assert.equal(p.note(), line);
  }
});

test("review WARN 4: a save reply that lands after the scan went stale keeps the stale line; the outcome is said apart", async () => {
  const p = await panel();
  await p.scan([IMG, { ...IMG, url: "https://other.example/b.png" }]);
  for (const c of p.cells()) c.onclick();
  await p.settle();
  await p.click("save");
  await p.reply("alive", "ok");
  const save = p.take("save");
  await p.activate(9); // the person switches tabs while the worker runs the batch
  assert.equal(p.note(), STALE);
  save.resolve({ ok: true, data: [{ index: 0, url: IMG.url, item: { id: "i1" } }, { index: 1, url: "https://other.example/b.png", error: "blocked", needsAccess: "https://other.example/*" }] });
  await p.settle();
  assert.equal(p.note(), STALE, "the stale line stays");
  assert.equal(p.cells().length, 0, "no rows come back");
  assert.doesNotMatch(p.text(), /Always allow/, "no access row for a dropped scan");
  assert.match(p.text(), /Stashed 1 to Board\./, "the accepted batch's outcome is shown apart");
});

test("a scan request that fails drops the shown scan; it is never left on screen unwatched", async () => {
  const p = await panel();
  await p.scan();
  await p.click("scan");
  await p.fail("scan", "The worker went away");
  assert.equal(p.cells().length, 0);
  assert.equal(p.listeners(), 0);
  assert.match(p.text(), /The worker went away/);
});

test("review NIT 1 (panel): a scan answer without a document id is not shown", async () => {
  const p = await panel();
  await p.click("scan");
  await p.reply("scan", { pageUrl: PAGE, pageTitle: "Gallery", items: [IMG] });
  assert.equal(p.held.length, 0, "no check asked for an unnamed document");
  assert.equal(p.cells().length, 0);
  assert.equal(p.note(), STALE);
});

test("review WARN 6 / P1: the toggle says https pages; the access note no longer promises the site stays allowed", async () => {
  const p = await panel();
  assert.match(p.text(), /Show Stash on images and videos on https pages/);
  await p.scan([{ ...IMG, url: "https://other.example/b.png" }]);
  p.cells()[0]!.onclick();
  await p.settle();
  await p.click("save");
  await p.reply("alive", "ok");
  await p.reply("save", [{ index: 0, url: "https://other.example/b.png", error: "blocked", needsAccess: "https://other.example/*" }]);
  assert.match(p.text(), /Always allow Saver to read other\.example/);
  assert.match(p.text(), /Allowed until you turn hover off or remove it in Chrome settings\./);
  assert.doesNotMatch(p.text(), /stays allowed/);
});

test("verify V2a: a check that drops the scan while its ok is on the way in: the grid is never shown, its line is", async () => {
  for (const [why, line] of [["stale", STALE], ["noAccess", NO_ACCESS]] as const) {
    const p = await panel();
    await p.click("scan");
    await p.reply("scan", { pageUrl: PAGE, pageTitle: "Gallery", items: [IMG], documentId: "doc-1" });
    const first = p.take("alive"); // the check before showing, still out
    await p.update(7, { status: "loading" });
    const second = p.take("alive"); // the update's check of the same scan
    // Both answers land in the same turn: the first says ok, the second drops the watch before the grid is shown.
    first.resolve({ ok: true, data: "ok" });
    second.resolve({ ok: true, data: why });
    await p.settle();
    assert.equal(p.cells().length, 0, `${why}: no grid`);
    assert.equal(p.listeners(), 0, `${why}: no watch left`);
    assert.equal(p.note(), line, `${why}: its line`);
  }
});

test("verify V2b: a replacement scan removes the old grid when it begins; a switch while it is asked leaves nothing on screen", async () => {
  const p = await panel();
  await p.scan();
  assert.equal(p.cells().length, 1);
  await p.click("scan");
  assert.equal(p.cells().length, 0, "the old grid is gone once the new scan begins");
  await p.activate(9);
  assert.equal(p.cells().length, 0);
  assert.equal(p.listeners(), 0);
  await p.reply("scan", { pageUrl: PAGE, pageTitle: "Gallery", items: [IMG], documentId: "doc-2" });
  assert.equal(p.held.filter((h) => h.msg.type === "alive").length, 0, "no check for a dropped scan");
  assert.equal(p.cells().length, 0, "the answer of the dropped scan is not shown");
  assert.equal(p.note(), STALE);
});

test("verify V3: a save accepted before the scan went stale still refreshes the recent list and the boards", async () => {
  const p = await panel();
  await p.scan();
  p.cells()[0]!.onclick();
  await p.settle();
  await p.click("save");
  await p.reply("alive", "ok");
  const save = p.take("save");
  await p.activate(9);
  assert.equal(p.note(), STALE);
  p.sent.splice(0);
  save.resolve({ ok: true, data: [{ index: 0, url: IMG.url, item: { id: "i1" } }] });
  await p.settle();
  assert.equal(p.note(), STALE, "the stale line stays");
  assert.match(p.text(), /Stashed 1 to Board\./);
  assert.ok(p.sent.some((m) => m.type === "recent"), "the recent list is asked again");
  assert.ok(p.sent.some((m) => m.type === "boards"), "the boards are asked again");
});

test("verify V5: Scan more does not merge an answer without the scanned document's id", async () => {
  const p = await panel(["scan", "alive", "save", "scrollStep"]);
  await p.scan();
  await p.click("scan-more");
  await p.reply("scrollStep", 0); // begin
  await p.reply("scrollStep", 600); // one screen down
  for (let i = 0; i < 200 && !p.held.some((h) => h.msg.type === "scan"); i++) await new Promise((r) => setTimeout(r, 10));
  await p.reply("scan", { pageUrl: PAGE, pageTitle: "Gallery", items: [IMG, { ...IMG, url: "https://cdn.example.com/b.png" }] });
  while (p.held.some((h) => h.msg.type === "scrollStep")) await p.reply("scrollStep", 0); // scroll back
  assert.equal(p.cells().length, 1, "nothing merged from an unnamed document");
});

test("audit2: the panel picks at most 20 items for one stash and says why; the stash sends those 20", async () => {
  const p = await panel();
  await p.scan(Array.from({ length: 25 }, (_, i) => ({ ...IMG, url: `https://cdn.example.com/p${i}.png` })));
  for (let i = 0; i < 25; i++) {
    p.cells()[i]!.onclick();
    await p.settle();
  }
  assert.match(p.text(), /Stash 20 to/);
  assert.match(p.note() ?? "", /at most 20/);
  await p.click("save");
  await p.reply("alive", "ok");
  assert.equal((p.take("save").msg.items as unknown[]).length, 20);
});
