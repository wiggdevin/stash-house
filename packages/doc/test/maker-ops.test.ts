import { generateNKeysBetween } from "fractional-indexing";
import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import { FRAME_NO_FILL } from "@stash/schema";
import {
  addLayer, addShape, addSwatch, addText, agentEditRefusal, applyPalette, contrast,
  createCanvasDoc, createFrame, createSection, createUndoManager, duplicate, entityProblem,
  fitLayerBox, fontOf, frameAt, frameChildren, getFrame, joinMake, layerBindingProblem,
  layerMediaOptions, layerSourceFor, layoutBoxes, layoutFrame, listFrames, listItemNodes,
  makeFrames, moveBy, paletteOf, paletteRoles, placeItem, remove, reorderInFrame, resizeFrame,
  restoreFrameMake, setAnim, setBounds, setFrameMake, setLink, setLocked, setPages, setParent,
  setShot, setStyle, setText, setTiming, updateProblem, uuidv7, type LayerSourceItem, type OpOrigin,
} from "../src/index.ts";
import { arts, cloneDoc, gateOf, U } from "./helpers.ts";

const A = "agent:chat" as const;
const M1 = `m_${"1".repeat(32)}`, M2 = `m_${"2".repeat(32)}`;
const adFrame = (doc: Y.Doc, origin: OpOrigin = U, presetId = "ad-portrait", x = 540, y = 675) =>
  createFrame(doc, { makeType: "ad", presetId, x, y }, origin);
const local = (doc: Y.Doc, fid: string, id: string) => {
  const f = getFrame(doc, fid)!, n = frameChildren(doc, fid).find((c) => c.id === id)!;
  return { x: n.left - n.width / 2 - (f.left - f.width / 2), y: n.top - n.height / 2 - (f.top - f.height / 2), w: n.width, h: n.height };
};
const gated = (doc: Y.Doc, fn: () => void) => {
  const server = cloneDoc(doc), sv = Y.encodeStateVector(doc);
  fn();
  expect(updateProblem(server, Y.encodeStateAsUpdate(doc, sv))).toBeNull();
};

describe("frames, createFrame id, restoreFrameMake & default text color", () => {
  it("takes preset size, stamps agent createdBy, supports caller id in one tx/undo, refuses bad presets/duplicate ids", () => {
    const doc = createCanvasDoc();
    const f = adFrame(doc), af = adFrame(doc, A);
    expect(getFrame(doc, f)).toMatchObject({ width: 1080, height: 1350, makeType: "ad", presetId: "ad-portrait", makeId: null });
    expect(getFrame(doc, f)!.createdBy).toBeUndefined();
    expect(getFrame(doc, af)!.createdBy).toBe(A);
    expect(() => createFrame(doc, { makeType: "clip", presetId: "ad-square", x: 0, y: 0 }, U)).toThrow(/preset/);
    expect(() => createFrame(doc, { makeType: "board", x: 0, y: 0 }, U)).toThrow(/width and height/);
    expect(listItemNodes(doc)).toHaveLength(0);
    const id = uuidv7(), undo = createUndoManager(doc, A);
    let txs = 0;
    doc.on("afterTransaction", (t) => void (t.origin === A && txs++));
    expect(createFrame(doc, { id, makeType: "site", presetId: "site-desktop", x: 10, y: 20, makeId: M1 }, A)).toBe(id);
    expect(txs).toBe(1);
    expect(getFrame(doc, id)).toMatchObject({ id, makeId: M1, left: 10, top: 20, createdBy: A });
    expect(() => createFrame(doc, { id, makeType: "site", presetId: "site-desktop", x: 3000, y: 0, makeId: M2 }, A)).toThrow(/already/);
    undo.undo();
    expect(getFrame(doc, id)).toBeNull();
  });
  it("restoreFrameMake reverts only keys still matching wrote, ignores locked/missing frames, keeps peer edits", () => {
    const wrote = { makeId: M1, page: 0, shotCaption: "a", shotType: "close", shotCamera: "pan", shotDurationS: 3 } as const;
    const setup = () => {
      const doc = createCanvasDoc();
      const f = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: 0, y: 0, background: "#151515" }, U);
      setShot(doc, f, { shotCaption: "old", shotTransition: "fade" }, U);
      const before = getFrame(doc, f)!;
      joinMake(doc, f, M1, 0, A);
      setShot(doc, f, { shotCaption: "a", shotType: "close", shotCamera: "pan", shotDurationS: 3 }, A);
      return { doc, f, before };
    };
    const s1 = setup();
    setLocked(s1.doc, [s1.f], true, U);
    expect(restoreFrameMake(s1.doc, s1.f, wrote, s1.before, A)).toEqual([]);
    expect({ ...getFrame(s1.doc, s1.f)!, locked: false }).toEqual(s1.before);
    expect(Object.keys(getFrame(s1.doc, s1.f)!)).not.toContain("shotType");
    const s2 = setup();
    setShot(s2.doc, s2.f, { shotCaption: "user edit", shotTransition: "cut" }, U);
    setFrameMake(s2.doc, s2.f, M2, U);
    expect(restoreFrameMake(s2.doc, s2.f, wrote, s2.before, A).sort()).toEqual(["makeId", "shotCaption"]);
    expect(getFrame(s2.doc, s2.f)).toMatchObject({ makeId: M2, shotCaption: "user edit", shotTransition: "cut" });
    expect(restoreFrameMake(s2.doc, "nope", { makeId: M1 }, { makeId: null }, A)).toEqual([]);
  });
  it("default text colour contrasts with frame fill and keeps explicit colours", () => {
    const colorFor = (background: string | null, color?: string) => {
      const doc = createCanvasDoc();
      const f = createFrame(doc, { makeType: "motion", presetId: "motion-wide", x: 0, y: 0, ...(background ? { background } : {}) }, U);
      const t = addText(doc, { frameId: f, text: "Launch", width: 600, height: 120, ...(color ? { style: { color } } : {}) }, U);
      return (frameChildren(doc, f).find((n) => n.id === t) as { color: string }).color;
    };
    expect(colorFor(null)).toBe("#0e0e0e");
    expect(contrast("#0e0e0e", FRAME_NO_FILL)).toBeGreaterThan(4.5);
    expect(colorFor("#111111")).toBe("#fdfdfd");
    expect(colorFor(null, "#fdfdfd")).toBe("#fdfdfd");
  });
});

