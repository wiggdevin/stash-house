import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { UPDATE_REFUSED_REASON, addText, canvasDocName, createFrame, ops, type LayerSourceItem } from "@stash/doc";
import { getIdentityStore } from "@stash/data";
import type { SyncServerHandle } from "../src/server";
import { createHarness, pause, readStoredDoc, setDefaultOrigins, settled, until } from "./harness";

// Review of #5 at e774078, blocker 2. The server checked an update's item bindings, then took the store transaction to
// store it. In between, the undo route could check the saved canvases, see no placement and delete the item, and the
// server then stored the placement it had already checked: a node bound to an item the store no longer has. Each
// binding the check read (an item node's item, a text node's font) is now read again inside the transaction that stores
// the update, and a binding that changed in between refuses it.
setDefaultOrigins();
const h = createHarness();
afterEach(h.cleanup);
const U = "local-user" as const;
const liveDoc = (s: SyncServerHandle, name: string) => s.hocuspocus.documents.get(name) as unknown as Y.Doc | undefined;
const art = (d: Y.Doc | undefined, id: string) => (d?.getMap("artboards").get(id) as Y.Map<unknown> | undefined)?.toJSON() as Record<string, unknown> | undefined;

/** The store as the server reads it: items by id, each read noted with whether the store was inside a transaction. */
function itemStore(items: LayerSourceItem[]) {
  const byId = new Map(items.map((i) => [i.id, i])), reads: { id: string; inTransaction: boolean }[] = [], removeAfterRead = new Set<string>();
  const resolveItem = (id: string): LayerSourceItem | null => {
    reads.push({ id, inTransaction: getIdentityStore().db.isTransaction });
    const item = byId.get(id) ?? null;
    if (removeAfterRead.delete(id)) byId.delete(id); // the undo deletes it right after this read: before the update is stored
    return item;
  };
  return { resolveItem, reads, removeAfterRead };
}

describe("review of #5 at e774078, blocker 2: a binding is read again where the update is stored", { timeout: 40_000 }, () => {
  it.each(["an item node", "a text node's font"] as const)("refuses %s whose item is removed after the check and before the store, and stores nothing", async (what) => {
    const store = itemStore([{ id: "gone", kind: what === "an item node" ? "image" : "font-family" }]);
    const s = await h.start({ resolveItem: store.resolveItem }), canvasId = `bound-${what.split(" ")[1]}`, name = canvasDocName("personal", canvasId);
    const p = await h.synced(s.port, canvasId);
    let id: string;
    if (what === "an item node") {
      store.removeAfterRead.add("gone");
      id = ops.placeItem(p.doc, { itemId: "gone", itemKind: "image", x: 0, y: 0 }, U);
    } else {
      const f = createFrame(p.doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, U);
      id = addText(p.doc, { frameId: f, text: "Hello", width: 200, height: 50 }, U);
      await until(() => settled(p.provider) && art(liveDoc(s, name), id) !== undefined, "the text stored");
      store.removeAfterRead.add("gone");
      p.doc.transact(() => (p.doc.getMap("artboards").get(id) as Y.Map<unknown>).set("fontItemId", "gone"), U);
    }
    await until(() => p.closes.length > 0, "the refusal");
    p.provider.destroy();
    expect(p.closes[0]).toBe(UPDATE_REFUSED_REASON);
    expect(store.reads.filter((r) => r.id === "gone").map((r) => r.inTransaction)).toEqual([false, true]); // the check, then the store
    await pause(200);
    const held = (d: Y.Doc | undefined) => (what === "an item node" ? art(d, id) : art(d, id)?.fontItemId ?? null);
    expect(held(liveDoc(s, name))).toBe(what === "an item node" ? undefined : null);
    expect(readStoredDoc(s.db, name, (d) => held(d))).toBe(what === "an item node" ? undefined : null);
  });

  it("stores a binding whose item stays, read once by the check and once more inside the store transaction", async () => {
    const store = itemStore([{ id: "kept", kind: "image" }]);
    const s = await h.start({ resolveItem: store.resolveItem }), canvasId = "bound-kept", name = canvasDocName("personal", canvasId);
    const p = await h.synced(s.port, canvasId);
    const id = ops.placeItem(p.doc, { itemId: "kept", itemKind: "image", x: 0, y: 0 }, U);
    await until(() => settled(p.provider) && art(liveDoc(s, name), id) !== undefined, "the placement stored");
    expect(p.closes).toEqual([]);
    expect(store.reads.filter((r) => r.id === "kept").map((r) => r.inTransaction)).toEqual([false, true]);
    expect(readStoredDoc(s.db, name, (d) => art(d, id)?.itemId)).toBe("kept");
  });
});
