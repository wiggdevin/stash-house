import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { addLayer, addShape, addText, contrast, createCanvasDoc, createFrame, createUndoManager, frameChildren, getFrame, listItemNodes, LOCAL, ops } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { FRAME_CHILDREN_MAX, type FrameNode, type MakeType, type NativeNode, type StashItem } from "@stash/schema";
import { beginGesture } from "@/canvas/gesture";
import { cacheFromSummary, summaryFromItem } from "@/canvas/summary";
import { frameHtml } from "@/library/server/export/frame-html";
import { cssFamily, fontFaceRules, frameLocalBox, layerMediaCss, nodeCss, posedNodeCss, textFontStack } from "@/maker/node-css";
import { FrameLayer } from "@/maker-canvas/FrameLayer";
import { dropIntoFrame } from "@/maker-canvas/drop";
import { layersOutside, membershipNodes, moveTargetFor, settleFrameMove } from "@/maker-canvas/frame-move";
import { headlineSize, insertIntoFrame, newFrame } from "@/maker-canvas/insert";
import { snapBox, SNAP_PX } from "@/maker-canvas/snap";
import { readMakerNodes } from "@/maker-canvas/useMakerNodes";

afterEach(cleanup);

const img = { ...FIXTURES.image, id: "img-local", title: "Lemon", cover: null, payload: { media: { root: "store", path: "uploads/a.jpg" }, width: 1600, height: 1200 } } as unknown as StashItem;
const drawOf = (item: StashItem) => cacheFromSummary(summaryFromItem(item));
const items = (...list: StashItem[]) => (id: string) => list.find((i) => i.id === id);
const card = (doc: Y.Doc, x: number, y: number, item: StashItem = img) => ops.placeItem(doc, { itemId: item.id, itemKind: item.kind, x, y, width: 320, height: 240, cache: { title: item.title } }, LOCAL);
const raw = (o: Record<string, unknown>) => { const m = new Y.Map<unknown>(); for (const [k, v] of Object.entries(o)) m.set(k, v); return m; };
const noop = () => undefined;
const draw = (frames: FrameNode[], childrenOf: Map<string, NativeNode[]> = new Map()) => render(
  <FrameLayer frames={frames} childrenOf={childrenOf} selected={new Set()} zoom={0.05} view={{ left: -1e6, top: -1e6, right: 1e6, bottom: 1e6 }} editingId={null} dropTargetId={null} guides={[]} onNodeDown={noop} onResizeDown={noop} onEditText={noop} onCommitText={noop} onCancelEdit={noop} />,
);