describe("native nodes, setStyle, move, duplicate, setParent & agent authority", () => {
  it("converts local coords, validates styles atomically, moves locked layers with frame, duplicates & sets parent", () => {
    const doc = createCanvasDoc(), f = adFrame(doc);
    const t = addText(doc, { frameId: f, text: "Hello", x: 100, y: 200, width: 400, height: 60, style: { fontSize: 64, color: "#0e0e0e" } }, U);
    expect(frameChildren(doc, f)[0]).toMatchObject({ id: t, type: "text", left: 300, top: 230, fontSize: 64, color: "#0e0e0e", parentId: f });
    expect(() => addText(doc, { frameId: f, text: "x", width: 10, height: 10, style: { fill: "#ffffff" } }, U)).toThrow(/fill/);
    expect(() => addShape(doc, { frameId: "nope", shape: "rect", width: 10, height: 10 }, U)).toThrow(/not found/);
    const s = addShape(doc, { frameId: f, shape: "rect", width: 100, height: 100 }, U);
    expect(setStyle(doc, [s], { fill: "#ff0000", radius: 12 }, U)).toEqual([s]);
    expect(frameChildren(doc, f).find((n) => n.id === s)).toMatchObject({ fill: "#ff0000", radius: 12 });
    expect(() => setStyle(doc, [s], { fontSize: 20 }, U)).toThrow(/fontSize/);
    expect(() => setStyle(doc, [t, "missing"], { color: "#112233" }, U)).toThrow(/not a frame/);
    expect(frameChildren(doc, f).find((n) => n.id === t)).toMatchObject({ color: "#0e0e0e" });
    const sw = addSwatch(doc, { frameId: f, hex: "#fdfdfd", width: 80, height: 80 }, U);
    setLocked(doc, [sw], true, U);
    const before = frameChildren(doc, f).find((n) => n.id === sw)!.left;
    moveBy(doc, [f], 10, 0, U); expect(frameChildren(doc, f).find((n) => n.id === sw)!.left).toBe(before + 10);
    moveBy(doc, [sw], 10, 0, U); expect(frameChildren(doc, f).find((n) => n.id === sw)!.left).toBe(before + 10);
    moveBy(doc, [sw, f], 10, 0, U); moveBy(doc, [f, sw], 10, 0, U);
    expect(frameChildren(doc, f).find((n) => n.id === sw)!.left).toBe(before + 30);
    remove(doc, [sw], U); expect(frameChildren(doc, f).map((n) => n.id)).toContain(sw);
    setLocked(doc, [f], true, U);
    const fLeft = getFrame(doc, f)!.left;
    moveBy(doc, [f], 10, 0, U); expect(getFrame(doc, f)!.left).toBe(fLeft);
    setLocked(doc, [f, sw], false, U);
    const [copy] = duplicate(doc, [f, s], U);
    expect(frameChildren(doc, copy!)).toHaveLength(3);
    expect(getFrame(doc, copy!)!.left).toBe(getFrame(doc, f)!.left + 1080 + 80);
    expect(getFrame(doc, copy!)!.makeId).toBeNull();
    expect(local(doc, copy!, frameChildren(doc, copy!)[0]!.id)).toEqual(local(doc, f, t));
    const long = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "n".repeat(200) }, U);
    expect(getFrame(doc, duplicate(doc, [long], U)[0]!)!.name.length).toBeLessThanOrEqual(200);
    const f2 = adFrame(doc);
    expect(setParent(doc, [t], f2, U)).toEqual([t]);
    expect(() => setParent(doc, [t], null, U)).toThrow(/must be a frame/);
    expect(() => setParent(doc, [f], f2, U)).toThrow(/cannot go inside a frame/);
    const sec = createSection(doc, { left: 0, top: 0 }, U);
    expect(setParent(doc, [f], sec, U)).toEqual([f]);
    const item = placeItem(doc, { itemId: "a", itemKind: "image", x: 0, y: 0 }, U);
    expect(() => setParent(doc, [item], f, U)).toThrow(/cannot go inside a frame/);
    expect(() => placeItem(doc, { itemId: "a", itemKind: "image", x: 0, y: 0, parentId: f }, U)).toThrow(/inside a frame/);
    remove(doc, [f], U);
    expect(getFrame(doc, f)).toBeNull();
    expect(frameChildren(doc, f)).toEqual([]);
  });
  it("agentEditRefusal enforces ownership, selection and lock for frames and native nodes", () => {
    const doc = createCanvasDoc(), A1 = "agent:chat.c1" as const, A2 = "agent:chat.c2" as const;
    const uf = adFrame(doc, U, "ad-square", 0, 0), af = adFrame(doc, A1, "ad-square", 2000, 0);
    const at = addText(doc, { frameId: af, width: 300, height: 60, text: "Hi" }, A1);
    expect(agentEditRefusal(doc, af, A1, [])).toBeNull();
    expect(agentEditRefusal(doc, at, A1, [])).toBeNull();
    expect(agentEditRefusal(doc, at, A2, [])).toMatch(/not made by this agent/);
    expect(agentEditRefusal(doc, uf, A1, [])).toMatch(/not made by this agent/);
    expect(agentEditRefusal(doc, uf, A1, [uf])).toBeNull();
    setLocked(doc, [at], true, U);
    expect(agentEditRefusal(doc, at, A1, [at])).toMatch(/locked/);
  });
});

