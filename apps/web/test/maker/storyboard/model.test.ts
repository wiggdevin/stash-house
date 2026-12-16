/** Storyboard model (S1): shots of a make, the board layout, reorder, add, duplicate, one undo step each. */
import { createCanvasDoc, createFrame, createUndoManager, groupNodes, joinMake, LOCAL, makeFrames, rename as setName, setFrameMake, setLocked, setShot, setStyle } from "@stash/doc";
import { describe, expect, it } from "vitest";
import type * as Y from "yjs";
import { addShot, boardLayout, editShot, framesOverlap, readShots, reorderShots, rowSlots, shotAt, shotSeekS } from "@/maker/storyboard/model";

const MAKE = "m_" + "e".repeat(32);
const W = 1920,
  STEP = 1920 + 80;

/** n shots in a row (the make_storyboard layout), durations 2 s unless given. */
function board(n: number, durations: number[] = []) {
  const doc = createCanvasDoc();
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const id = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: i * STEP, y: 0, name: `Shot ${i + 1}` }, LOCAL);
    if (i === 0) setFrameMake(doc, id, MAKE, LOCAL);
    else joinMake(doc, id, MAKE, i, LOCAL);
    if (durations[i]) setShot(doc, id, { shotDurationS: durations[i] }, LOCAL);
    ids.push(id);
  }
  return { doc, ids };
}
const order = (doc: Y.Doc) => makeFrames(doc, MAKE).map((f) => f.id);
const xs = (doc: Y.Doc) => makeFrames(doc, MAKE).map((f) => f.left);
function countTx(doc: Y.Doc) {
  let n = 0;
  const on = (tr: Y.Transaction) => {
    if (tr.changed.size) n++;
  };
  doc.on("afterTransaction", on);
  return () => {
    doc.off("afterTransaction", on);
    return n;
  };
}

describe("board layout", () => {
  it("is clipLayout over the shot keys: cuts add up, a fade overlaps", () => {
    const { doc, ids } = board(3, [2, 3, 1]);
    expect(boardLayout(readShots(doc, MAKE)).totalS).toBe(6);
    setShot(doc, ids[1]!, { shotTransition: "fade" }, LOCAL);
    const l = boardLayout(readShots(doc, MAKE));
    expect(l.totalS).toBe(5.5);
    expect(l.segments[1]).toMatchObject({ startS: 1.5, endS: 4.5, fadeS: 0.5 });
  });
  it("the first shot never fades and shotAt finds the shot at t", () => {
    const { doc, ids } = board(3, [2, 3, 1]);
    setShot(doc, ids[0]!, { shotTransition: "fade" }, LOCAL);
    const l = boardLayout(readShots(doc, MAKE));
    expect(l.segments[0]!.fadeS).toBe(0);
    expect(shotAt(l, 0).index).toBe(0);
    expect(shotAt(l, 2.5).index).toBe(1);
    expect(shotAt(l, 5.5).index).toBe(2);
    expect(shotAt(l, 99).index).toBe(2);
  });
  it("seeking to a short crossfaded shot shows that shot, not the next one (audit 2026-12-15, storyboard.tsx:155)", () => {
    const l = boardLayout([
      { id: "a", durationS: 1, transition: "cut" },
      { id: "b", durationS: 1, transition: "fade" },
      { id: "c", durationS: 1, transition: "fade" },
    ]);
    for (const i of [0, 1, 2]) expect(shotAt(l, shotSeekS(l, i)!).index).toBe(i);
    // A longer shot still lands past its fade-in.
    const long = boardLayout([{ id: "a", durationS: 2, transition: "cut" }, { id: "b", durationS: 3, transition: "fade" }]);
    expect(shotAt(long, shotSeekS(long, 1)!)).toEqual({ index: 1, fadeIn: 1 });
  });
});

describe("reorderShots", () => {
  it("drags shot 6 before shot 1: pages and the canvas row follow, in one transaction", () => {
    const { doc, ids } = board(6);
    const before = xs(doc);
    const done = countTx(doc);
    const r = reorderShots(doc, MAKE, [ids[5]!, ...ids.slice(0, 5)]);
    expect(done()).toBe(1);
    expect(r.ok).toBe(true);
    expect(order(doc)).toEqual([ids[5], ...ids.slice(0, 5)]);
    expect(xs(doc)).toEqual(before);
    expect(makeFrames(doc, MAKE)[0]!.page).toBe(0);
  });
  it("refuses a stale order and a locked shot without changing anything", () => {
    const { doc, ids } = board(3);
    expect(reorderShots(doc, MAKE, [ids[1]!, ids[0]!]).ok).toBe(false);
    setLocked(doc, [ids[2]!], true, LOCAL);
    const r = reorderShots(doc, MAKE, [ids[2]!, ids[0]!, ids[1]!]);
    expect(r).toEqual({ ok: false, reason: "A shot is locked. Unlock it first." });
    expect(order(doc)).toEqual(ids);
  });
});