describe("snap, insert, drop, readMakerNodes, and nodeCss", () => {
  it("snapBox snaps edges/centres scaled by zoom and against siblings", () => {
    const fb = { left: 0, top: 0, width: 1000, height: 1000 };
    expect(snapBox({ left: 4, top: 300, width: 200, height: 100 }, fb, [], 1)).toMatchObject({ box: { left: 0 }, guides: [{ axis: "x", at: 0 }] });
    const c = snapBox({ left: 398, top: 447, width: 200, height: 100 }, fb, [], 1);
    expect([c.box.left, c.box.top, c.guides.map((g) => g.axis).sort()]).toEqual([400, 450, ["x", "y"]]);
    expect(snapBox({ left: 100, top: 100, width: 50, height: 50 }, fb, [], 1)).toEqual({ box: { left: 100, top: 100, width: 50, height: 50 }, guides: [] });
    expect([snapBox({ left: SNAP_PX * 2 - 1, top: 100, width: 50, height: 50 }, fb, [], 0.5).box.left, snapBox({ left: 303, top: 100, width: 50, height: 50 }, fb, [{ left: 100, top: 600, width: 200, height: 50 }], 1).box.left]).toEqual([0, 300]);
  });

  it("insertIntoFrame, newFrame, dropIntoFrame, and readMakerNodes maintain bounds, ink, and limits", () => {
    const doc = createCanvasDoc();
    expect(readMakerNodes(doc).frames).toEqual([]);
    const id = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, background: "#fdfdfd" }, LOCAL), f = getFrame(doc, id)!;
    for (const k of ["text", "rect", "ellipse", "line", "swatch"] as const) insertIntoFrame(doc, f, k, LOCAL);
    const kids = frameChildren(doc, id);
    expect([kids.map((k) => k.type), kids[0]]).toEqual([["text", "shape", "shape", "shape", "swatch"], expect.objectContaining({ color: "#0e0e0e", fontSize: headlineSize(f) })]);
    for (const k of kids) { const b = frameLocalBox(f, k); expect(b.left >= 0 && b.top >= 0 && b.left + b.width <= f.width && b.top + b.height <= f.height).toBe(true); }
    expect([readMakerNodes(doc).frames.map((x) => x.id), readMakerNodes(doc).byId.size]).toEqual([[id], 6]);

    const both = (background?: string) => {
      const d = createCanvasDoc(), fid = createFrame(d, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, ...(background ? { background } : {}) }, LOCAL);
      const a = addText(d, { frameId: fid, text: "A", width: 300, height: 60 }, LOCAL), b = insertIntoFrame(d, getFrame(d, fid)!, "text", LOCAL);
      const ks = frameChildren(d, fid) as { id: string; color?: string }[];
      return { agent: ks.find((n) => n.id === a)!.color, toolbar: ks.find((n) => n.id === b)!.color };
    };
    const mid = both("#7a7a7a");
    expect([mid.toolbar === mid.agent, contrast(mid.agent!, "#7a7a7a") >= contrast(mid.agent === "#0e0e0e" ? "#fdfdfd" : "#0e0e0e", "#7a7a7a"), both("#00000080"), both("#000000ff"), both().toolbar])
      .toEqual([true, true, { agent: "#0e0e0e", toolbar: "#0e0e0e" }, { agent: "#fdfdfd", toolbar: "#fdfdfd" }, "#0e0e0e"]);

    const fa = getFrame(doc, newFrame(doc, "site", "site-desktop", { x: 5000, y: 0 }, LOCAL))!;
    const fb = getFrame(doc, newFrame(doc, "site", "site-phone", { x: 5000, y: 0 }, LOCAL))!;
    expect([fa.width, fa.height, fa.name, fa.background, fb.width, fb.height]).toEqual([1440, 900, "Site · Desktop 1440", "#fdfdfd", 390, 844]);
    expect(Math.abs(fa.left - fb.left) < (fa.width + fb.width) / 2 && Math.abs(fa.top - fb.top) < (fa.height + fb.height) / 2).toBe(false);
    expect(() => newFrame(doc, "ad", "site-phone", { x: 0, y: 0 }, LOCAL)).toThrow(/unknown preset/);

    const bd = createFrame(doc, { makeType: "board", presetId: "board-free", x: 9000, y: 0 }, LOCAL);
    const r = dropIntoFrame(doc, bd, [img, FIXTURES.palette, { ...img, id: "img-r", title: "Far", payload: { media: { root: "remote", url: "https://e.test/a.jpg" }, width: 100, height: 100 } } as unknown as StashItem], { x: 9000, y: 0 });
    expect([frameChildren(doc, bd).some((k) => k.type === "layer" && k.itemId === "img-local"), frameChildren(doc, bd).some((k) => k.type === "swatch"), r.skipped.map((s) => s.title)]).toEqual([true, true, ["Far"]]);

    const full = createFrame(doc, { makeType: "board", presetId: "board-free", x: 14000, y: 0 }, LOCAL);
    for (let i = 0; i < FRAME_CHILDREN_MAX - 2; i++) addText(doc, { frameId: full, text: `L${i}`, x: 0, y: 0, width: 50, height: 20 }, LOCAL);
    const swatches = ["#111111", "#222222", "#333333", "#444444"].map((hex) => ({ name: hex, hex, role: null, usage: null }));
    const pal: StashItem = { ...FIXTURES.palette, kind: "palette", payload: { swatches } };
    expect(dropIntoFrame(doc, full, [pal], { x: 14000, y: 0 })).toMatchObject({ ids: [], skipped: [{ itemId: pal.id }] });
    expect(dropIntoFrame(doc, full, [{ ...pal, payload: { swatches: swatches.slice(0, 2) } }], { x: 14000, y: 0 }).ids).toHaveLength(2);
    expect(() => dropIntoFrame(createCanvasDoc(), "nope", [], { x: 0, y: 0 })).toThrow(/gone/);
  });

  it("nodeCss draws boxes, strokes/hollow rims, shapes, lines, layers, and safe font rules", () => {
    const doc = createCanvasDoc(), f = createFrame(doc, { makeType: "ad", presetId: "ad-portrait", x: 5000, y: -300 }, LOCAL);
    addText(doc, { frameId: f, x: 40, y: 60, width: 500, height: 120, text: "Spring" }, LOCAL);
    addShape(doc, { frameId: f, x: 0, y: 0, width: 1080, height: 1350, shape: "ellipse" }, LOCAL);
    addShape(doc, { frameId: f, shape: "line", width: 400, height: 40, style: { stroke: "#ff0000", strokeWidth: 6 } }, LOCAL);
    addLayer(doc, { frameId: f, x: 10, y: 20, width: 300, height: 200, itemId: "i1", itemKind: "image", media: { root: "library", path: "p/a.png" }, mediaKind: "image" }, LOCAL);
    const frame = getFrame(doc, f)!, kids = frameChildren(doc, f), text = kids.find((k) => k.type === "text")!;
    expect([frameLocalBox(frame, text), nodeCss(frame, text).css]).toEqual([{ left: 40, top: 60, width: 500, height: 120 }, expect.objectContaining({ left: "40px", top: "60px", fontSize: "48px", color: "#0e0e0e" })]);
    const outlined = { ...text, stroke: "#ff6600", strokeWidth: 1 }, hollow = { ...outlined, noFill: true };
    const rim = { WebkitTextStroke: "2px white", paintOrder: "stroke fill", filter: expect.stringContaining("%23ff6600") };
    expect([nodeCss(frame, outlined).css, nodeCss(frame, { ...hollow, strokeWidth: 0.01 }).css, nodeCss(frame, hollow).css, posedNodeCss(frame, hollow, 1).inner])
      .toEqual([expect.objectContaining({ WebkitTextStroke: "1px #ff6600" }), expect.objectContaining(rim), expect.objectContaining(rim), expect.objectContaining(rim)]);
    for (const n of [text, { ...hollow, stroke: null }, { ...hollow, strokeWidth: 0 }, { ...text, stroke: "#ff6600" }]) expect(nodeCss(frame, n).css).not.toHaveProperty("WebkitTextStroke");
    const shapes = kids.filter((k) => k.type === "shape");
    expect([nodeCss(frame, shapes[0]!).css.borderRadius, nodeCss(frame, shapes[1]!).css.background, nodeCss(frame, kids.find((k) => k.type === "layer")!).box, layerMediaCss({ fit: "contain" }).objectFit])
      .toEqual(["50%", "linear-gradient(#ff0000, #ff0000) center / 100% 6px no-repeat", { left: 10, top: 20, width: 300, height: 200 }, "contain"]);

    expect([cssFamily('Evil"; } body { display:none'), textFontStack({ fontFamily: "Söhne", fontItemId: "font/a b" }), textFontStack({ fontFamily: "Inter Variable", fontItemId: null })])
      .toEqual(['"Evil  body  displaynone", "Inter Variable", system-ui, sans-serif', '"stash-font-font_a_b", "Söhne", "Inter Variable", system-ui, sans-serif', cssFamily("Inter Variable")]);
    const ok = { itemId: "a", family: "stash-font-a", url: "/media/library/f/a.woff2", weight: "100 900", style: "normal" as const };
    const rules = fontFaceRules([ok, { ...ok, url: "https://evil.test/a.woff2" }, { ...ok, family: "x}body{display:none" }, { ...ok, weight: "bold;}" }, { ...ok, url: '/media/library/f/a".woff2', style: "italic" }]).split("\n");
    expect([rules.length, rules[0], rules[1]?.includes("a%22.woff2"), rules[1]?.includes("font-style:italic")])
      .toEqual([2, '@font-face{font-family:"stash-font-a";src:url("/media/library/f/a.woff2") format("woff2");font-weight:100 900;font-style:normal;font-display:swap;}', true, true]);
  });
});

