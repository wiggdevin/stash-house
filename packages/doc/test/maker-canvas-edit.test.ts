/** Maker-A editing ops: frame resize and presets, text edits, frame hit tests, layer order, layout and palettes. */
import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import {
  addLayer,
  addShape,
  addText,
  applyPalette,
  contrast,
  createCanvasDoc,
  createFrame,
  duplicate,
  frameAt,
  frameChildren,
  getFrame,
  layoutBoxes,
  layoutFrame,
  listFrames,
  paletteRoles,
  reorderInFrame,
  resizeFrame,
  setBounds,
  setText,
  updateProblem,
} from "../src/index.ts";

const U = "local-user" as const;
const A = "agent:chat" as const;

/** Every write here must pass the sync gate a server runs on it. */
function gated(doc: Y.Doc, fn: () => void) {
  const server = new Y.Doc();
  Y.applyUpdate(server, Y.encodeStateAsUpdate(doc));
  const before = Y.encodeStateVector(doc);
  fn();
  expect(updateProblem(server, Y.encodeStateAsUpdate(doc, before))).toBeNull();
}

function frame(doc: Y.Doc, presetId = "ad-square") {
  return createFrame(doc, { makeType: "ad", presetId, x: 0, y: 0 }, U);
}
const local = (doc: Y.Doc, fid: string, id: string) => {
  const f = getFrame(doc, fid)!;
  const n = frameChildren(doc, fid).find((c) => c.id === id)!;
  return { x: n.left - n.width / 2 - (f.left - f.width / 2), y: n.top - n.height / 2 - (f.top - f.height / 2), w: n.width, h: n.height };
};

describe("resizeFrame", () => {
  it("applies a preset of the same make type and keeps the top-left corner", () => {
    const doc = createCanvasDoc();
    const fid = frame(doc);
    const t = addText(doc, { frameId: fid, text: "Hi", x: 10, y: 20, width: 300, height: 60 }, U);
    const before = getFrame(doc, fid)!;
    resizeFrame(doc, fid, { presetId: "ad-story" }, U);
    const f = getFrame(doc, fid)!;
    expect([f.width, f.height, f.presetId]).toEqual([1080, 1920, "ad-story"]);
    expect(f.left - f.width / 2).toBe(before.left - before.width / 2);
    expect(f.top - f.height / 2).toBe(before.top - before.height / 2);
    expect(local(doc, fid, t)).toMatchObject({ x: 10, y: 20 });
  });
  it("refuses another make type's preset and marks a free size custom", () => {
    const doc = createCanvasDoc();
    const fid = frame(doc);
    expect(() => resizeFrame(doc, fid, { presetId: "site-phone" }, U)).toThrow(/is for site/);
    resizeFrame(doc, fid, { width: 900, height: 500 }, U);
    expect(getFrame(doc, fid)).toMatchObject({ width: 900, height: 500, presetId: "custom" });
  });
  it("gives a site frame the three device sizes", () => {
    const doc = createCanvasDoc();
    const fid = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, U);
    const sizes = ["site-desktop", "site-tablet", "site-phone"].map((p) => (resizeFrame(doc, fid, { presetId: p }, U), getFrame(doc, fid)!.width));
    expect(sizes).toEqual([1440, 820, 390]);
  });
  it("leaves a locked frame alone", () => {
    const doc = createCanvasDoc();
    const fid = frame(doc);
    doc.getMap("artboards").get(fid) instanceof Y.Map && (doc.getMap("artboards").get(fid) as Y.Map<unknown>).set("locked", true);
    resizeFrame(doc, fid, { presetId: "ad-story" }, U);
    expect(getFrame(doc, fid)!.height).toBe(1080);
  });
});

describe("setBounds on a frame", () => {
  it("clamps to the frame edge limit and turns the preset custom", () => {
    const doc = createCanvasDoc();
    const fid = frame(doc);
    setBounds(doc, fid, { width: 99999, height: 1080 }, U);
    expect(getFrame(doc, fid)).toMatchObject({ width: 8192, presetId: "custom" });
  });
});

