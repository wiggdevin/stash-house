/**
 * 3z W3 + W4: two peers editing one storyboard, and a row of shots of mixed sizes.
 * W3: each peer's addShot is valid alone; merged, two shots share a page and a slot. `reconcileBoard` puts the merged
 * board back in order from the merged state only (page, then id), so every peer computes the same result.
 * Two real Y.Docs with fixed client ids, run again with the ids swapped.
 * W4: the row's slots come from the frames' real widths.
 */
import { addLayer, addText, createCanvasDoc, createFrame, createUndoManager, frameChildIds, joinMake, LOCAL, makeFrames, rename, resizeFrame, setFrameMake, setLocked, setShot } from "@stash/doc";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { animaticTimeline } from "@/maker/storyboard/animatic";
import * as model from "@/maker/storyboard/model";
import { addShot, framesOverlap, reorderShots } from "@/maker/storyboard/model";

const MAKE = "m_" + "e".repeat(32);
const STEP = 1920 + 80;
// Before the fix there is no reconcileBoard; the optional call keeps the merge tests running so they fail on the board.
const reconcile = (doc: Y.Doc) => (model as { reconcileBoard?: (d: Y.Doc, m: string) => boolean }).reconcileBoard?.(doc, MAKE) ?? false;

function base(n: number, durations: number[] = []) {
  const doc = createCanvasDoc();
  doc.clientID = 1;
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
function peer(from: Y.Doc, clientID: number) {
  const d = new Y.Doc();
  d.clientID = clientID;
  Y.applyUpdate(d, Y.encodeStateAsUpdate(from));
  return d;
}
function sync(a: Y.Doc, b: Y.Doc) {
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)));
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a)));
}
const frames = (d: Y.Doc) => makeFrames(d, MAKE);
const view = (d: Y.Doc) => JSON.stringify(frames(d).map((f) => [f.id, f.page, f.left, f.top, f.name]));
function valid(d: Y.Doc) {
  const fs = frames(d);
  expect(fs.map((f) => f.page)).toEqual(fs.map((_, i) => i));
  expect(framesOverlap(fs)).toBe(false);
  // The row follows the shot order: shot n is the n-th frame from the left.
  expect(fs.map((f) => f.left)).toEqual([...fs.map((f) => f.left)].sort((x, y) => x - y));
}
const newId = (r: model.EditResult) => (r as { ids: string[] }).ids[0]!;

