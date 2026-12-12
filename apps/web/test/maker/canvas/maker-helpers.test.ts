import { addText, createCanvasDoc, createFrame, frameChildren, getFrame, LOCAL } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { FRAME_CHILDREN_MAX, type StashItem } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { frameLocalBox } from "@/maker/node-css";
import { dropIntoFrame } from "@/maker-canvas/drop";
import { headlineSize, insertIntoFrame, newFrame } from "@/maker-canvas/insert";
import { snapBox, SNAP_PX } from "@/maker-canvas/snap";
import { readMakerNodes } from "@/maker-canvas/useMakerNodes";

const frameBox = { left: 0, top: 0, width: 1000, height: 1000 };

describe("snapBox", () => {
  it("snaps an edge or centre to the frame within the screen threshold and reports the guide", () => {
    const r = snapBox({ left: 4, top: 300, width: 200, height: 100 }, frameBox, [], 1);
    expect(r.box.left).toBe(0);
    expect(r.guides).toEqual([{ axis: "x", at: 0 }]);
    const c = snapBox({ left: 398, top: 447, width: 200, height: 100 }, frameBox, [], 1);
    expect([c.box.left, c.box.top]).toEqual([400, 450]);
    expect(c.guides.map((g) => g.axis).sort()).toEqual(["x", "y"]);
  });

  it("keeps the box when nothing is near, and scales the threshold with zoom", () => {
    const far = snapBox({ left: 100, top: 100, width: 50, height: 50 }, frameBox, [], 1);
    expect(far.box).toEqual({ left: 100, top: 100, width: 50, height: 50 });
    expect(far.guides).toEqual([]);
    // At zoom 0.5 the threshold is 2 * SNAP_PX world px.
    const zoomed = snapBox({ left: SNAP_PX * 2 - 1, top: 100, width: 50, height: 50 }, frameBox, [], 0.5);
    expect(zoomed.box.left).toBe(0);
  });

  it("snaps to sibling edges", () => {
    const r = snapBox({ left: 303, top: 100, width: 50, height: 50 }, frameBox, [{ left: 100, top: 600, width: 200, height: 50 }], 1);
    expect(r.box.left).toBe(300);
  });
});

describe("insertIntoFrame and newFrame", () => {
  it("toolbar text on a no-fill frame is near-black: no fill draws white (3z BLOCK 1)", () => {
    const doc = createCanvasDoc();
    const id = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, LOCAL);
    const t = insertIntoFrame(doc, getFrame(doc, id)!, "text", LOCAL);
    expect(frameChildren(doc, id).find((n) => n.id === t)).toMatchObject({ color: "#0e0e0e" });
  });
  it("adds each kind inside the frame with ink that reads on the background", () => {
    const doc = createCanvasDoc();
    const id = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, background: "#fdfdfd" }, LOCAL);
    const f = getFrame(doc, id)!;
    for (const k of ["text", "rect", "ellipse", "line", "swatch"] as const) insertIntoFrame(doc, f, k, LOCAL);
    const kids = frameChildren(doc, id);
    expect(kids.map((k) => k.type)).toEqual(["text", "shape", "shape", "shape", "swatch"]);
    const text = kids[0]!;
    expect(text.type === "text" && text.color).toBe("#0e0e0e");
    expect(text.type === "text" && text.fontSize).toBe(headlineSize(f));
    for (const k of kids) {
      const b = frameLocalBox(f, k);
      expect(b.left).toBeGreaterThanOrEqual(0);
      expect(b.top).toBeGreaterThanOrEqual(0);
      expect(b.left + b.width).toBeLessThanOrEqual(f.width);
      expect(b.top + b.height).toBeLessThanOrEqual(f.height);
    }
  });

  it("makes a frame of a preset at a free spot, named by make type and preset", () => {
    const doc = createCanvasDoc();
    const a = newFrame(doc, "site", "site-desktop", { x: 0, y: 0 }, LOCAL);
    const b = newFrame(doc, "site", "site-phone", { x: 0, y: 0 }, LOCAL);
    const fa = getFrame(doc, a)!;
    const fb = getFrame(doc, b)!;
    expect([fa.width, fa.height, fa.name, fa.background]).toEqual([1440, 900, "Site · Desktop 1440", "#fdfdfd"]);
    expect([fb.width, fb.height]).toEqual([390, 844]);
    // No overlap between the two frames.
    const overlap = Math.abs(fa.left - fb.left) < (fa.width + fb.width) / 2 && Math.abs(fa.top - fb.top) < (fa.height + fb.height) / 2;
    expect(overlap).toBe(false);
    expect(() => newFrame(doc, "ad", "site-phone", { x: 0, y: 0 }, LOCAL)).toThrow(/unknown preset/);
  });
});