describe("duplicate a frame", () => {
  it("places the copy beside the source with its layers in the same frame-local spots, unlinked from the make", () => {
    const doc = createCanvasDoc();
    const fid = frame(doc);
    const t = addText(doc, { frameId: fid, text: "Hi", x: 10, y: 20, width: 300, height: 60 }, U);
    const [copy] = duplicate(doc, [fid], U);
    const f = getFrame(doc, copy!)!;
    expect(f.left).toBe(1080 + 80);
    expect(f.top).toBe(0);
    expect(f.makeId).toBeNull();
    const kid = frameChildren(doc, copy!)[0]!;
    expect(local(doc, copy!, kid.id)).toEqual(local(doc, fid, t));
  });
});

describe("setText", () => {
  it("replaces text in one step and keeps the auto name in step", () => {
    const doc = createCanvasDoc();
    const fid = frame(doc);
    const t = addText(doc, { frameId: fid, text: "Old", width: 300, height: 60 }, U);
    setText(doc, t, "New headline", U);
    expect(frameChildren(doc, fid)[0]).toMatchObject({ text: "New headline", name: "New headline" });
  });
  it("keeps a name the user set and refuses a non-text node", () => {
    const doc = createCanvasDoc();
    const fid = frame(doc);
    const t = addText(doc, { frameId: fid, text: "Old", width: 300, height: 60, name: "Headline" }, U);
    setText(doc, t, "New", U);
    expect(frameChildren(doc, fid)[0]!.name).toBe("Headline");
    const s = addShape(doc, { frameId: fid, shape: "rect", width: 10, height: 10 }, U);
    expect(() => setText(doc, s, "x", U)).toThrow(/text node/);
  });
});

describe("frameAt", () => {
  it("returns the front-most unlocked frame under a world point", () => {
    const doc = createCanvasDoc();
    const a = frame(doc);
    const b = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 200, y: 0 }, U);
    expect(frameAt(doc, 300, 0)?.id).toBe(b);
    expect(frameAt(doc, -500, 0)?.id).toBe(a);
    expect(frameAt(doc, 5000, 0)).toBeNull();
    expect(listFrames(doc)).toHaveLength(2);
  });
});

describe("reorderInFrame", () => {
  it("moves a layer to the front, back and one step", () => {
    const doc = createCanvasDoc();
    const fid = frame(doc);
    const [a, b, c] = ["a", "b", "c"].map((n) => addShape(doc, { frameId: fid, shape: "rect", width: 10, height: 10, name: n }, U));
    const names = () => frameChildren(doc, fid).map((n) => n.name).join("");
    reorderInFrame(doc, a!, "front", U);
    expect(names()).toBe("bca");
    reorderInFrame(doc, a!, "back", U);
    expect(names()).toBe("abc");
    reorderInFrame(doc, a!, "forward", U);
    expect(names()).toBe("bac");
    reorderInFrame(doc, c!, "backward", U);
    expect(names()).toBe("bca");
    void b;
  });
});