for (const [ca, cb] of [
  [11, 22],
  [22, 11],
] as const) {
  describe(`3z W3: two peers, client ids ${ca} and ${cb}`, () => {
    it(`both add a shot after shot 1; merged, the board is put back in order and both shots stay (3z W3)`, () => {
      const { doc, ids } = base(3);
      const a = peer(doc, ca),
        b = peer(doc, cb);
      const x = newId(addShot(a, MAKE, ids[0]!, "blank"));
      const y = newId(addShot(b, MAKE, ids[0]!, "duplicate"));
      sync(a, b);
      expect(view(a)).toEqual(view(b));
      reconcile(a);
      sync(a, b);
      expect(view(a)).toEqual(view(b));
      expect(frames(a)).toHaveLength(5);
      expect(frames(a).map((f) => f.id)).toEqual([ids[0], ...[x, y].sort(), ids[1], ids[2]]);
      valid(a);
      // Reconcile renames nothing: each peer's own add numbered its new shot "Shot 2" (3z reconcile follow-up).
      expect(frames(a).map((f) => f.name).sort()).toEqual(["Shot 1", "Shot 2", "Shot 2", "Shot 3", "Shot 4"]);
    });

    it("both peers reconcile before they exchange: same state, and a further reconcile writes nothing (3z W3)", () => {
      const { doc, ids } = base(3);
      const a = peer(doc, ca),
        b = peer(doc, cb);
      addShot(a, MAKE, ids[0]!, "blank");
      addShot(b, MAKE, ids[0]!, "blank");
      sync(a, b);
      reconcile(a);
      reconcile(b);
      sync(a, b);
      expect(view(a)).toEqual(view(b));
      valid(a);
      let updates = 0;
      a.on("update", () => updates++);
      expect(reconcile(a)).toBe(false);
      expect(updates).toBe(0);
    });

    it("adds after different shots merge to one order with no overlap (3z W3)", () => {
      const { doc, ids } = base(3);
      const a = peer(doc, ca),
        b = peer(doc, cb);
      const x = newId(addShot(a, MAKE, ids[0]!, "blank"));
      const y = newId(addShot(b, MAKE, ids[1]!, "blank"));
      sync(a, b);
      reconcile(b);
      sync(a, b);
      expect(view(a)).toEqual(view(b));
      const order = frames(a).map((f) => f.id);
      expect(new Set(order)).toEqual(new Set([...ids, x, y]));
      expect(order.indexOf(ids[0]!)).toBeLessThan(order.indexOf(ids[1]!));
      expect(order.indexOf(ids[1]!)).toBeLessThan(order.indexOf(ids[2]!));
      valid(a);
    });

    it("a merged board past 24 shots or 60 s keeps every shot, no throw; add and the animatic refuse it (3z W3 limits)", () => {
      const { doc, ids } = base(23, Array(23).fill(1));
      const a = peer(doc, ca),
        b = peer(doc, cb);
      addShot(a, MAKE, ids[5]!, "blank");
      addShot(b, MAKE, ids[5]!, "blank");
      sync(a, b);
      expect(() => reconcile(a)).not.toThrow();
      sync(a, b);
      expect(frames(a)).toHaveLength(25);
      valid(a);
      expect(addShot(a, MAKE, ids[0]!, "blank").ok).toBe(false);
      expect(() => animaticTimeline(frames(a))).toThrow();

      const long = base(4, [15, 15, 14, 14]);
      const c = peer(long.doc, ca),
        d = peer(long.doc, cb);
      addShot(c, MAKE, long.ids[0]!, "blank");
      addShot(d, MAKE, long.ids[0]!, "blank");
      sync(c, d);
      reconcile(c);
      sync(c, d);
      expect(frames(c)).toHaveLength(6);
      valid(c);
      expect(addShot(c, MAKE, long.ids[0]!, "duplicate").ok).toBe(false);
      expect(() => animaticTimeline(frames(c))).toThrow();
    });
  });
}

describe("3z W3: reconcile stays out of the way", () => {
  it("is not on the user's undo stack (3z W3)", () => {
    const { doc, ids } = base(3);
    const a = peer(doc, 11),
      b = peer(doc, 22);
    addShot(a, MAKE, ids[0]!, "blank");
    addShot(b, MAKE, ids[0]!, "blank");
    const undo = createUndoManager(a, LOCAL);
    sync(a, b);
    const before = undo.undoStack.length;
    expect(reconcile(a)).toBe(true);
    expect(undo.undoStack.length).toBe(before);
  });

  it("a locked shot: nothing is written and nothing throws (3z W3)", () => {
    const { doc, ids } = base(3);
    const a = peer(doc, 11),
      b = peer(doc, 22);
    addShot(a, MAKE, ids[0]!, "blank");
    addShot(b, MAKE, ids[0]!, "blank");
    sync(a, b);
    setLocked(a, [ids[2]!], true, LOCAL);
    let updates = 0;
    a.on("update", () => updates++);
    expect(reconcile(a)).toBe(false);
    expect(updates).toBe(0);
  });

  it("a board with no tied pages is left as it is (3z W3)", () => {
    const { doc } = base(3);
    let updates = 0;
    doc.on("update", () => updates++);
    expect(reconcile(doc)).toBe(false);
    expect(updates).toBe(0);
  });
});