describe("resizeFrame, setBounds, setText, frameAt, reorderInFrame, layout & palette", () => {
  it("setBounds keeps a thin layer thin, and still holds a card to its smallest edge", () => {
    const doc = createCanvasDoc(), f = adFrame(doc);
    const line = addShape(doc, { frameId: f, shape: "rect", x: 100, y: 100, width: 400, height: 2 }, U), card = placeItem(doc, { itemId: "a", itemKind: "image", x: 5000, y: 0, width: 200, height: 200, cache: { title: "a" } }, U);
    const size = (id: string) => { const n = arts(doc).get(id)!; return [n.get("width"), n.get("height")]; };
    setBounds(doc, line, { left: 300, width: 400, height: 2 }, U);
    expect(size(line)).toEqual([400, 2]);
    setBounds(doc, line, { height: 0 }, U);
    expect(size(line)).toEqual([400, 1]);
    // a frame made thinner than the smallest edge keeps that edge when only the other one changes
    const strip = createFrame(doc, { makeType: "ad", presetId: "custom", width: 200, height: 2, x: 0, y: 0 }, U);
    setBounds(doc, strip, { width: 237, height: 2 }, U);
    expect(size(strip)).toEqual([237, 2]);
    // dragged out and back, it ends where it began
    setBounds(doc, strip, { width: 300, height: 3 }, U); setBounds(doc, strip, { width: 200, height: 2 }, U);
    expect(size(strip)).toEqual([200, 2]);
    setBounds(doc, card, { width: 2, height: 2 }, U);
    expect(size(card)).toEqual([16, 16]);
  });
  it("resizeFrame keeps top-left, applies site device sizes, skips locked, and setBounds clamps edges", () => {
    const doc = createCanvasDoc(), fid = adFrame(doc, U, "ad-square", 0, 0);
    const t = addText(doc, { frameId: fid, text: "Hi", x: 10, y: 20, width: 300, height: 60 }, U);
    const before = getFrame(doc, fid)!;
    resizeFrame(doc, fid, { presetId: "ad-story" }, U);
    const f = getFrame(doc, fid)!;
    expect([f.width, f.height, f.presetId]).toEqual([1080, 1920, "ad-story"]);
    expect([f.left - f.width / 2, f.top - f.height / 2]).toEqual([before.left - before.width / 2, before.top - before.height / 2]);
    expect(local(doc, fid, t)).toMatchObject({ x: 10, y: 20 });
    expect(() => resizeFrame(doc, fid, { presetId: "site-phone" }, U)).toThrow(/is for site/);
    resizeFrame(doc, fid, { width: 900, height: 500 }, U);
    expect(getFrame(doc, fid)).toMatchObject({ width: 900, height: 500, presetId: "custom" });
    setBounds(doc, fid, { width: 99999, height: 1080 }, U);
    expect(getFrame(doc, fid)).toMatchObject({ width: 8192, presetId: "custom" });
    setLocked(doc, [fid], true, U);
    resizeFrame(doc, fid, { presetId: "ad-story" }, U);
    expect(getFrame(doc, fid)!.height).toBe(1080);
    const sf = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, U);
    expect(["site-desktop", "site-tablet", "site-phone"].map((p) => (resizeFrame(doc, sf, { presetId: p }, U), getFrame(doc, sf)!.width))).toEqual([1440, 820, 390]);
  });
  it("setText updates auto name only, frameAt hits front-most unlocked frame, reorderInFrame handles steps & ties", () => {
    const doc = createCanvasDoc(), a = adFrame(doc, U, "ad-square", 0, 0), b = adFrame(doc, U, "ad-square", 200, 0);
    expect(frameAt(doc, 300, 0)?.id).toBe(b);
    expect(frameAt(doc, -500, 0)?.id).toBe(a);
    expect(frameAt(doc, 5000, 0)).toBeNull();
    const t1 = addText(doc, { frameId: a, text: "Old", width: 300, height: 60 }, U);
    const t2 = addText(doc, { frameId: a, text: "Old", width: 300, height: 60, name: "Headline" }, U);
    setText(doc, t1, "New headline", U); setText(doc, t2, "New", U);
    expect(frameChildren(doc, a).find((n) => n.id === t1)).toMatchObject({ text: "New headline", name: "New headline" });
    expect(frameChildren(doc, a).find((n) => n.id === t2)!.name).toBe("Headline");
    const [s1, s2, s3] = ["a", "b", "c"].map((name) => addShape(doc, { frameId: b, shape: "rect", width: 10, height: 10, name }, U));
    expect(() => setText(doc, s1!, "x", U)).toThrow(/text node/);
    const names = () => frameChildren(doc, b).map((n) => n.name).join("");
    reorderInFrame(doc, s1!, "front", U); expect(names()).toBe("bca");
    reorderInFrame(doc, s1!, "back", U); expect(names()).toBe("abc");
    reorderInFrame(doc, s1!, "forward", U); expect(names()).toBe("bac");
    reorderInFrame(doc, s3!, "backward", U); expect(names()).toBe("bca");
    setLocked(doc, [s2!], true, U);
    expect(() => reorderInFrame(doc, s2!, "back", U)).toThrow(/locked/);
    setLocked(doc, [s2!], false, U);
    doc.transact(() => arts(doc).get(s3!)!.set("orderIndex", arts(doc).get(s2!)!.get("orderIndex")));
    reorderInFrame(doc, s1!, "backward", U);
    expect(frameChildren(doc, b).map((n) => n.id).indexOf(s1!)).toBeLessThan(2);
  });
  it("layoutFrame & layoutBoxes arrange stacks, grid, center, background-cover and skip locked layers", () => {
    const doc = createCanvasDoc(), fid = adFrame(doc, U, "ad-square", 0, 0);
    const s = addShape(doc, { frameId: fid, shape: "rect", x: 0, y: 500, width: 200, height: 100 }, U);
    const t = addText(doc, { frameId: fid, text: "Top", x: 0, y: 0, width: 300, height: 60 }, U);
    gated(doc, () => layoutFrame(doc, fid, "stack-vertical", { gap: 20, padding: 40 }, U));
    expect(local(doc, fid, t)).toMatchObject({ x: 40, w: 1000 });
    expect(local(doc, fid, s).y).toBe(local(doc, fid, t).y + 80);
    expect(local(doc, fid, s).x + local(doc, fid, s).w / 2).toBe(540);
    const grid = layoutBoxes({ width: 1000, height: 1000 }, ["a", "b", "c", "d"].map((id) => ({ id, type: "shape" as const, width: 2000, height: 1000 })), "grid", 0, 0);
    expect(grid.get("a")).toEqual({ x: 0, y: 125, w: 500, h: 250 });
    expect(grid.get("d")!.x).toBe(500);
    const l = addLayer(doc, { frameId: fid, itemId: "i1", itemKind: "image", media: { root: "store", path: "uploads/a.jpg" }, mediaKind: "image", width: 100, height: 100, fit: "contain" }, U);
    expect(layoutFrame(doc, fid, "background-cover", {}, U)).toEqual([l]);
    expect(frameChildren(doc, fid)[0]).toMatchObject({ id: l, fit: "cover" });
    expect(local(doc, fid, l)).toEqual({ x: 0, y: 0, w: 1080, h: 1080 });
    setLocked(doc, [s], true, U);
    const sx = local(doc, fid, s).x;
    expect(layoutFrame(doc, fid, "center", {}, U)).not.toContain(s);
    expect(local(doc, fid, s).x).toBe(sx);
    setLocked(doc, [fid], true, U);
    expect(() => layoutFrame(doc, fid, "grid", {}, U)).toThrow(/locked/);
  });
  it("paletteRoles & applyPalette pick contrast roles, validate atomically, and stay idempotent", () => {
    expect(paletteRoles(["#111111", "#f5e6c8", "#c2410c"])).toEqual({ background: "#111111", text: "#f5e6c8", accents: ["#c2410c"] });
    const fb = paletteRoles(["#777777", "#7a7a7a"]);
    expect(["#fdfdfd", "#0e0e0e"]).toContain(fb.text);
    expect(contrast(fb.text, fb.background)).toBeGreaterThan(contrast("#7a7a7a", fb.background));
    expect(paletteRoles(["#ffffff"]).text).toBe("#0e0e0e");
    const doc = createCanvasDoc(), fid = adFrame(doc, A, "ad-square", 0, 0);
    const t = addText(doc, { frameId: fid, text: "Hi", width: 300, height: 60 }, A);
    const s = addShape(doc, { frameId: fid, shape: "rect", width: 100, height: 100 }, A);
    const before = JSON.stringify(frameChildren(doc, fid));
    expect(() => applyPalette(doc, fid, ["#101010", "not-a-colour"], { addSwatches: true }, U)).toThrow();
    expect(JSON.stringify(frameChildren(doc, fid))).toBe(before);
    let res!: ReturnType<typeof applyPalette>;
    gated(doc, () => (res = applyPalette(doc, fid, ["#0E0E0E", "#FDFDFD", "#E11D48"], { addSwatches: true }, A)));
    expect(getFrame(doc, fid)!.background).toBe("#0e0e0e");
    expect(frameChildren(doc, fid).find((k) => k.id === t)).toMatchObject({ color: "#fdfdfd" });
    expect(frameChildren(doc, fid).find((k) => k.id === s)).toMatchObject({ fill: "#e11d48" });
    expect(res.added).toHaveLength(3);
    expect(frameChildren(doc, fid).filter((k) => k.type === "swatch").map((k) => (k as { swatchRole: string }).swatchRole)).toEqual(["background", "text", "accent"]);
    expect(applyPalette(doc, fid, ["#0e0e0e", "#fdfdfd", "#e11d48"], { addSwatches: true }, U).added).toEqual([]);
    expect(applyPalette(doc, fid, ["#0E0E0E", "#22C55E"], { addSwatches: true }, U).added).toHaveLength(1);
    setLocked(doc, [fid], true, U);
    expect(() => applyPalette(doc, fid, ["#101010", "#f0f0f0"], {}, U)).toThrow(/locked/);
  });
});

