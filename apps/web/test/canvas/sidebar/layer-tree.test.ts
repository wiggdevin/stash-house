/** W2-4a D1: the sidebar's Layers tree (pure): frames with their layers, loose cards, sections, storyboard shots, row names. */
import type { CanvasItemNode, FrameNode, NativeNode } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { buildLayerRows, nodeName, sameLayerInput, shotNumbers, type LayerTreeInput, type SectionLite } from "@/canvas/sidebar/layer-tree";

const box = { left: 0, top: 0, width: 100, height: 100, scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false };
let order = 0;
const oi = () => `a${String(order++).padStart(4, "0")}`;
const frame = (id: string, o: Partial<FrameNode> = {}): FrameNode =>
  ({ ...box, id, type: "frame", name: "Ad", orderIndex: oi(), parentId: null, makeType: "ad", presetId: "p", makeId: null, page: 0, ...o }) as unknown as FrameNode;
const text = (id: string, parentId: string, t: string, o: Partial<NativeNode> = {}): NativeNode =>
  ({ ...box, id, type: "text", name: "Text", parentId, orderIndex: oi(), text: t, ...o }) as unknown as NativeNode;
const layer = (id: string, parentId: string, o: Record<string, unknown> = {}): NativeNode =>
  ({ ...box, id, type: "layer", name: "Layer", parentId, orderIndex: oi(), itemId: "it", ...o }) as unknown as NativeNode;
const card = (id: string, title: string, parentId: string | null = null, o: Partial<CanvasItemNode> = {}): CanvasItemNode =>
  ({ ...box, id, type: "item", parentId, orderIndex: oi(), itemId: `i-${id}`, itemKind: "image", part: null, cache: { title, cover: null, width: 1, height: 1 }, ...o }) as unknown as CanvasItemNode;
const section = (id: string, name: string, parentId: string | null = null): SectionLite => ({ id, name, parentId, orderIndex: oi(), visible: true, locked: false });

const view = (rows: ReturnType<typeof buildLayerRows>) => rows.map((r) => `${"  ".repeat(r.depth)}${r.kind}:${r.name}`);