describe("settleFrameMove & legacy R2 no-fill parity", () => {
  it("moves cards into/out of frames with atomic refusal, undo/redo, and stack order", () => {
    const doc = createCanvasDoc(), f = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0 }, LOCAL), c = card(doc, -3000, 0), um = createUndoManager(doc, LOCAL);
    const end = beginGesture(um);
    ops.moveNodes(doc, [c], 3000.5, 0.25, LOCAL);
    expect([moveTargetFor(doc, [c], { x: 0, y: 0 }, f), settleFrameMove(doc, [c], { x: 0, y: 0 }, f, items(img), drawOf)]).toEqual([f, expect.objectContaining({ refused: false, problem: null })]);
    end();
    expect(frameChildren(doc, f)).toMatchObject([{ id: c, type: "layer", left: 0.5, top: 0.25 }]);
    um.undo(); expect([frameChildren(doc, f).length, listItemNodes(doc)[0]?.left]).toEqual([0, -3000]);
    um.redo(); expect(frameChildren(doc, f).map((n) => n.id)).toEqual([c]);

    const fr = getFrame(doc, f)!;
    ops.moveNodes(doc, [c], fr.width * 2, 0, LOCAL);
    expect(layersOutside(doc, [c], { x: fr.width * 2, y: 0 })).toEqual([c]);
    settleFrameMove(doc, [c], { x: fr.width * 2, y: 0 }, null, items(img), drawOf);
    expect([frameChildren(doc, f).length, listItemNodes(doc)[0]?.parentId]).toEqual([0, null]);

    const palCard = card(doc, 0, 0, FIXTURES.palette as StashItem);
    expect(settleFrameMove(doc, [palCard], { x: 0, y: 0 }, f, items(FIXTURES.palette as StashItem), drawOf)).toMatchObject({ refused: true, problem: expect.stringMatching(/palette card stays a card/) });
    const t = addText(doc, { frameId: f, text: "Hi", width: 100, height: 40 }, LOCAL);
    ops.moveNodes(doc, [t], 99999, 0, LOCAL);
    expect(settleFrameMove(doc, [t], { x: 99999, y: 0 }, null, items(), drawOf)).toMatchObject({ refused: true, problem: expect.stringMatching(/text layer has no library item/) });

    const g = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 5000 }, LOCAL);
    const ok = card(doc, 0, 0), slow = ops.placeItem(doc, { itemId: "not-loaded", itemKind: "image", x: 10, y: 10, cache: { title: "Slow" } }, LOCAL), lay = card(doc, 0, 5000);
    settleFrameMove(doc, [lay], { x: 0, y: 5000 }, g, items(img), drawOf);
    ops.moveNodes(doc, [lay], 0, -5000, LOCAL);
    expect(settleFrameMove(doc, [ok, slow, lay], { x: 0, y: 0 }, f, items(img), drawOf)).toMatchObject({ refused: true, problem: expect.stringMatching(/Slow: its library item is still loading/) });
    expect([frameChildren(doc, g).map((n) => n.id), membershipNodes(doc, []), membershipNodes(doc, [f]), membershipNodes(doc, [f, ok]), moveTargetFor(doc, [f, ok], { x: 0, y: 0 }, f)]).toEqual([[lay], null, null, null, null]);
    const top = card(doc, 0, 0);
    settleFrameMove(doc, [top, ok], { x: 0, y: 0 }, f, items(img), drawOf);
    expect(frameChildren(doc, f).slice(-2).map((n) => n.id)).toEqual([ok, top]);
  });

  it("draws legacy wave-2 no-fill frames on dark canvas gray while new frames carry explicit matching fills", () => {
    const doc = createCanvasDoc(), stamp = { createdBy: "local-user", createdAt: "2026-11-20T10:00:00.000Z", updatedAt: "2026-11-20T10:00:00.000Z" };
    const wave2: [MakeType, string, number, number][] = [["board", "board-free", 2400, 1600], ["ad", "ad-square", 1080, 1080], ["brand-kit", "brand-page", 1920, 1080], ["site", "site-desktop", 1440, 900], ["clip", "clip-wide", 1920, 1080]];
    const ids = wave2.map(([makeType, presetId, width, height], i) => {
      const id = `legacy-${makeType}`, left = i * 3000;
      doc.getMap("artboards").set(id, raw({ id, type: "frame", name: `Old ${makeType}`, orderIndex: `a${2 * i}`, parentId: null, left, top: 0, width, height, scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false, makeType, presetId, background: null, makeId: null, page: 0, ...stamp }));
      doc.getMap("artboards").set(`${id}-text`, raw({ id: `${id}-text`, type: "text", name: "Headline", orderIndex: `a${2 * i + 1}`, parentId: id, left, top: 0, width: 600, height: 120, scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false, text: "Launch", fontFamily: "Inter Variable", fontItemId: null, fontSize: 48, fontWeight: 500, fontStyle: "normal", lineHeight: 1.2, letterSpacing: 0, color: "#fdfdfd", align: "left", ...stamp }));
      return id;
    });
    draw(ids.map((id) => getFrame(doc, id)!), new Map(ids.map((id) => [id, frameChildren(doc, id)])));
    for (const id of ids) expect([getFrame(doc, id)!.background, screen.getByTestId(`maker-frame-clip-${id}`).style.background]).toEqual([null, "rgb(var(--gray-950))"]);
    const a = addText(doc, { frameId: ids[1]!, text: "A", width: 300, height: 60 }, LOCAL), b = insertIntoFrame(doc, getFrame(doc, ids[1]!)!, "text", LOCAL);
    expect([frameChildren(doc, ids[1]!).find((n) => n.id === a), frameChildren(doc, ids[1]!).find((n) => n.id === b)]).toEqual([expect.objectContaining({ color: "#fdfdfd" }), expect.objectContaining({ color: "#fdfdfd" })]);
    cleanup();

    const doc2 = createCanvasDoc();
    for (const mt of ["motion", "storyboard", "app-screen", "board", "ad"] as const) expect(getFrame(doc2, createFrame(doc2, { makeType: mt, width: 640, height: 360, x: 0, y: 0 }, LOCAL))!.background).toBe("#ffffff");
    const n = createFrame(doc2, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, background: null }, LOCAL);
    const t = addText(doc2, { frameId: n, text: "Hi", width: 300, height: 60 }, LOCAL);
    expect([getFrame(doc2, n)!.background, frameChildren(doc2, n).find((k) => k.id === t)]).toEqual(["#ffffff", expect.objectContaining({ color: "#0e0e0e" })]);
    const frames = ([["motion", "motion-wide"], ["storyboard", "sb-wide"], ["app-screen", "app-iphone"], ["ad", "ad-square"]] as const).map(([mt, p], i) => getFrame(doc2, newFrame(doc2, mt, p, { x: i * 4000, y: 0 }))!);
    draw(frames);
    for (const f of frames) {
      const bg = /background:(#[0-9a-fA-F]+)/.exec(frameHtml({ frame: f, children: [], fonts: new Map() }))![1]!;
      const [r, g, b2] = [1, 3, 5].map((i) => parseInt(bg.slice(i, i + 2), 16));
      expect([bg, screen.getByTestId(`maker-frame-clip-${f.id}`).style.background]).toEqual([f.background, `rgb(${r}, ${g}, ${b2})`]);
    }
  });
});