describe("layout", () => {
  it("stacks vertically inside the padding, centred, in reading order", () => {
    const doc = createCanvasDoc();
    const fid = frame(doc);
    const second = addShape(doc, { frameId: fid, shape: "rect", x: 0, y: 500, width: 200, height: 100 }, U);
    const first = addText(doc, { frameId: fid, text: "Top", x: 0, y: 0, width: 300, height: 60 }, U);
    gated(doc, () => layoutFrame(doc, fid, "stack-vertical", { gap: 20, padding: 40 }, U));
    const t = local(doc, fid, first);
    const s = local(doc, fid, second);
    expect(t.w).toBe(1000);
    expect(t.x).toBe(40);
    expect(s.y).toBe(t.y + 60 + 20);
    expect(s.x + s.w / 2).toBe(540);
  });
  it("lays a grid out row by row and fits each node in its cell", () => {
    const boxes = layoutBoxes({ width: 1000, height: 1000 }, ["a", "b", "c", "d"].map((id) => ({ id, type: "shape" as const, width: 2000, height: 1000 })), "grid", 0, 0);
    expect(boxes.get("a")).toEqual({ x: 0, y: 125, w: 500, h: 250 });
    expect(boxes.get("d")!.x).toBe(500);
  });
  it("covers the frame with the back-most layer and sends it to the back", () => {
    const doc = createCanvasDoc();
    const fid = frame(doc);
    const t = addText(doc, { frameId: fid, text: "Over", width: 300, height: 60 }, U);
    const l = addLayer(doc, { frameId: fid, itemId: "i1", itemKind: "image", media: { root: "store", path: "uploads/a.jpg" }, mediaKind: "image", width: 100, height: 100, fit: "contain" }, U);
    const moved = layoutFrame(doc, fid, "background-cover", {}, U);
    expect(moved).toEqual([l]);
    expect(frameChildren(doc, fid).map((n) => n.id)).toEqual([l, t]);
    expect(local(doc, fid, l)).toEqual({ x: 0, y: 0, w: 1080, h: 1080 });
    expect(frameChildren(doc, fid)[0]).toMatchObject({ fit: "cover" });
  });
  it("skips locked layers and defaults its spacing from the frame size", () => {
    const doc = createCanvasDoc();
    const fid = frame(doc);
    const a = addShape(doc, { frameId: fid, shape: "rect", x: 5, y: 5, width: 100, height: 100 }, U);
    (doc.getMap("artboards").get(a) as Y.Map<unknown>).set("locked", true);
    const b = addShape(doc, { frameId: fid, shape: "rect", x: 5, y: 5, width: 100, height: 100 }, U);
    expect(layoutFrame(doc, fid, "center", {}, U)).toEqual([b]);
    expect(local(doc, fid, a)).toMatchObject({ x: 5, y: 5 });
    expect(local(doc, fid, b)).toMatchObject({ x: 490, y: 490 });
  });
});

describe("palette", () => {
  it("picks background first, the best-contrast text and the rest as accents", () => {
    expect(paletteRoles(["#111111", "#f5e6c8", "#c2410c"])).toEqual({ background: "#111111", text: "#f5e6c8", accents: ["#c2410c"] });
  });
  it("falls back to off-white or near-black when no colour is readable", () => {
    const r = paletteRoles(["#777777", "#7a7a7a"]);
    expect(["#fdfdfd", "#0e0e0e"]).toContain(r.text);
    expect(contrast(r.text, r.background)).toBeGreaterThan(contrast("#7a7a7a", r.background));
    expect(paletteRoles(["#ffffff"]).text).toBe("#0e0e0e");
  });
  it("recolours the frame, text and shapes in one step and can add a swatch row", () => {
    const doc = createCanvasDoc();
    const fid = frame(doc);
    const t = addText(doc, { frameId: fid, text: "Hi", width: 300, height: 60 }, A);
    const s = addShape(doc, { frameId: fid, shape: "rect", width: 100, height: 100 }, A);
    let res!: ReturnType<typeof applyPalette>;
    gated(doc, () => (res = applyPalette(doc, fid, ["#0E0E0E", "#FDFDFD", "#E11D48"], { addSwatches: true }, A)));
    expect(getFrame(doc, fid)!.background).toBe("#0e0e0e");
    const kids = frameChildren(doc, fid);
    expect(kids.find((k) => k.id === t)).toMatchObject({ color: "#fdfdfd" });
    expect(kids.find((k) => k.id === s)).toMatchObject({ fill: "#e11d48" });
    expect(res.added).toHaveLength(3);
    expect(kids.filter((k) => k.type === "swatch").map((k) => (k as { swatchRole: string }).swatchRole)).toEqual(["background", "text", "accent"]);
  });
});
