import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { UPDATE_REFUSED_REASON, addLayer, addText, canvasDocName, createFrame, createSection, frameChildren, listFrames, ops, pinLivePanel, reorder, reorderInFrame, setLocked, topLevel } from "@stash/doc";
import type { SyncServerHandle } from "../src/server";
import { createHarness, setDefaultOrigins, settled, until } from "./harness";

setDefaultOrigins();
const U = "local-user" as const, h = createHarness();
afterEach(h.cleanup);
const resolveItem = (id: string) =>
  (id === "img-l" ? { id, kind: "image", title: "Photo", cover: null, assets: [], payload: { media: { root: "library", path: "media/a.jpg" }, width: 10, height: 10 } } : { id, kind: "image" }) as never;
const serverDoc = (s: SyncServerHandle, id: string) => s.hocuspocus.documents.get(canvasDocName("personal", id))!;
const snapshot = (d: Y.Doc) => JSON.stringify({ top: topLevel(d).map((n) => [n.id, n.orderIndex, n.locked]), layers: listFrames(d).map((f) => frameChildren(d, f.id).map((k) => [k.id, k.orderIndex])) });
const cards = (d: Y.Doc) => ops.listItemNodes(d).map((n) => n.id);
const frames = (d: Y.Doc) => listFrames(d).map((f) => f.id);
const tie = (d: Y.Doc, id: string, as: string) => d.transact(() => (d.getMap("artboards").get(id) as Y.Map<unknown>).set("orderIndex", (d.getMap("artboards").get(as) as Y.Map<unknown>).get("orderIndex")), U);
const dupes = (d: Y.Doc) => { const k = topLevel(d).map((n) => n.orderIndex); return k.length - new Set(k).size; };
const place = (d: Y.Doc, i: number, x = i * 400) => ops.placeItem(d, { itemId: `img-${i}`, itemKind: "image", x, y: 0 }, U);
const frame = (d: Y.Doc, x: number) => createFrame(d, { makeType: "ad", presetId: "ad-square", x, y: 0 }, U);

describe("N2a lock and stack order through the sync server", { timeout: 70_000 }, () => {
  it("accepts lock, reorder, and tied-key rewrite across every top-level kind", async () => {
    const s = await h.start({ resolveItem }), a = await h.synced(s.port, "n2a-accept", {}, 8000);
    const c1 = place(a.doc, 1, 0), f = frame(a.doc, 3000), t = addText(a.doc, { frameId: f, text: "Title", width: 400, height: 80 }, U);
    const m = addLayer(a.doc, { frameId: f, itemId: "img-l", itemKind: "image", media: { root: "library", path: "media/a.jpg" }, mediaKind: "image", x: 0, y: 0, width: 200, height: 200 }, U);
    const c2 = place(a.doc, 2, 400), sec = createSection(a.doc, { left: -3000, top: 0, name: "Sec" }, U), f2 = frame(a.doc, 6000);
    const p = pinLivePanel(a.doc, { libraryId: "chat", version: 1, source: 'root = Palette("Tide", ["#112233", "#445566"])', targetIds: [f], x: 0, y: 2000 }, U), c3 = place(a.doc, 3, 800);

    setLocked(a.doc, [c1, f], true, U); setLocked(a.doc, [c1, f], false, U);
    reorder(a.doc, c1, "front", U); reorder(a.doc, f2, "back", U); reorder(a.doc, f, "forward", U);
    reorderInFrame(a.doc, t, "front", U); reorder(a.doc, p, "back", U); reorder(a.doc, sec, "front", U);
    expect([cards(a.doc), frames(a.doc), frameChildren(a.doc, f).map((k) => k.id)]).toEqual([[c2, c3, c1], [f2, f], [m, t]]);

    tie(a.doc, c3, c2);
    const before = { layers: frameChildren(a.doc, f).map((k) => k.id), frames: frames(a.doc) };
    reorder(a.doc, c1, "back", U); reorder(a.doc, c1, "forward", U);
    expect([dupes(a.doc), cards(a.doc)[1], frameChildren(a.doc, f).map((k) => k.id), frames(a.doc)]).toEqual([0, c1, before.layers, before.frames]);

    await until(() => settled(a.provider) && snapshot(serverDoc(s, "n2a-accept")) === snapshot(a.doc), "server synced", 8000);
    expect(a.closes).toEqual([]);
    expect(a.closes).not.toContain(UPDATE_REFUSED_REASON);
  });

  it("converges when two peers reorder cards and frames concurrently", async () => {
    const s = await h.start({ resolveItem }), a = await h.synced(s.port, "n2a-race", {}, 8000), b = await h.synced(s.port, "n2a-race", {}, 8000);
    const ids = [0, 1, 2, 3].map((i) => place(a.doc, i)), fs = [0, 1, 2].map((i) => frame(a.doc, 4000 + i * 1200));
    await until(() => settled(a.provider) && cards(b.doc).length === 4 && frames(b.doc).length === 3, "B has stack", 8000);
    reorder(a.doc, ids[0]!, "front", U); reorder(b.doc, ids[1]!, "front", U); reorder(a.doc, fs[2]!, "back", U); reorder(b.doc, fs[0]!, "front", U);
    await until(() => settled(a.provider) && settled(b.provider) && snapshot(a.doc) === snapshot(b.doc) && snapshot(b.doc) === snapshot(serverDoc(s, "n2a-race")), "converged", 8000);
    expect([cards(a.doc).slice(0, 2), a.closes, b.closes]).toEqual([[ids[2], ids[3]], [], []]);
    expect(new Set(cards(a.doc).slice(2))).toEqual(new Set([ids[0], ids[1]]));
  });

  it("converges when one peer rewrites tied keys while another reorders", async () => {
    const s = await h.start({ resolveItem }), a = await h.synced(s.port, "n2a-rewrite", {}, 8000), b = await h.synced(s.port, "n2a-rewrite", {}, 8000);
    const ids = [0, 1, 2, 3, 4].map((i) => place(a.doc, i)), f = frame(a.doc, 4000);
    const t1 = addText(a.doc, { frameId: f, text: "One", width: 400, height: 80 }, U), t2 = addText(a.doc, { frameId: f, text: "Two", width: 400, height: 80 }, U);
    tie(a.doc, ids[2]!, ids[1]!);
    await until(() => settled(a.provider) && snapshot(b.doc) === snapshot(a.doc), "B has tie", 8000);
    reorder(a.doc, ids[0]!, "forward", U);
    expect(dupes(a.doc)).toBe(0);
    reorder(b.doc, ids[4]!, "back", U); reorderInFrame(b.doc, t1, "forward", U);
    await until(() => settled(a.provider) && settled(b.provider) && snapshot(a.doc) === snapshot(b.doc) && snapshot(b.doc) === snapshot(serverDoc(s, "n2a-rewrite")), "converged", 8000);
    expect([frameChildren(a.doc, f).map((k) => k.id), frames(a.doc), a.closes, b.closes]).toEqual([[t2, t1], [f], [], []]);
    expect(new Set(cards(a.doc))).toEqual(new Set(ids));
  });
});