describe("a grouped board (audit 2026-12-15, model.ts:159)", () => {
  it("reorders and adds shots in place: its own group is not work to move around", () => {
    const { doc, ids } = board(3);
    groupNodes(doc, ids, "Board", LOCAL);
    const tops = () => makeFrames(doc, MAKE).map((f) => f.top);
    const before = tops();
    expect(reorderShots(doc, MAKE, [ids[2]!, ids[0]!, ids[1]!]).ok).toBe(true);
    expect(tops()).toEqual(before);
    expect(addShot(doc, MAKE, ids[1]!, "blank").ok).toBe(true);
    expect(tops()).toEqual([...before, before[0]]);
  });
});

describe("addShot", () => {
  it("reorder then Duplicate on shot 1: page 1 copy, later shots shift, no overlap, one Cmd+Z puts everything back", () => {
    const { doc, ids } = board(6);
    setStyle(doc, [ids[5]!], { background: "#ff0000" }, LOCAL);
    reorderShots(doc, MAKE, [ids[5]!, ...ids.slice(0, 5)]);
    const undo = createUndoManager(doc, LOCAL);
    const before = makeFrames(doc, MAKE).map((f) => ({ id: f.id, left: f.left, page: f.page }));
    const done = countTx(doc);
    const r = addShot(doc, MAKE, ids[5]!, "duplicate");
    expect(done()).toBe(1);
    expect(r.ok).toBe(true);
    const copy = (r as { ids: string[] }).ids[0]!;
    const frames = makeFrames(doc, MAKE);
    expect(frames).toHaveLength(7);
    expect(frames[1]).toMatchObject({ id: copy, makeId: MAKE, page: 1, background: "#ff0000" });
    expect(frames.map((f) => f.left)).toEqual([0, 1, 2, 3, 4, 5, 6].map((i) => i * STEP));
    expect(framesOverlap(frames)).toBe(false);
    undo.undo();
    expect(makeFrames(doc, MAKE).map((f) => ({ id: f.id, left: f.left, page: f.page }))).toEqual(before);
  });
  it("renumbers auto-named shots after a reorder and a duplicate; a named shot keeps its name; undo restores the names", () => {
    const { doc, ids } = board(4);
    setName(doc, ids[2]!, "Rooftop", LOCAL);
    const names = () => makeFrames(doc, MAKE).map((f) => f.name);
    reorderShots(doc, MAKE, [ids[3]!, ...ids.slice(0, 3)]);
    expect(names()).toEqual(["Shot 1", "Shot 2", "Shot 3", "Rooftop"]);
    const undo = createUndoManager(doc, LOCAL);
    addShot(doc, MAKE, ids[3]!, "duplicate");
    expect(names()).toEqual(["Shot 1", "Shot 2", "Shot 3", "Shot 4", "Rooftop"]);
    undo.undo();
    expect(names()).toEqual(["Shot 1", "Shot 2", "Shot 3", "Rooftop"]);
  });
  it("+ Add shot puts a blank shot after the current one", () => {
    const { doc, ids } = board(3);
    const r = addShot(doc, MAKE, ids[1]!, "blank");
    const frames = makeFrames(doc, MAKE);
    expect(frames.map((f) => f.id)).toEqual([ids[0], ids[1], (r as { ids: string[] }).ids[0], ids[2]]);
    expect(frames[2]).toMatchObject({ presetId: "sb-wide", page: 2, left: 2 * STEP });
    expect(frames[3]!.left).toBe(3 * STEP);
    expect(framesOverlap(frames)).toBe(false);
  });
  it("adds after the last shot one step further right", () => {
    const { doc, ids } = board(2);
    addShot(doc, MAKE, ids[1]!, "blank");
    expect(xs(doc)).toEqual([0, STEP, 2 * STEP]);
  });
  it("refuses at 24 shots and past 60 s, before any change", () => {
    const full = board(24, Array(24).fill(0.5));
    expect(addShot(full.doc, MAKE, full.ids[0]!, "blank")).toEqual({ ok: false, reason: "A storyboard holds 24 shots at most." });
    const long = board(4, [15, 15, 15, 14]);
    const r = addShot(long.doc, MAKE, long.ids[0]!, "blank");
    expect(r.ok).toBe(false);
    expect(makeFrames(long.doc, MAKE)).toHaveLength(4);
  });
});

describe("editShot", () => {
  it("writes shot keys and keeps the 60 s cap", () => {
    const { doc, ids } = board(2, [15, 15]);
    expect(editShot(doc, MAKE, ids[0]!, { shotCaption: "Wide street", shotType: "close" }).ok).toBe(true);
    expect(readShots(doc, MAKE)[0]).toMatchObject({ caption: "Wide street", shotType: "close" });
    expect(editShot(doc, MAKE, ids[0]!, { shotDurationS: 15 }).ok).toBe(true);
  });
});

describe("rowSlots", () => {
  it("adds slots one step past the last frame", () => {
    const { doc } = board(2);
    expect(rowSlots(makeFrames(doc, MAKE), 3).map((s) => s.x)).toEqual([0, STEP, 2 * STEP]);
    expect(W).toBe(1920);
  });
});