describe("3z W4: slots from the real frame widths", () => {
  it("a blank shot after a custom-size shot takes that size, with no overlap (3z W4)", () => {
    const { doc, ids } = base(3);
    resizeFrame(doc, ids[1]!, { width: 3000, height: 1200 }, LOCAL);
    const r = addShot(doc, MAKE, ids[1]!, "blank");
    expect(r.ok).toBe(true);
    const fs = frames(doc);
    expect(fs).toHaveLength(4);
    expect(fs[2]).toMatchObject({ id: newId(r), presetId: "custom", width: 3000, height: 1200 });
    expect(framesOverlap(fs)).toBe(false);
    valid(doc);
  });

  it("a reorder of mixed sizes does not overlap (3z W4)", () => {
    const { doc, ids } = base(3);
    resizeFrame(doc, ids[1]!, { width: 600, height: 1080 }, LOCAL);
    resizeFrame(doc, ids[2]!, { width: 3800, height: 1080 }, LOCAL);
    expect(reorderShots(doc, MAKE, [ids[2]!, ids[0]!, ids[1]!]).ok).toBe(true);
    valid(doc);
  });

  it("an equal-width board keeps today's positions (3z W4)", () => {
    const { doc, ids } = base(3);
    reorderShots(doc, MAKE, [ids[2]!, ids[0]!, ids[1]!]);
    expect(frames(doc).map((f) => f.left)).toEqual([0, STEP, 2 * STEP]);
    addShot(doc, MAKE, ids[0]!, "blank");
    expect(frames(doc).map((f) => f.left)).toEqual([0, STEP, 2 * STEP, 3 * STEP]);
  });
});

describe("3z reconcile follow-up: no shot content is lost or renamed", () => {
  /** Every shot's content, keyed by frame id: name, shot keys, and each node with its offset in the frame. */
  function content(d: Y.Doc) {
    const nodes = d.getMap("artboards");
    return Object.fromEntries(
      frames(d).map((f) => {
        const kids = frameChildIds(d, f.id).map((id) => {
          const { left, top, ...rest } = (nodes.get(id) as Y.Map<unknown>).toJSON() as Record<string, unknown> & { left: number; top: number };
          return { ...rest, dx: left - f.left, dy: top - f.top };
        });
        const { shotCaption, shotType, shotCamera, shotDurationS, shotTransition } = f as unknown as Record<string, unknown>;
        return [f.id, { name: f.name, width: f.width, height: f.height, shotCaption, shotType, shotCamera, shotDurationS, shotTransition, kids }];
      }),
    );
  }

  for (const [ca, cb] of [
    [11, 22],
    [22, 11],
  ] as const) {
    it(`named shots, captions, keys, stills and text survive with their offsets (${ca}/${cb}) (3z reconcile)`, () => {
      const { doc, ids } = base(3, [3, 2, 4]);
      rename(doc, ids[2]!, "Chase", LOCAL);
      setShot(doc, ids[1]!, { shotCaption: "Door bursts open", shotType: "wide", shotCamera: "push-in", shotTransition: "fade" }, LOCAL);
      addText(doc, { frameId: ids[1]!, text: "INT. HALL", x: 40, y: 30, width: 400, height: 60 }, LOCAL);
      addLayer(doc, { frameId: ids[2]!, x: 0, y: 0, width: 1920, height: 1080, itemId: "i_still", itemKind: "image", media: { root: "store", path: "uploads/x.png" }, mediaKind: "image", name: "sb.still" }, LOCAL);
      const a = peer(doc, ca),
        b = peer(doc, cb),
        c = peer(doc, 33);
      addShot(a, MAKE, ids[0]!, "blank");
      addShot(c, MAKE, ids[0]!, "blank");
      sync(a, c);
      const before = content(a);
      expect(reconcile(a)).toBe(true);
      const after = content(a);
      // Nothing deleted, nothing renamed, every node at the same place in its frame.
      expect(after).toEqual(before);
      valid(a);
      expect(frames(a).find((f) => f.id === ids[2])!.name).toBe("Chase");
    });

    it(`a person renames an auto-named shot while a reconcile runs on another peer: their name stays (${ca}/${cb}) (3z reconcile)`, () => {
      const { doc, ids } = base(3);
      const a = peer(doc, ca),
        b = peer(doc, cb),
        c = peer(doc, 33);
      addShot(a, MAKE, ids[0]!, "blank");
      addShot(c, MAKE, ids[0]!, "blank");
      sync(a, c);
      sync(b, c);
      // The last shot is "Shot 4" on every peer; a reconcile that renumbered would make it "Shot 5".
      expect(frames(b).find((f) => f.id === ids[2])!.name).toBe("Shot 4");
      expect(reconcile(a)).toBe(true);
      rename(b, ids[2]!, "Chase", LOCAL);
      sync(a, b);
      expect(frames(a).find((f) => f.id === ids[2])!.name).toBe("Chase");
      expect(view(a)).toEqual(view(b));
    });
  }
});
