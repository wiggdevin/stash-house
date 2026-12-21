// @vitest-environment node
// The undo route's reads of canvases as the sync server stored them (stored-canvas.ts). The sync server waits at most
// 200 ms for the store lock the undo holds while it reads them (#6), so a canvas is read before the store transaction
// (scanStoredCanvas), keeping the document it decoded. Inside the transaction each canvas's revision is read (one query
// for all), a canvas whose revision is unchanged is not read again, updates appended since are applied to the kept
// document, and anything else is decoded whole there. Whichever way, the answer is what decoding the stored canvas whole
// gives (review of #5 at 244d71b: BLOCK 1, WARN 2, WARN 5).
import { rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { getStore } from "@stash/data";
import { addText, canvasDocName, createCanvasDoc, createFrame, placeItem, removeNodesAutonomously } from "@stash/doc";
import {
  KEPT_DOCUMENTS_MAX_BYTES, scanStoredCanvas, storedCanvases, storedCanvasItemNodes, storedCanvasNodeCount, UnreadableNodeError, type BoundNode, type StoredScan,
} from "@/app/api/agent/undo/stored-canvas";
import { fixtureScope } from "../fixture-store";
import { tempStore } from "../agent/server/helpers";

const dir = tempStore("undo-stored-canvas");
let db: DatabaseSync, n = 0;
const WS = "ws_stored_canvas";
const KEEP = () => ({ bytes: 64 * 1024 * 1024 });
beforeAll(() => { getStore(fixtureScope()); db = new DatabaseSync(process.env.STASH_CANVAS_DB!); });
afterAll(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

/** A canvas whose edits are stored one update each, as the sync server appends them. */
function storedCanvas() {
  const canvasId = `cv_stored_${++n}`, doc = createCanvasDoc();
  let seen = Y.encodeStateVector(doc);
  const store = (update: Uint8Array) => db.prepare("INSERT INTO doc_updates(name,workspace_id,canvas_id,subdoc_guid,data,created_at) VALUES (?,?,?,NULL,?,?)")
    .run(canvasDocName(WS, canvasId), WS, canvasId, update, Date.now());
  /** Runs an edit on the canvas and stores what it wrote as one update. */
  const edit = <T>(fn: (d: Y.Doc) => T): T => {
    const out = fn(doc);
    store(Y.encodeStateAsUpdate(doc, seen));
    seen = Y.encodeStateVector(doc);
    return out;
  };
  /** Replaces every stored update with one holding the whole canvas, as the server's compaction does. */
  const compact = () => {
    db.prepare("DELETE FROM doc_updates WHERE workspace_id=? AND canvas_id=?").run(WS, canvasId);
    store(Y.encodeStateAsUpdate(doc));
  };
  const place = (itemId: string) => edit((d) => placeItem(d, { itemId, itemKind: "image", x: 0, y: 0 }, "local-user"));
  return { canvasId, doc, edit, compact, place, store };
}
const sorted = (bound: readonly BoundNode[] | undefined) => [...(bound ?? [])].map((b) => `${b.node} ${b.binding} ${b.itemId}`).sort();
const revisionOf = (canvasId: string) => storedCanvases(WS).get(canvasId);

describe("a stored canvas read before the store transaction", () => {
  it("with nothing stored since, gives what it read: the nodes binding the items, and none bound since", () => {
    const c = storedCanvas(), shown = c.place("item-a");
    c.place("item-b");
    const before = scanStoredCanvas(WS, c.canvasId, new Set(["item-a", "item-x"]), KEEP());
    expect(before).toMatchObject({ kind: "read", count: 2, nodes: 2, bound: [{ node: shown, itemId: "item-a", binding: "itemId" }], unreadable: null });
    expect(storedCanvasItemNodes(WS, c.canvasId, new Set(["item-a", "item-x"]), before)).toEqual({ bound: [{ node: shown, itemId: "item-a", binding: "itemId" }], since: [] });
  });

  it("protects an appended placement with a quoted ID", () => {
    const c = storedCanvas(), id = 'photo"1';
    const ids = new Set([id]);
    const before = scanStoredCanvas(WS, c.canvasId, ids);
    c.place(id);

    expect(storedCanvasItemNodes(WS, c.canvasId, ids)
      ?.bound[0]?.itemId).toBe(id);
    expect(storedCanvasItemNodes(WS, c.canvasId, ids, before)
      ?.since).toContain(id);
  });

  it("reads appended placements exactly with the document kept, whatever the item id holds", () => {
    for (const id of ['photo"1', "back\\slash", "{\"itemId\":\"x\"}", "ünï-çødé", "tab\there", "x"]) {
      const c = storedCanvas(), ids = new Set([id, "other"]);
      const before = scanStoredCanvas(WS, c.canvasId, ids, KEEP());
      const node = c.place(id);
      const got = storedCanvasItemNodes(WS, c.canvasId, ids, before, revisionOf(c.canvasId));
      expect(got).toEqual({ bound: [{ node, itemId: id, binding: "itemId" }], since: [id] });
    }
  });

  it("refuses a malformed node appended after the scan", () => {
    const c = storedCanvas(), ids = new Set(["item-x"]);
    const before = scanStoredCanvas(WS, c.canvasId, ids);
    c.edit(d => d.getMap("artboards").set("bad", 1));

    expect(() => storedCanvasItemNodes(
      WS, c.canvasId, ids, before
    )).toThrow(UnreadableNodeError);
  });

  it("refuses a node replaced by a value that is not a shared map after the scan, with the document kept, as a whole decode does", () => {
    // An entry written over an existing key names the entry it replaces, not its map: only Yjs's own integration tells where it lands.
    const c = storedCanvas(), node = c.place("item-a"), ids = new Set(["item-a"]);
    const before = scanStoredCanvas(WS, c.canvasId, ids, KEEP());
    c.edit((d) => d.getMap("artboards").set(node, { id: node, type: "item", itemId: "item-a" }));
    expect(() => storedCanvasItemNodes(WS, c.canvasId, ids, before, revisionOf(c.canvasId))).toThrow(UnreadableNodeError);
    expect(() => storedCanvasItemNodes(WS, c.canvasId, ids)).toThrow(UnreadableNodeError);
  });

  it("names each item bound since: a node placed, or a text node's font, while the undo was being checked", () => {
    const c = storedCanvas();
    c.place("item-a");
    const items = new Set(["item-x", "font-y", "item-z"]);
    const before = scanStoredCanvas(WS, c.canvasId, items, KEEP());
    expect(before).toMatchObject({ kind: "read", bound: [] });
    c.place("item-x");
    c.edit((d) => {
      const box = createFrame(d, { makeType: "board", presetId: "board-free", x: 0, y: 0 }, "local-user");
      addText(d, { frameId: box, x: 0, y: 0, width: 200, height: 60, text: "Set in a font", style: { fontItemId: "font-y", fontFamily: "Geist" } }, "local-user");
    });
    const got = storedCanvasItemNodes(WS, c.canvasId, items, before, revisionOf(c.canvasId));
    const whole = storedCanvasItemNodes(WS, c.canvasId, items);
    expect(sorted(got?.bound)).toEqual(sorted(whole?.bound));
    expect(got?.bound.map((b) => [b.itemId, b.binding]).sort()).toEqual([["font-y", "fontItemId"], ["item-x", "itemId"]]);
    expect([...(got?.since ?? [])].sort()).toEqual(["font-y", "item-x"]);
    expect(whole?.since).toEqual([]);
  });

  it("names a node's item changed since on an existing node", () => {
    const c = storedCanvas(), node = c.place("item-a"), ids = new Set(["item-a", "item-b"]);
    const before = scanStoredCanvas(WS, c.canvasId, ids, KEEP());
    c.edit((d) => (d.getMap("artboards").get(node) as Y.Map<unknown>).set("itemId", "item-b"));
    expect(storedCanvasItemNodes(WS, c.canvasId, ids, before, revisionOf(c.canvasId))).toEqual({ bound: [{ node, itemId: "item-b", binding: "itemId" }], since: ["item-b"] });
  });

  it("reads a node removed since as removed, as a whole decode does", () => {
    const c = storedCanvas(), shown = c.place("item-a");
    const before = scanStoredCanvas(WS, c.canvasId, new Set(["item-a"]), KEEP());
    c.edit((d) => removeNodesAutonomously(d, [shown], "local-user", { ownerAutonomy: true }));
    expect(storedCanvasItemNodes(WS, c.canvasId, new Set(["item-a"]))).toEqual({ bound: [], since: [] });
    expect(storedCanvasItemNodes(WS, c.canvasId, new Set(["item-a"]), before, revisionOf(c.canvasId))).toEqual({ bound: [], since: [] });
  });

  it("decodes the canvas whole when the updates it read changed (compacted into one), and finds a node placed in between", () => {
    const c = storedCanvas();
    c.place("item-a");
    const before = scanStoredCanvas(WS, c.canvasId, new Set(["item-x"]), KEEP());
    const placed = c.place("item-x");
    c.compact();
    // One update now, as one was read: its seq tells them apart.
    expect(before).toMatchObject({ kind: "read", count: 1 });
    expect(revisionOf(c.canvasId)).toMatchObject({ count: 1 });
    expect(storedCanvasItemNodes(WS, c.canvasId, new Set(["item-x"]), before, revisionOf(c.canvasId))).toEqual({ bound: [{ node: placed, itemId: "item-x", binding: "itemId" }], since: ["item-x"] });
  });

  it("decodes the canvas whole when its stored updates were replaced by other content, never merging them into the kept document", () => {
    // Stored updates are only appended or compacted (content kept), but a replaced history is decoded whole whatever
    // replaced it: applied to the kept document, an earlier state would merge in, and the removal the kept document
    // holds would hide the node the stored canvas shows again.
    const c = storedCanvas();
    const placed = c.place("item-x");
    const earlier = Y.encodeStateAsUpdate(c.doc);
    c.edit((d) => removeNodesAutonomously(d, [placed], "local-user", { ownerAutonomy: true }));
    const before = scanStoredCanvas(WS, c.canvasId, new Set(["item-x"]), KEEP());
    expect(before).toMatchObject({ kind: "read", count: 2, bound: [] });
    db.prepare("DELETE FROM doc_updates WHERE workspace_id=? AND canvas_id=?").run(WS, c.canvasId);
    c.store(earlier);
    expect(storedCanvasItemNodes(WS, c.canvasId, new Set(["item-x"]), before, revisionOf(c.canvasId))).toEqual({ bound: [{ node: placed, itemId: "item-x", binding: "itemId" }], since: ["item-x"] });
    expect(storedCanvasNodeCount(WS, c.canvasId, before, revisionOf(c.canvasId))).toBe(1);
  });

  it("decodes the canvas whole when it changed and its document was not kept (past the budget)", () => {
    const c = storedCanvas();
    c.place("item-a");
    const budget = { bytes: 0 };
    const before = scanStoredCanvas(WS, c.canvasId, new Set(["item-x"]), budget);
    expect(budget.bytes).toBe(0);
    const placed = c.place("item-x");
    expect(storedCanvasItemNodes(WS, c.canvasId, new Set(["item-x"]), before, revisionOf(c.canvasId))).toEqual({ bound: [{ node: placed, itemId: "item-x", binding: "itemId" }], since: ["item-x"] });
  });

  it("reads nothing more of a canvas whose revision is the one it read, and applies what was appended once the revision moved", () => {
    const c = storedCanvas(), ids = new Set(["item-x"]);
    c.place("item-a");
    const before = scanStoredCanvas(WS, c.canvasId, ids, KEEP());
    const then = revisionOf(c.canvasId);
    expect(then).toEqual({ count: 1, lastSeq: before?.kind === "read" ? before.lastSeq : -1 });
    const placed = c.place("item-x");
    // Given the revision it was scanned at, nothing is read: a stale revision (never given in the route) is answered from the scan.
    expect(storedCanvasItemNodes(WS, c.canvasId, ids, before, then)).toEqual({ bound: [], since: [] });
    const now = revisionOf(c.canvasId);
    expect(now).toEqual({ count: 2, lastSeq: expect.any(Number) });
    expect(storedCanvasItemNodes(WS, c.canvasId, ids, before, now)).toEqual({ bound: [{ node: placed, itemId: "item-x", binding: "itemId" }], since: ["item-x"] });
    // Read again at that revision: the kept document is current, nothing more is applied.
    expect(storedCanvasItemNodes(WS, c.canvasId, ids, before, now)).toEqual({ bound: [{ node: placed, itemId: "item-x", binding: "itemId" }], since: ["item-x"] });
  });

  it("decodes the canvas whole when it was read for other items, and keeps to the items asked when it was read for more", () => {
    const c = storedCanvas(), placed = c.place("item-x"), other = c.place("item-other");
    const before = scanStoredCanvas(WS, c.canvasId, new Set(["item-other"]), KEEP());
    expect(before).toMatchObject({ kind: "read", bound: [{ node: other, itemId: "item-other" }] });
    expect(storedCanvasItemNodes(WS, c.canvasId, new Set(["item-x"]), before)).toEqual({ bound: [{ node: placed, itemId: "item-x", binding: "itemId" }], since: [] });
    const both = scanStoredCanvas(WS, c.canvasId, new Set(["item-x", "item-other"]), KEEP());
    expect(storedCanvasItemNodes(WS, c.canvasId, new Set(["item-x"]), both)).toEqual({ bound: [{ node: placed, itemId: "item-x", binding: "itemId" }], since: [] });
  });

  it("refuses a canvas whose node read before was not a shared map, and reads it again once that node is gone", () => {
    const c = storedCanvas();
    c.edit((d) => d.getMap("artboards").set("not-a-map", { id: "not-a-map", type: "item", itemId: "item-a" }));
    const before = scanStoredCanvas(WS, c.canvasId, new Set(["item-a"]), KEEP());
    expect(before).toMatchObject({ kind: "read", unreadable: "not-a-map" });
    expect(() => storedCanvasItemNodes(WS, c.canvasId, new Set(["item-a"]), before)).toThrow(UnreadableNodeError);
    expect(() => storedCanvasItemNodes(WS, c.canvasId, new Set(["item-a"]))).toThrow(UnreadableNodeError);
    c.edit((d) => d.getMap("artboards").delete("not-a-map"));
    expect(storedCanvasItemNodes(WS, c.canvasId, new Set(["item-a"]))).toEqual({ bound: [], since: [] });
    expect(storedCanvasItemNodes(WS, c.canvasId, new Set(["item-a"]), before, revisionOf(c.canvasId))).toEqual({ bound: [], since: [] });
  });

  it("counts a created canvas's nodes from what was read while nothing was stored since, and from the updates appended otherwise", () => {
    const c = storedCanvas();
    c.place("item-a");
    const before = scanStoredCanvas(WS, c.canvasId, new Set(), KEEP());
    expect(before).toMatchObject({ kind: "read", nodes: 1, bound: [] });
    if (before?.kind !== "read") throw new Error("not read");
    // The count read before is the one used at an unchanged revision: the canvas is not decoded again.
    before.view.nodeCount = 7;
    expect(storedCanvasNodeCount(WS, c.canvasId, before, revisionOf(c.canvasId))).toBe(7);
    before.view.nodeCount = 1;
    c.place("item-b");
    expect(storedCanvasNodeCount(WS, c.canvasId, before, revisionOf(c.canvasId))).toBe(2);
    expect(storedCanvasNodeCount(WS, c.canvasId, before)).toBe(2);
    expect(storedCanvasNodeCount(WS, c.canvasId)).toBe(2);
    c.compact();
    c.place("item-c");
    expect(storedCanvasNodeCount(WS, c.canvasId, before, revisionOf(c.canvasId))).toBe(3);
  });

  it("lists every canvas stored in the workspace with its revision, and not another workspace's or a subdocument's", () => {
    const c = storedCanvas();
    c.place("item-a");
    db.prepare("INSERT INTO doc_updates(name,workspace_id,canvas_id,subdoc_guid,data,created_at) VALUES (?,?,?,?,?,?)")
      .run(`${canvasDocName(WS, c.canvasId)}:doc:0123456789abcdef`, WS, c.canvasId, "0123456789abcdef", new Uint8Array([0, 0]), Date.now());
    db.prepare("INSERT INTO doc_updates(name,workspace_id,canvas_id,subdoc_guid,data,created_at) VALUES (?,?,?,NULL,?,?)")
      .run(canvasDocName("ws_other", "cv_elsewhere"), "ws_other", "cv_elsewhere", new Uint8Array([0, 0]), Date.now());
    const all = storedCanvases(WS);
    expect(all.get(c.canvasId)).toMatchObject({ count: 1 });
    expect(all.has("cv_elsewhere")).toBe(false);
    const was = all.get(c.canvasId)!;
    c.compact();
    const now = storedCanvases(WS).get(c.canvasId)!;
    expect(now.count).toBe(1);
    expect(now.lastSeq).toBeGreaterThan(was.lastSeq);
  });
});

/** A small deterministic generator (mulberry32), so a failing sequence can be replayed from its seed. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("the kept document and a whole decode agree", () => {
  const IDS = ['photo"1', "back\\slash", "plain", "{\"a\":1}", "font-q"];
  type Outcome = { bound: string[]; since: string[] } | "unreadable" | "too-large";
  const outcome = (read: () => { bound: BoundNode[]; since: string[] } | null): Outcome => {
    try {
      const r = read();
      return r === null ? "too-large" : { bound: sorted(r.bound), since: [...r.since].sort() };
    } catch (e) {
      if (e instanceof UnreadableNodeError) return "unreadable";
      throw e;
    }
  };

  it("over random sequences of placements, removals, rebinding, fonts, malformed nodes and compaction", () => {
    for (let seed = 1; seed <= 150; seed++) {
      const r = rng(seed), pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
      const c = storedCanvas(), nodes: string[] = [];
      // @stash/doc's ops read every node as a shared map, so once a malformed node is there, edits are written raw, as a peer could.
      const malformed = () => [...c.doc.getMap("artboards").values()].some((v) => !(v instanceof Y.Map));
      const rawPlace = (itemId: string) => c.edit((d) => {
        const k = `raw-${seed}-${nodes.length}`, m = new Y.Map<unknown>();
        d.getMap("artboards").set(k, m);
        m.set("id", k); m.set("type", "item"); m.set("itemId", itemId);
        return k;
      });
      const step = () => {
        const roll = r();
        const live = nodes.filter((k) => c.doc.getMap("artboards").has(k));
        if (roll < 0.35 || live.length === 0) nodes.push(malformed() ? rawPlace(pick(IDS)) : c.place(pick(IDS)));
        else if (roll < 0.5) {
          if (malformed()) c.edit((d) => d.getMap("artboards").delete(pick(live)));
          else c.edit((d) => removeNodesAutonomously(d, [pick(live)], "local-user", { ownerAutonomy: true }));
        }
        else if (roll < 0.62) {
          const k = pick(live);
          c.edit((d) => { const v = d.getMap("artboards").get(k); if (v instanceof Y.Map) v.set(pick(["itemId", "fontItemId"]), pick(IDS)); });
        } else if (roll < 0.7) c.edit((d) => d.getMap("artboards").set(r() < 0.5 ? pick(live) : `odd-${seed}-${nodes.length}`, pick([1, "plain", { itemId: "plain" }])));
        else if (roll < 0.78) c.edit((d) => d.getMap("artboards").delete(pick(live)));
        else if (roll < 0.86) c.compact();
        else if (malformed()) nodes.push(rawPlace(pick(IDS)));
        else c.edit((d) => {
          const box = createFrame(d, { makeType: "board", presetId: "board-free", x: 0, y: 0 }, "local-user");
          addText(d, { frameId: box, x: 0, y: 0, width: 200, height: 60, text: "t", style: { fontItemId: pick(IDS), fontFamily: "Geist" } }, "local-user");
        });
      };
      for (let i = Math.floor(r() * 6); i > 0; i--) step();
      const ids = new Set(IDS.filter(() => r() < 0.7));
      if (ids.size === 0) ids.add("plain");
      const before = scanStoredCanvas(WS, c.canvasId, ids, r() < 0.8 ? KEEP() : { bytes: 0 });
      // Read in the transaction more than once, as stored updates keep arriving.
      for (let round = 0; round < 3; round++) {
        for (let i = Math.floor(r() * 5); i > 0; i--) step();
        const kept = outcome(() => storedCanvasItemNodes(WS, c.canvasId, ids, before, r() < 0.7 ? revisionOf(c.canvasId) : undefined));
        const whole = outcome(() => storedCanvasItemNodes(WS, c.canvasId, ids));
        const ctx = `seed ${seed}, round ${round}`;
        if (whole === "unreadable" || whole === "too-large") expect(kept, ctx).toBe(whole);
        else {
          expect(kept, ctx).not.toBe("unreadable");
          const k = kept as { bound: string[]; since: string[] };
          expect(k.bound, ctx).toEqual(whole.bound);
          // Bound since: bound now where the scan did not find it bound.
          const then = new Set((before as Extract<StoredScan, { kind: "read" }>).bound.map((b) => `${b.node} ${b.binding} ${b.itemId}`));
          const fresh = [...new Set(whole.bound.filter((b) => !then.has(b)).map((b) => b.split(" ").slice(2).join(" ")))].sort();
          expect(k.since, ctx).toEqual(fresh);
        }
        expect(storedCanvasNodeCount(WS, c.canvasId, before, revisionOf(c.canvasId)), ctx).toBe(storedCanvasNodeCount(WS, c.canvasId));
      }
    }
  }, 60_000);
});

describe("the store transaction's re-read across a large workspace (review of #5 at 244d71b, WARN 5)", () => {
  // A benchmark as much as a test: the sync server waits at most 200 ms for the store lock (apps/sync server.ts
  // busy_timeout). 1,000 canvases of 100 separate stored edits each; the reviewer measured 255 ms for this re-read
  // before revisions, on the machine that ran it.
  const BW = "ws_stored_bench";
  function benchCanvases(count: number) {
    const d = createCanvasDoc(), updates: Uint8Array[] = [];
    d.on("update", (u: Uint8Array) => updates.push(u));
    for (let i = 0; i < 100; i++) placeItem(d, { itemId: "img-" + i, itemKind: "image", x: i * 100, y: 0 }, "local-user");
    const ins = db.prepare("INSERT INTO doc_updates(name,workspace_id,canvas_id,subdoc_guid,data,created_at) VALUES (?,?,?,NULL,?,?)");
    const ids = Array.from({ length: count }, () => `cv_bench_${++n}`);
    db.exec("BEGIN");
    for (const id of ids) for (const u of updates) ins.run(canvasDocName(BW, id), BW, id, u, Date.now());
    db.exec("COMMIT");
    return { ids, append: (id: string, itemId: string) => {
      const more = createCanvasDoc();
      Y.applyUpdate(more, Y.mergeUpdates(updates));
      const sv = Y.encodeStateVector(more);
      placeItem(more, { itemId, itemKind: "image", x: 0, y: 500 }, "local-user");
      ins.run(canvasDocName(BW, id), BW, id, Y.encodeStateAsUpdate(more, sv), Date.now());
    } };
  }

  it("keeps the reread below the sync wait", () => {
    const { ids, append } = benchCanvases(1000), items = new Set(["missing", "late"]);
    // As the route scans them: newest stored first, keeping documents within the route's budget.
    const budget = { bytes: KEPT_DOCUMENTS_MAX_BYTES };
    const scans = ids.map((id) => scanStoredCanvas(BW, id, items, budget));
    const kept = (i: number) => { const s = scans[i]; return s?.kind === "read" && s.view.doc !== null; };
    expect([0, 4, 995, 999].map(kept)).toEqual([true, true, false, false]);
    // Ten canvases are stored to after the scan, five whose documents were kept and five decoded whole: those, and
    // only those, are read again.
    for (const id of [...ids.slice(0, 5), ...ids.slice(-5)]) append(id, "late");
    let found = 0, ms = 0;
    getStore(fixtureScope()).transaction(() => {
      const t = performance.now();
      const revisions = storedCanvases(BW);
      ids.forEach((id, i) => { found += storedCanvasItemNodes(BW, id, items, scans[i], revisions.get(id))?.since.length ?? 0; });
      ms = performance.now() - t;
    });
    expect(found).toBe(10);
    console.info(`[bench] re-read of 1,000 stored canvases (10 changed) in the store transaction: ${ms.toFixed(1)} ms`);
    expect(ms).toBeLessThan(200);
  }, 60_000);
});