describe("buildLayerRows", () => {
  it("lists frames with their layers front-most first, then loose cards", () => {
    const f = frame("f1", { name: "Spring ad" });
    const kids = [layer("l1", "f1", { cache: { title: "Beach photo" } }), text("t1", "f1", "Hello  world")];
    const rows = buildLayerRows({ frames: [f], children: new Map([["f1", kids]]), items: [card("c1", "Poster"), card("c2", "Logo")], sections: [] });
    expect(view(rows)).toEqual(["frame:Spring ad", "  text:Hello world", "  layer:Beach photo", "card:Logo", "card:Poster"]);
    expect(rows[0]).toMatchObject({ detail: "Ad", depth: 0, hasChildren: true, selectable: true });
    expect(rows[1]).toMatchObject({ parentId: "f1", depth: 1 });
  });

  it("shows an empty frame as a row with no children", () => {
    const rows = buildLayerRows({ frames: [frame("f1", { name: "Empty" })], children: new Map(), items: [], sections: [] });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "frame", name: "Empty", hasChildren: false });
  });

  it("puts cards attached to a card under it, and keeps lock and hidden state", () => {
    const rows = buildLayerRows({ frames: [], children: new Map(), items: [card("c1", "Base", null, { locked: true }), card("c2", "Note", "c1", { visible: false })], sections: [] });
    expect(view(rows)).toEqual(["card:Base", "  card:Note"]);
    expect(rows[0]).toMatchObject({ locked: true, hidden: false });
    expect(rows[1]).toMatchObject({ locked: false, hidden: true, parentId: "c1" });
  });

  it("groups frames and cards under their section; sections are not selectable", () => {
    const rows = buildLayerRows({
      frames: [frame("f1", { name: "In section", parentId: "s1" }), frame("f2", { name: "Top" })],
      children: new Map(),
      items: [card("c1", "Sectioned", "s1"), card("c2", "Loose")],
      sections: [section("s1", "Moodboard"), section("s2", "Inner", "s1")],
    });
    expect(view(rows)).toEqual(["frame:Top", "card:Loose", "section:Moodboard", "  frame:In section", "  card:Sectioned", "  section:Inner"]);
    expect(rows.find((r) => r.kind === "section")!.selectable).toBe(false);
  });

  it("names storyboard shots by their number in the board, by page", () => {
    const m = "m_" + "a".repeat(32);
    const frames = [frame("s3", { makeType: "storyboard", makeId: m, page: 2, name: "Storyboard" }), frame("s1", { makeType: "storyboard", makeId: m, page: 0, name: "Storyboard" }), frame("s2", { makeType: "storyboard", makeId: m, page: 1, name: "Storyboard" })];
    expect([...shotNumbers(frames)]).toEqual([["s1", 1], ["s2", 2], ["s3", 3]]);
    const rows = buildLayerRows({ frames, children: new Map(), items: [], sections: [] });
    // Rows keep the canvas order (front-most first); each names its own shot.
    expect(rows.map((r) => `${r.id}=${r.name}`)).toEqual(["s2=Shot 2", "s1=Shot 1", "s3=Shot 3"]);
    expect(rows[0]!.detail).toBe("Storyboard");
    // An unsaved single shot (no make yet) is shot 1.
    expect(shotNumbers([frame("solo", { makeType: "storyboard", makeId: null })]).get("solo")).toBe(1);
  });

  it("builds 200 nodes in one pass, quickly", () => {
    const frames = Array.from({ length: 20 }, (_, i) => frame(`f${i}`, { name: `Frame ${i}` }));
    const children = new Map(frames.map((f) => [f.id, Array.from({ length: 5 }, (_, j) => text(`${f.id}t${j}`, f.id, `Line ${j}`))]));
    const items = Array.from({ length: 80 }, (_, i) => card(`c${i}`, `Card ${i}`));
    const t0 = performance.now();
    const rows = buildLayerRows({ frames, children, items, sections: [] });
    expect(performance.now() - t0).toBeLessThan(50);
    expect(rows).toHaveLength(200);
    expect(new Set(rows.map((r) => r.id)).size).toBe(200);
  });

  it("never loops on a card cycle", () => {
    const rows = buildLayerRows({ frames: [], children: new Map(), items: [card("a", "A", "b"), card("b", "B", "a")], sections: [] });
    expect(rows.length).toBeLessThanOrEqual(2);
  });
});

describe("nodeName", () => {
  it("names a text layer by its words, an image layer by its item title, others by their plain layer name", () => {
    expect(nodeName(text("t", "f", "  Big\nsale today  "))).toBe("Big sale today");
    expect(nodeName(text("t", "f", "x".repeat(60))).length).toBe(40);
    expect(nodeName(text("t", "f", "   ", { name: "Headline" }))).toBe("Headline");
    expect(nodeName(layer("l", "f", { cache: { title: "Red chair" } }))).toBe("Red chair");
    expect(nodeName(layer("l", "f", { name: "sb.still" }))).toBe("Still image");
    expect(nodeName({ ...box, id: "s", type: "shape", name: "Rectangle", parentId: "f" } as unknown as NativeNode)).toBe("Rectangle");
  });
});

