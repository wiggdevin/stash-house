import { addLayer, addText, createFrame, createUndoManager, frameChildIds, getFrame, getLivePanel, groupNodes, joinMake, LOCAL, makeFrames, obstacles, rename, resizeFrame, setLocked, setShot, setStyle } from "@stash/doc";
import { WORLD_LIMIT } from "@stash/schema";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { animaticTimeline } from "@/maker/storyboard/animatic";
import { addShot, boardLayout, editShot, framesOverlap, readShots, reconcileBoard, reorderShots, rowSlots, SHOT_CAPTION_BAND, shotAt, shotSeekS } from "@/maker/storyboard/model";
import { pinStoryboardPanel } from "@/maker/storyboard/pin";
import { makeBoard, peerDoc, syncDocs } from "./helpers";

const MAKE = "m_" + "e".repeat(32), STEP = 2000;
const board = (n: number, durations?: number[], xs?: number[]) => makeBoard(n, MAKE, { step: STEP, durations, xs });
const frames = (d: Y.Doc) => makeFrames(d, MAKE);
const view = (d: Y.Doc) => JSON.stringify(frames(d).map((f) => [f.id, f.page, f.left, f.top, f.name]));
const bytes = (d: Y.Doc) => Buffer.from(Y.encodeStateAsUpdate(d)).toString("hex");
const box = (doc: Y.Doc, id: string) => obstacles(doc).find((b) => b.id === id)!;
const clearOfShots = (doc: Y.Doc, id: string, gap = 0) => {
  const o = box(doc, id);
  return frames(doc).every((f) => {
    const l = f.left - f.width / 2, t = f.top - f.height / 2, h = f.height + SHOT_CAPTION_BAND;
    return !(o.left < l + f.width + gap && o.left + o.width > l - gap && o.top < t + h + gap && o.top + o.height > t - gap);
  });
};
function valid(d: Y.Doc) {
  const fs = frames(d);
  expect([fs.map((f) => f.page), framesOverlap(fs), fs.map((f) => f.left)]).toEqual([fs.map((_, i) => i), false, [...fs.map((f) => f.left)].sort((x, y) => x - y)]);
}

