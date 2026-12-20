// @vitest-environment node
// The undo route's reads of canvases as the sync server stored them (stored-canvas.ts). The sync server waits at most
// 200 ms for the store lock the undo holds while it reads them (#6), so a canvas is read before the store transaction
// (scanStoredCanvas) and, inside it, only the updates stored since are decoded, while the ones read before are still the
// first ones stored, unchanged. Anything else is decoded whole there.
import { rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { getStore } from "@stash/data";
import { addText, canvasDocName, createCanvasDoc, createFrame, placeItem, removeNodesAutonomously } from "@stash/doc";
import { scanStoredCanvas, storedCanvasItemNodes, storedCanvasNodeCount, UnreadableNodeError } from "@/app/api/agent/undo/stored-canvas";
import { fixtureScope } from "../fixture-store";
import { tempStore } from "../agent/server/helpers";

const dir = tempStore("undo-stored-canvas");
let db: DatabaseSync, n = 0;
const WS = "ws_stored_canvas";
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

describe("a stored canvas read before the store transaction", () => {
  it("with nothing stored since, gives what it read: the nodes binding the items, and none named since", () => {
    const c = storedCanvas(), shown = c.place("item-a");
    c.place("item-b");
    const before = scanStoredCanvas(WS, c.canvasId, new Set(["item-a", "item-x"]));
    expect(before).toMatchObject({ kind: "read", count: 2, nodes: 2, bound: [{ node: shown, itemId: "item-a", binding: "itemId" }], unreadable: null });
    expect(storedCanvasItemNodes(WS, c.canvasId, new Set(["item-a", "item-x"]), before)).toEqual({ bound: [{ node: shown, itemId: "item-a", binding: "itemId" }], since: [] });
  });

  it("names each item an update stored since names: a node placed, or a text node's font, while the undo was being checked", () => {
    const c = storedCanvas();
    c.place("item-a");
    const items = new Set(["item-x", "font-y", "item-z"]);
    const before = scanStoredCanvas(WS, c.canvasId, items);
    expect(before).toMatchObject({ kind: "read", bound: [] });
    c.place("item-x");
    c.edit((d) => {
      const box = createFrame(d, { makeType: "board", presetId: "board-free", x: 0, y: 0 }, "local-user");
      addText(d, { frameId: box, x: 0, y: 0, width: 200, height: 60, text: "Set in a font", style: { fontItemId: "font-y", fontFamily: "Geist" } }, "local-user");
    });
    const got = storedCanvasItemNodes(WS, c.canvasId, items, before);
    expect(got?.bound).toEqual([]);
    expect([...(got?.since ?? [])].sort()).toEqual(["font-y", "item-x"]);
    // Without what was read before, the canvas is decoded whole and the nodes are named.
    expect(storedCanvasItemNodes(WS, c.canvasId, items)?.bound.map((b) => [b.itemId, b.binding]).sort()).toEqual([["font-y", "fontItemId"], ["item-x", "itemId"]]);
  });

  it("keeps a node it read even when an update stored since removed it: it cannot tell, so it holds the put-back", () => {
    const c = storedCanvas(), shown = c.place("item-a");
    const before = scanStoredCanvas(WS, c.canvasId, new Set(["item-a"]));
    c.edit((d) => removeNodesAutonomously(d, [shown], "local-user", { ownerAutonomy: true }));
    expect(storedCanvasItemNodes(WS, c.canvasId, new Set(["item-a"]), before)).toEqual({ bound: [{ node: shown, itemId: "item-a", binding: "itemId" }], since: [] });
  });

  it("decodes the canvas whole when the updates it read changed (compacted into one), and finds a node placed in between", () => {
    const c = storedCanvas();
    c.place("item-a");
    const before = scanStoredCanvas(WS, c.canvasId, new Set(["item-x"]));
    const placed = c.place("item-x");
    c.compact();
    // One update now, as one was read: only its digest tells them apart.
    expect(before).toMatchObject({ kind: "read", count: 1 });
    expect(storedCanvasItemNodes(WS, c.canvasId, new Set(["item-x"]), before)).toEqual({ bound: [{ node: placed, itemId: "item-x", binding: "itemId" }], since: [] });
  });

  it("decodes the canvas whole when it was read for other items, and keeps to the items asked when it was read for more", () => {
    const c = storedCanvas(), placed = c.place("item-x"), other = c.place("item-other");
    const before = scanStoredCanvas(WS, c.canvasId, new Set(["item-other"]));
    expect(before).toMatchObject({ kind: "read", bound: [{ node: other, itemId: "item-other" }] });
    expect(storedCanvasItemNodes(WS, c.canvasId, new Set(["item-x"]), before)).toEqual({ bound: [{ node: placed, itemId: "item-x", binding: "itemId" }], since: [] });
    const both = scanStoredCanvas(WS, c.canvasId, new Set(["item-x", "item-other"]));
    expect(storedCanvasItemNodes(WS, c.canvasId, new Set(["item-x"]), both)).toEqual({ bound: [{ node: placed, itemId: "item-x", binding: "itemId" }], since: [] });
  });

  it("refuses a canvas whose node read before was not a shared map, as decoding it whole does", () => {
    const c = storedCanvas();
    c.edit((d) => d.getMap("artboards").set("not-a-map", { id: "not-a-map", type: "item", itemId: "item-a" }));
    const before = scanStoredCanvas(WS, c.canvasId, new Set(["item-a"]));
    expect(before).toMatchObject({ kind: "read", unreadable: "not-a-map" });
    expect(() => storedCanvasItemNodes(WS, c.canvasId, new Set(["item-a"]), before)).toThrow(UnreadableNodeError);
    expect(() => storedCanvasItemNodes(WS, c.canvasId, new Set(["item-a"]))).toThrow(UnreadableNodeError);
  });

  it("counts a created canvas's nodes from what was read while nothing was stored since, and decodes it whole otherwise", () => {
    const c = storedCanvas();
    c.place("item-a");
    const before = scanStoredCanvas(WS, c.canvasId, new Set());
    expect(before).toMatchObject({ kind: "read", nodes: 1, bound: [] });
    // The count read before is the one used: the canvas is not decoded again.
    expect(storedCanvasNodeCount(WS, c.canvasId, before && before.kind === "read" ? { ...before, nodes: 7 } : before)).toBe(7);
    c.place("item-b");
    expect(storedCanvasNodeCount(WS, c.canvasId, before)).toBe(2);
    expect(storedCanvasNodeCount(WS, c.canvasId)).toBe(2);
  });
});