describe("sameLayerInput (review W4): never keeps a stale tree", () => {
  const base = (): LayerTreeInput => ({
    frames: [frame("f1", { name: "Spring ad" }), frame("s1", { makeType: "storyboard", makeId: "m1", page: 0 } as Partial<FrameNode>), frame("s2", { makeType: "storyboard", makeId: "m1", page: 1 } as Partial<FrameNode>), frame("f2", { name: "In sec", parentId: "sec" } as Partial<FrameNode>)],
    children: new Map([["f1", [layer("l1", "f1", { cache: { title: "Beach" } }), text("t1", "f1", "Big sale this weekend")]]]),
    items: [card("c1", "Base"), card("c2", "Note", "c1"), card("c3", "Loose")],
    sections: [section("sec", "Moodboard")],
  });
  const B = base();
  const rows = (i: LayerTreeInput) => JSON.stringify(buildLayerRows(i));
  const swap = <T,>(a: readonly T[], i: number, j: number) => { const c = [...a]; [c[i], c[j]] = [c[j]!, c[i]!]; return c; };
  const kids = (f: (k: NativeNode[]) => NativeNode[]) => new Map([["f1", f([...B.children.get("f1")!])]]);
  const cases: [string, LayerTreeInput][] = [
    ["frame z-order", { ...B, frames: swap(B.frames, 0, 3) }],
    ["layer z-order", { ...B, children: kids((k) => swap(k, 0, 1)) }],
    ["card z-order", { ...B, items: swap(B.items, 0, 2) }],
    ["frame added", { ...B, frames: [...B.frames, frame("f9", { name: "New" })] }],
    ["frame deleted", { ...B, frames: B.frames.slice(1) }],
    ["layer added", { ...B, children: kids((k) => [...k, text("t2", "f1", "More")]) }],
    ["layer deleted", { ...B, children: kids((k) => k.slice(1)) }],
    ["card added", { ...B, items: [...B.items, card("c9", "New")] }],
    ["card deleted", { ...B, items: B.items.slice(0, 2) }],
    ["text edit", { ...B, children: kids((k) => k.map((n) => (n.id === "t1" ? ({ ...n, text: "Spring sale today" } as NativeNode) : n))) }],
    ["image title", { ...B, children: kids((k) => k.map((n) => (n.id === "l1" ? ({ ...n, cache: { title: "Dunes" } } as unknown as NativeNode) : n))) }],
    ["frame rename", { ...B, frames: B.frames.map((f) => (f.id === "f1" ? { ...f, name: "Summer ad" } : f)) }],
    ["shot page", { ...B, frames: B.frames.map((f) => (f.id === "s1" ? { ...f, page: 5 } : f)) }],
    ["card attach", { ...B, items: B.items.map((c) => (c.id === "c3" ? { ...c, parentId: "c1" } : c)) }],
    ["card into section", { ...B, items: B.items.map((c) => (c.id === "c3" ? { ...c, parentId: "sec" } : c)) }],
    ["frame out of section", { ...B, frames: B.frames.map((f) => (f.id === "f2" ? { ...f, parentId: null } : f)) }],
    ["card title", { ...B, items: B.items.map((c) => (c.id === "c1" ? ({ ...c, cache: { ...c.cache!, title: "Renamed" } } as CanvasItemNode) : c)) }],
    ["hidden", { ...B, items: B.items.map((c) => (c.id === "c2" ? { ...c, visible: false } : c)) }],
    ["locked", { ...B, children: kids((k) => k.map((n) => (n.id === "t1" ? ({ ...n, locked: true } as NativeNode) : n))) }],
    ["section renamed (new sections array)", { ...B, sections: [section("sec", "Board")] }],
  ];
  it.each(cases)("%s: the rows change and the input is not kept", (_name, next) => {
    expect(rows(next)).not.toBe(rows(B));
    expect(sameLayerInput(B, next)).toBe(false);
  });
  it("geometry only (new arrays, moved and resized nodes): the input is kept and the rows are the same", () => {
    const move = <T extends { left: number; top: number; width: number }>(n: T) => ({ ...n, left: n.left + 50, top: n.top - 20, width: n.width * 2 });
    const next: LayerTreeInput = { frames: B.frames.map(move), children: kids((k) => k.map(move)), items: B.items.map(move), sections: B.sections };
    expect(rows(next)).toBe(rows(B));
    expect(sameLayerInput(B, next)).toBe(true);
  });
});