describe("dropIntoFrame", () => {
  it("turns a local image into a layer, a palette into swatches, and reports what it skipped", () => {
    const doc = createCanvasDoc();
    const id = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0 }, LOCAL);
    const img = (id: string, title: string, media: unknown) => ({ ...FIXTURES.image, id, title, cover: null, payload: { media, width: 1600, height: 1200 } }) as unknown as StashItem;
    const local = img("img-local", "Local", { root: "store", path: "uploads/a.jpg" });
    const remote = img("img-remote", "Far away", { root: "remote", url: "https://example.com/a.jpg" });
    const r = dropIntoFrame(doc, id, [local, FIXTURES.palette, remote], { x: 0, y: 0 });
    const kids = frameChildren(doc, id);
    expect(kids.some((k) => k.type === "layer" && k.itemId === "img-local")).toBe(true);
    expect(kids.filter((k) => k.type === "swatch").length).toBeGreaterThan(0);
    expect(r.ids.length).toBe(kids.length);
    expect(r.skipped.map((s) => s.title)).toContain("Far away");
  });

  it("skips the entire palette when only two of four swatches fit", () => {
    const doc = createCanvasDoc();
    const frameId = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Full" }, LOCAL);
    for (let i = 0; i < FRAME_CHILDREN_MAX - 2; i++) {
      addText(doc, { frameId, text: `L${i}`, x: 0, y: 0, width: 50, height: 20 }, LOCAL);
    }
    const swatches = ["#111111", "#222222", "#333333", "#444444"].map((hex) => ({ name: hex, hex, role: null, usage: null }));
    const palette: StashItem = { ...FIXTURES.palette, kind: "palette", payload: { swatches } };
    const before = frameChildren(doc, frameId).length;
    const res = dropIntoFrame(doc, frameId, [palette], { x: 0, y: 0 });
    const after = frameChildren(doc, frameId).length;
    expect({ reportedIds: res.ids.length, addedToDoc: after - before }).toEqual({ reportedIds: 0, addedToDoc: 0 });
    expect(res.skipped.map((s) => s.itemId)).toEqual([palette.id]);

    const fits = { ...palette, payload: { swatches: swatches.slice(0, 2) } };
    expect(dropIntoFrame(doc, frameId, [fits], { x: 0, y: 0 }).ids).toHaveLength(2);
    expect(frameChildren(doc, frameId)).toHaveLength(FRAME_CHILDREN_MAX);
  });

  it("refuses a frame that is gone", () => {
    expect(() => dropIntoFrame(createCanvasDoc(), "nope", [], { x: 0, y: 0 })).toThrow(/gone/);
  });
});

describe("readMakerNodes", () => {
  it("lists frames with their layers back to front, and is empty without frames", () => {
    const doc = createCanvasDoc();
    expect(readMakerNodes(doc).frames).toEqual([]);
    const id = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, LOCAL);
    const t = insertIntoFrame(doc, getFrame(doc, id)!, "text", LOCAL);
    const s = insertIntoFrame(doc, getFrame(doc, id)!, "rect", LOCAL);
    const m = readMakerNodes(doc);
    expect(m.frames.map((f) => f.id)).toEqual([id]);
    expect(m.children.get(id)!.map((k) => k.id)).toEqual([t, s]);
    expect(m.byId.size).toBe(3);
  });
});