describe("boardLayout, reorderShots, addShot, and editShot", () => {
  it("computes layout cuts/fades, shotAt, and shotSeekS for short crossfaded shots", () => {
    const { doc, ids } = board(3, [2, 3, 1]);
    expect(boardLayout(readShots(doc, MAKE)).totalS).toBe(6);
    setShot(doc, ids[0]!, { shotTransition: "fade" }, LOCAL);
    setShot(doc, ids[1]!, { shotTransition: "fade" }, LOCAL);
    const l = boardLayout(readShots(doc, MAKE));
    expect([l.totalS, l.segments[0]!.fadeS]).toEqual([5.5, 0]);
    expect(l.segments[1]).toMatchObject({ startS: 1.5, endS: 4.5, fadeS: 0.5 });
    expect([0, 2.5, 5.5, 99].map((t) => shotAt(l, t).index)).toEqual([0, 1, 2, 2]);
    const tight = boardLayout([{ id: "a", durationS: 1, transition: "cut" }, { id: "b", durationS: 1, transition: "fade" }, { id: "c", durationS: 1, transition: "fade" }]);
    expect([0, 1, 2].map((i) => shotAt(tight, shotSeekS(tight, i)!).index)).toEqual([0, 1, 2]);
    const long = boardLayout([{ id: "a", durationS: 2, transition: "cut" }, { id: "b", durationS: 3, transition: "fade" }]);
    expect(shotAt(long, shotSeekS(long, 1)!)).toEqual({ index: 1, fadeIn: 1 });
  });

  it("reorders, adds, duplicates, renumbers auto-names, preserves named shots, and undoes in one step", () => {
    const { doc, ids } = board(4);
    rename(doc, ids[2]!, "Rooftop", LOCAL);
    setStyle(doc, [ids[3]!], { background: "#ff0000" }, LOCAL);
    const beforeXs = frames(doc).map((f) => f.left);
    let txs = 0;
    const onTx = (tr: Y.Transaction) => { if (tr.changed.size) txs++; };
    doc.on("afterTransaction", onTx);
    expect(reorderShots(doc, MAKE, [ids[3]!, ...ids.slice(0, 3)]).ok).toBe(true);
    doc.off("afterTransaction", onTx);
    expect([txs, frames(doc).map((f) => f.left), frames(doc).map((f) => f.name)]).toEqual([1, beforeXs, ["Shot 1", "Shot 2", "Shot 3", "Rooftop"]]);

    const undo = createUndoManager(doc, LOCAL), r = addShot(doc, MAKE, ids[3]!, "duplicate");
    expect(r.ok).toBe(true);
    expect(frames(doc)[1]).toMatchObject({ id: (r as { ids: string[] }).ids[0], background: "#ff0000", page: 1 });
    expect(frames(doc).map((f) => f.name)).toEqual(["Shot 1", "Shot 2", "Shot 3", "Shot 4", "Rooftop"]);
    valid(doc);
    undo.undo();
    expect(frames(doc).map((f) => f.name)).toEqual(["Shot 1", "Shot 2", "Shot 3", "Rooftop"]);
    expect(addShot(doc, MAKE, ids[1]!, "blank").ok).toBe(true);
    expect(rowSlots(frames(doc).slice(0, 2), 3).map((s) => s.x)).toEqual([0, STEP, 2 * STEP]);
  });

  it("handles grouped boards, locked shots/groups, caps, and shortening over-limit boards", () => {
    const g = board(3), grp = groupNodes(g.doc, g.ids, "Board", LOCAL), tops = g.ids.map((id) => getFrame(g.doc, id)!.top);
    expect(reorderShots(g.doc, MAKE, [g.ids[2]!, g.ids[0]!, g.ids[1]!]).ok).toBe(true);
    expect([frames(g.doc).map((f) => f.top), addShot(g.doc, MAKE, g.ids[1]!, "blank").ok]).toEqual([tops, true]);
    setLocked(g.doc, [grp], true, LOCAL);
    expect(addShot(g.doc, MAKE, g.ids[0]!, "duplicate")).toEqual({ ok: false, reason: "This shot is in a locked group. Unlock it first." });
    setLocked(g.doc, [grp], false, LOCAL); setLocked(g.doc, [g.ids[2]!], true, LOCAL);
    expect(reorderShots(g.doc, MAKE, frames(g.doc).map((f) => f.id).reverse())).toEqual({ ok: false, reason: "A shot is locked. Unlock it first." });
    expect(reorderShots(g.doc, MAKE, [g.ids[0]!]).ok).toBe(false);

    const full = board(24, Array(24).fill(0.5));
    expect(addShot(full.doc, MAKE, full.ids[0]!, "blank")).toEqual({ ok: false, reason: "A storyboard holds 24 shots at most." });
    const over = board(5, [15, 15, 15, 15, 10]);
    expect(editShot(over.doc, MAKE, over.ids[0]!, { shotDurationS: 10 })).toEqual({ ok: true, ids: [over.ids[0]] });
    expect([editShot(over.doc, MAKE, over.ids[4]!, { shotDurationS: 12 }).ok, editShot(over.doc, MAKE, over.ids[0]!, { shotCaption: "Wide street", shotType: "close" }).ok]).toEqual([false, true]);
    expect(readShots(over.doc, MAKE)[0]).toMatchObject({ caption: "Wide street", shotType: "close" });
  });
});