describe("layer sources, binding & sync gate", () => {
  const lib = (path: string) => ({ root: "library" as const, path });
  const mk = (o: Partial<LayerSourceItem> & Pick<LayerSourceItem, "kind">): LayerSourceItem => ({ id: "i1", title: "T", cover: null, assets: [], payload: {}, ...o });
  it("layerSourceFor, fitLayerBox, paletteOf, fontOf, layerMediaOptions & layerBindingProblem", () => {
    expect(layerSourceFor(mk({ kind: "image", payload: { media: lib("a.png"), width: 10, height: 20 } }))).toMatchObject({ media: lib("a.png"), mediaKind: "image", width: 10, height: 20 });
    expect(layerSourceFor(mk({ kind: "gif", payload: { media: lib("a.gif") } }))).toMatchObject({ mediaKind: "image", width: null });
    expect(layerSourceFor(mk({ kind: "video", payload: { media: lib("a.mp4") } }))).toMatchObject({ mediaKind: "video" });
    expect(layerSourceFor(mk({ kind: "link", cover: { media: lib("c.jpg"), width: 5, height: 5 } }))).toMatchObject({ media: lib("c.jpg"), part: null });
    expect(layerSourceFor(mk({ kind: "link" }))).toMatch(/no image/);
    expect(layerSourceFor(mk({ kind: "image", payload: { media: { root: "remote", url: "https://x.test/a.png" } } }))).toMatch(/remote/);
    const kit = mk({
      id: "img-1", kind: "image", cover: { media: lib("media/cover.jpg"), width: 10, height: 10 },
      payload: { media: lib("media/a.jpg"), width: 100, height: 50 },
      assets: [
        { kind: "video", media: lib("media/clip.mp4"), poster: lib("media/clip.jpg"), width: 1, height: 1 },
        { kind: "svg", media: lib("s.svg"), poster: lib("s.svg.png"), width: 1, height: 1 },
        { kind: "pdf", media: lib("p.pdf"), poster: null, width: null, height: null },
      ],
    });
    expect(layerSourceFor(kit, "assets[0]")).toMatchObject({ mediaKind: "video", part: "assets[0]" });
    expect(layerSourceFor(kit, "assets[1]")).toMatchObject({ media: lib("s.svg.png"), mediaKind: "image" });
    expect(layerSourceFor(kit, "assets[2]")).toMatch(/no image or video/);
    expect(layerSourceFor(kit, "cover")).toMatchObject({ media: lib("media/cover.jpg"), part: "cover" });
    expect(layerSourceFor(kit, "weird")).toMatch(/not assets/);
    expect(layerMediaOptions(kit, null)).toEqual([{ media: lib("media/a.jpg"), mediaKind: "image" }, { media: lib("media/cover.jpg"), mediaKind: "image" }]);
    expect(layerMediaOptions(kit, "assets[0]")).toEqual([{ media: lib("media/clip.mp4"), mediaKind: "video" }, { media: lib("media/clip.jpg"), mediaKind: "image" }]);
    expect(typeof layerMediaOptions(kit, "payload")).toBe("string");
    const binding = { itemId: "img-1", itemKind: "image" as const, part: null, media: lib("media/a.jpg"), mediaKind: "image" as const };
    expect(layerBindingProblem(binding, kit)).toBeNull();
    expect(layerBindingProblem({ ...binding, part: "cover", media: lib("media/cover.jpg") }, kit)).toBeNull();
    expect(layerBindingProblem({ ...binding, media: lib("media/b.jpg") }, kit)).toMatch(/not the media of item img-1/);
    expect(layerBindingProblem({ ...binding, mediaKind: "video" }, kit)).toMatch(/not the media/);
    expect(layerBindingProblem({ ...binding, itemKind: "video" }, kit)).toMatch(/is a video, the item is a image/);
    expect(layerBindingProblem(binding, { ...kit, id: "img-2" })).toMatch(/names img-1 but the item is img-2/);
    expect(layerBindingProblem(binding, null)).toMatch(/was not found/);
    expect(fitLayerBox({ width: 1000, height: 1000 }, 2000, 1000)).toEqual({ x: 200, y: 350, width: 600, height: 300 });
    expect(fitLayerBox({ width: 1000, height: 1000 }, 100, 50)).toEqual({ x: 450, y: 475, width: 100, height: 50 });
    expect(paletteOf(mk({ kind: "palette", payload: { swatches: [{ hex: "#AABBCC" }, { hex: "#aabbcc" }, { hex: "bad" }] } }))).toEqual(["#aabbcc"]);
    expect(paletteOf(mk({ kind: "design-kit", payload: { palette: [{ hex: "#000000" }] } }))).toEqual(["#000000"]);
    expect(paletteOf(mk({ kind: "image" }))).toEqual([]);
    expect(fontOf(mk({ kind: "font-family", payload: { family: "Inter", files: [{}] } }))).toEqual({ fontItemId: "i1", fontFamily: "Inter" });
    expect(fontOf(mk({ kind: "font-family", payload: { family: "Inter", files: [] } }))).toBeNull();
    expect(fontOf(mk({ kind: "image" }))).toBeNull();
  });
  it("sync gate enforces maker schemas, path safety, child cap, delete cascade and item bindings", () => {
    const server = createCanvasDoc(), fid = adFrame(server);
    const shape = { id: "s1", type: "shape", name: "s", orderIndex: "a1", left: 0, top: 0, width: 10, height: 10, scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false, shape: "rect", fill: null, stroke: null, strokeWidth: 0, radius: 0 };
    const putRaw = (fields: Record<string, unknown>) => gateOf(server, (p) => p.transact(() => {
      const m = new Y.Map<unknown>();
      for (const [k, v] of Object.entries(fields)) m.set(k, v);
      p.getMap("artboards").set(fields.id as string, m);
    }));
    expect(putRaw({ ...shape, parentId: fid })).toBeNull();
    expect(putRaw({ ...shape, parentId: "nope" })).toMatch(/must be a frame/);
    expect(putRaw({ ...shape, parentId: fid, fill: "red" })).toMatch(/fill/);
    expect(putRaw({ ...shape, parentId: fid, orderIndex: "not a key!" })).toMatch(/ordering key/);
    expect(gateOf(server, (p) => p.getMap("artboards").set("s2", { ...shape, id: "s2", parentId: fid }))).toMatch(/not a Y.Map/);
    const keys = generateNKeysBetween(null, null, 401);
    const fillN = (n: number) => gateOf(server, (p) => p.transact(() => {
      for (let i = 0; i < n; i++) {
        const m = new Y.Map<unknown>();
        for (const [k, v] of Object.entries({ ...shape, id: `k${i}-${n}`, orderIndex: keys[i]!, parentId: fid })) m.set(k, v);
        p.getMap("artboards").set(`k${i}-${n}`, m);
      }
    }));
    expect(fillN(400)).toBeNull();
    expect(fillN(401)).toMatch(/at most 400/);
    addText(server, { frameId: fid, text: "Hi", width: 100, height: 40 }, U);
    expect(gateOf(server, (p) => p.getMap("artboards").delete(fid))).toMatch(/must be a frame/);
    expect(gateOf(server, (p) => remove(p, [fid], U))).toBeNull();
    expect(entityProblem("artboards", "x", { id: "x", type: "poster" })).toMatch(/unknown node type/);
    expect(entityProblem("artboards", "x", { id: "x", type: "toString" })).toMatch(/unknown node type/);
    expect(entityProblem("artboards", "x", { id: "x", type: "frame" })).toMatch(/artboards\/x/);
    for (const path of ["../secret.jpg", "/etc/passwd", "a/../../b.jpg", "a//b.jpg", "a\\b.jpg"]) {
      expect(() => addLayer(server, { frameId: fid, width: 10, height: 10, itemId: "x", itemKind: "image", media: lib(path), mediaKind: "image" }, U)).toThrow();
    }
    const item = mk({ id: "img-1", kind: "image", payload: { media: lib("media/a.jpg"), width: 100, height: 50 } });
    const resolveItem = (id: string) => (id === "img-1" ? item : null);
    const addBound = (p: Y.Doc, media: { root: "library"; path: string }, itemId = "img-1") =>
      addLayer(p, { frameId: fid, width: 10, height: 10, itemId, itemKind: "image", media, mediaKind: "image" }, U);
    expect(() => addLayer(server, { frameId: fid, width: 10, height: 10, itemId: "img-1", itemKind: "image", media: lib("media/b.jpg"), mediaKind: "image", item }, U)).toThrow(/not the media/);
    expect(gateOf(server, (p) => addBound(p, lib("media/a.jpg")), { resolveItem })).toBeNull();
    expect(gateOf(server, (p) => addBound(p, lib("media/b.jpg")), { resolveItem })).toMatch(/not the media of item img-1/);
    expect(gateOf(server, (p) => addBound(p, lib("media/a.jpg"), "ghost"), { resolveItem })).toMatch(/ghost was not found/);
    expect(gateOf(server, (p) => addBound(p, lib("media/a.jpg")), { resolveItem: () => { throw new Error("db down"); } })).toMatch(/could not be read/);
    const legacy = addBound(server, lib("media/legacy.jpg"));
    expect(gateOf(server, (p) => moveBy(p, [legacy], 5, 5, U), { resolveItem })).toBeNull();
    expect(gateOf(server, (p) => p.transact(() => arts(p).get(legacy)!.set("media", lib("media/b.jpg"))), { resolveItem })).toMatch(/not the media/);
  });
});