describe("reconcileBoard, mixed widths, free space, pinned strips, and world bounds", () => {
  it.each([[11, 22], [22, 11]] as const)("reconciles concurrent peer adds identically (%i/%i) without losing content or names", (ca, cb) => {
    const { doc, ids } = board(3, [3, 2, 4]);
    rename(doc, ids[2]!, "Chase", LOCAL);
    setShot(doc, ids[1]!, { shotCaption: "Door opens", shotType: "wide", shotCamera: "push-in", shotTransition: "fade" }, LOCAL);
    addText(doc, { frameId: ids[1]!, text: "INT. HALL", x: 40, y: 30, width: 400, height: 60 }, LOCAL);
    addLayer(doc, { frameId: ids[2]!, x: 0, y: 0, width: 1920, height: 1080, itemId: "i_still", itemKind: "image", media: { root: "store", path: "uploads/x.png" }, mediaKind: "image", name: "sb.still" }, LOCAL);
    const a = peerDoc(doc, ca), b = peerDoc(doc, cb);
    const x = (addShot(a, MAKE, ids[0]!, "blank") as { ids: string[] }).ids[0]!, y = (addShot(b, MAKE, ids[0]!, "duplicate") as { ids: string[] }).ids[0]!;
    const undo = createUndoManager(a, LOCAL);
    syncDocs(a, b);
    const kidsBefore = frameChildIds(a, ids[1]!).length + frameChildIds(a, ids[2]!).length, undoLen = undo.undoStack.length;
    expect([reconcileBoard(a, MAKE), reconcileBoard(b, MAKE)]).toEqual([true, true]);
    syncDocs(a, b);
    expect([view(a), frames(a).map((f) => f.id), frames(a).find((f) => f.id === ids[2])!.name]).toEqual([view(b), [ids[0], ...[x, y].sort(), ids[1], ids[2]], "Chase"]);
    expect([frameChildIds(a, ids[1]!).length + frameChildIds(a, ids[2]!).length, undo.undoStack.length, reconcileBoard(a, MAKE)]).toEqual([kidsBefore, undoLen, false]);
    valid(a);
  });

  it("keeps over-limit merges whole, respects locks, and handles mixed-width slots", () => {
    const over = board(23, Array(23).fill(1)), a = peerDoc(over.doc, 11), b = peerDoc(over.doc, 22);
    addShot(a, MAKE, over.ids[5]!, "blank"); addShot(b, MAKE, over.ids[5]!, "blank"); syncDocs(a, b);
    expect([reconcileBoard(a, MAKE), frames(a).length, addShot(a, MAKE, over.ids[0]!, "blank").ok]).toEqual([true, 25, false]);
    valid(a); expect(() => animaticTimeline(frames(a))).toThrow();

    const lk = board(3), la = peerDoc(lk.doc, 11), lb = peerDoc(lk.doc, 22);
    addShot(la, MAKE, lk.ids[0]!, "blank"); addShot(lb, MAKE, lk.ids[0]!, "blank"); syncDocs(la, lb);
    setLocked(la, [lk.ids[2]!], true, LOCAL);
    expect(reconcileBoard(la, MAKE)).toBe(false);

    const mx = board(3);
    resizeFrame(mx.doc, mx.ids[1]!, { width: 3000, height: 1200 }, LOCAL);
    const r = addShot(mx.doc, MAKE, mx.ids[1]!, "blank");
    expect(frames(mx.doc)[2]).toMatchObject({ id: (r as { ids: string[] }).ids[0], presetId: "custom", width: 3000, height: 1200 });
    valid(mx.doc);
    resizeFrame(mx.doc, mx.ids[2]!, { width: 600, height: 1080 }, LOCAL);
    expect(reorderShots(mx.doc, MAKE, frames(mx.doc).map((f) => f.id).reverse()).ok).toBe(true);
    valid(mx.doc);
  });

  it("moves row + pinned strip down clear of other work and refuses out-of-world plans without writing", () => {
    const { doc, ids } = board(3);
    const stripId = (pinStoryboardPanel(doc, `root = StoryboardStrip("Night ride", ${JSON.stringify(ids)})`, { near: { x: 0, y: 0 } }) as { id: string }).id;
    const stripBefore = getLivePanel(doc, stripId)!;
    expect(box(doc, stripId).top).toBeGreaterThanOrEqual(540 + SHOT_CAPTION_BAND);
    const cart = createFrame(doc, { makeType: "ad", presetId: "custom", width: 390, height: 844, x: 3 * STEP + 200, y: 0, name: "Cart" }, LOCAL);
    const cartPos = { x: getFrame(doc, cart)!.left, y: getFrame(doc, cart)!.top }, y0 = getFrame(doc, ids[0]!)!.top;
    expect(addShot(doc, MAKE, ids[2]!, "blank").ok).toBe(true);
    const dy = getFrame(doc, ids[0]!)!.top - y0;
    expect(dy).toBeGreaterThan(0);
    expect([{ x: getFrame(doc, cart)!.left, y: getFrame(doc, cart)!.top }, getLivePanel(doc, stripId)!.top, clearOfShots(doc, stripId), clearOfShots(doc, cart, 20)]).toEqual([cartPos, stripBefore.top + dy, true, true]);

    const edge = WORLD_LIMIT - 500, e1 = board(2, [], [edge - STEP, edge]);
    addText(e1.doc, { frameId: e1.ids[1]!, text: "Title", width: 300, height: 60 }, LOCAL);
    const b1 = bytes(e1.doc);
    for (const mode of ["blank", "duplicate"] as const) expect(addShot(e1.doc, MAKE, e1.ids[1]!, mode)).toMatchObject({ ok: false, reason: expect.stringMatching(/leave the canvas/) });
    expect(bytes(e1.doc)).toBe(b1);

    const e2 = board(2, [], [edge, edge]);
    joinMake(e2.doc, e2.ids[1]!, MAKE, 0, LOCAL);
    const b2 = bytes(e2.doc);
    expect([reconcileBoard(e2.doc, MAKE), bytes(e2.doc)]).toEqual([false, b2]);
  });
});