describe("wave-3 make types, keys & ops", () => {
  const mkF = (doc: Y.Doc, makeType: "storyboard" | "app-screen" | "motion", presetId: string, makeId: string | null = null, page = 0) =>
    createFrame(doc, { makeType, presetId, x: 0, y: 0, makeId, page }, U);
  it("validates wave-3 keys at the sync gate and tolerates dangling screen links", () => {
    const doc = createCanvasDoc();
    const sb = mkF(doc, "storyboard", "sb-wide", M1);
    setShot(doc, sb, { shotCaption: "Open", shotType: "close", shotCamera: "push-in", shotDurationS: 2.5, shotTransition: "fade" }, U);
    const app = mkF(doc, "app-screen", "app-iphone", M2), app2 = mkF(doc, "app-screen", "app-iphone", M2, 1);
    expect(getFrame(doc, app)!.device).toBe("iphone");
    const mo = mkF(doc, "motion", "motion-wide");
    setTiming(doc, mo, { durationS: 6, fps: 24 }, U);
    const btn = addShape(doc, { frameId: app, shape: "rect", width: 100, height: 40 }, U);
    setLink(doc, btn, app2, U);
    const t = addText(doc, { frameId: mo, text: "Hi", width: 200, height: 60 }, U);
    setAnim(doc, t, [{ prop: "opacity", t: 0, dur: 0.6, from: 0, to: 1, ease: "easeOutExpo" }], U);
    for (const id of [sb, app, app2, mo, btn, t]) expect(entityProblem("artboards", id, arts(doc).get(id)!.toJSON())).toBeNull();
    const set = (id: string, k: string, v: unknown) => gateOf(doc, (p) => arts(p).get(id)!.set(k, v));
    for (const [id, k, v, re] of [
      [sb, "shotType", "drone", /shotType/], [sb, "shotDurationS", 99, /shotDurationS/], [mo, "fps", 60, /fps/],
      [mo, "durationS", 30, /durationS/], [app, "device", "watch", /device/], [btn, "linkTo", 7, /linkTo/],
      [t, "anim", [{ prop: "opacity", t: 0, dur: 1, from: 0, to: 2, ease: "linear" }], /anim/],
      [t, "anim", [{ prop: "skew", t: 0, dur: 1, from: 0, to: 1, ease: "linear" }], /anim/],
    ] as const) expect(set(id, k, v)).toMatch(re);
    expect(set(sb, "shotCaption", "New")).toBeNull();
    expect(set(t, "anim", [{ prop: "x", t: 0.2, dur: 0.5, from: -120, to: 0, ease: "backOut" }])).toBeNull();
    expect(gateOf(doc, (p) => remove(p, [app2], U))).toBeNull();
    remove(doc, [app2], U);
    expect(entityProblem("artboards", btn, arts(doc).get(btn)!.toJSON())).toBeNull();
  });
  it("enforces rules for setLink, setPages, joinMake, setShot, setTiming, setAnim & locks", () => {
    const doc = createCanvasDoc();
    const a = mkF(doc, "app-screen", "app-iphone", M1), own = mkF(doc, "app-screen", "app-iphone", M1, 1);
    const other = mkF(doc, "app-screen", "app-iphone", M2), sb = mkF(doc, "storyboard", "sb-wide", M1);
    const btn = addShape(doc, { frameId: a, shape: "rect", width: 100, height: 40 }, U);
    expect(() => setLink(doc, btn, other, U)).toThrow(/not a screen of this make/);
    expect(() => setLink(doc, btn, sb, U)).toThrow(/not an app screen/);
    setLink(doc, btn, own, U); expect(arts(doc).get(btn)!.get("linkTo")).toBe(own);
    setLink(doc, btn, null, U); expect(arts(doc).get(btn)!.has("linkTo")).toBe(false);
    setLocked(doc, [btn], true, U); expect(() => setLink(doc, btn, own, U)).toThrow(/locked/);
    const loneBtn = addShape(doc, { frameId: mkF(doc, "app-screen", "app-iphone"), shape: "rect", width: 10, height: 10 }, U);
    expect(() => setLink(doc, loneBtn, own, U)).toThrow(/not a screen of this make/);
    const M3 = `m_${"3".repeat(32)}`, ids = [0, 1, 2].map((p) => mkF(doc, "storyboard", "sb-wide", M3, p));
    const undo = createUndoManager(doc, U);
    setPages(doc, [ids[2]!, ids[0]!, ids[1]!], U);
    expect(makeFrames(doc, M3).map((f) => f.id)).toEqual([ids[2], ids[0], ids[1]]);
    undo.undo();
    expect(makeFrames(doc, M3).map((f) => f.id)).toEqual(ids);
    expect(() => setPages(doc, [ids[1]!, ids[0]!], U)).toThrow(/every frame/);
    expect(() => setPages(doc, [...ids, sb], U)).toThrow(/one make/);
    expect(() => setPages(doc, [ids[0]!, ids[0]!, ids[1]!], U)).toThrow(/twice/);
    setLocked(doc, [ids[1]!], true, U);
    expect(() => setPages(doc, [ids[1]!, ids[0]!, ids[2]!], U)).toThrow(/locked/);
    const shot2 = mkF(doc, "storyboard", "sb-wide"), mo = mkF(doc, "motion", "motion-wide");
    joinMake(doc, shot2, M3, 3, U);
    expect(getFrame(doc, shot2)).toMatchObject({ makeId: M3, page: 3 });
    expect(() => joinMake(doc, shot2, M1, 0, U)).toThrow(/another make/);
    expect(() => joinMake(doc, mkF(doc, "app-screen", "app-iphone"), M3, 4, U)).toThrow(/storyboard frames/);
    expect(() => joinMake(doc, mo, M3, 4, U)).toThrow(/motion frame/);
    expect(() => setShot(doc, mo, { shotCaption: "x" }, U)).toThrow(/storyboard/);
    expect(() => setShot(doc, shot2, { shotDurationS: 0 }, U)).toThrow();
    setShot(doc, shot2, { shotCaption: "One", shotType: "wide" }, U);
    setShot(doc, shot2, { shotType: undefined }, U);
    expect(arts(doc).get(shot2)!.toJSON()).toMatchObject({ shotCaption: "One" });
    expect(arts(doc).get(shot2)!.has("shotType")).toBe(false);
    expect(() => setTiming(doc, shot2, { durationS: 3 }, U)).toThrow(/motion/);
    expect(() => setTiming(doc, mo, { fps: 60 }, U)).toThrow();
    expect(() => setTiming(doc, mo, { durationS: 16 }, U)).toThrow();
    setTiming(doc, mo, { fps: 24 }, U);
    expect(arts(doc).get(mo)!.get("fps")).toBe(24);
    const t = addText(doc, { frameId: mo, text: "x", width: 10, height: 10 }, U);
    expect(() => setAnim(doc, addText(doc, { frameId: shot2, text: "x", width: 10, height: 10 }, U), [], U)).toThrow(/motion frame/);
    expect(() => setAnim(doc, t, [{ prop: "scale", t: 0, dur: 1, from: 0, to: 9, ease: "linear" }], U)).toThrow();
    setAnim(doc, t, [{ prop: "scale", t: 0, dur: 1, from: 0.5, to: 1, ease: "popOut" }], U);
    expect(arts(doc).get(t)!.get("anim")).toHaveLength(1);
    setAnim(doc, t, null, U);
    expect(arts(doc).get(t)!.has("anim")).toBe(false);
    setLocked(doc, [shot2, mo, t], true, U);
    expect(() => setShot(doc, shot2, { shotCaption: "y" }, U)).toThrow(/locked/);
    expect(() => setTiming(doc, mo, { fps: 30 }, U)).toThrow(/locked/);
    expect(() => setAnim(doc, t, null, U)).toThrow(/locked/);
  });
});
