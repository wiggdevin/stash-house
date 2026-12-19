import type { CanvasItemNode, FrameNode, NativeNode } from "@stash/schema";
import { beforeEach, describe, expect, it } from "vitest";
import { clearOfDock } from "@/agent-ui/CanvasAgentLayer";
import { DOCK_GAP, dockInsets, dockLayout, toolbarCentre } from "@/canvas/layout";
import { buildLayerRows, isSlotName, nodeName, sameLayerInput, shotNumbers, type LayerTreeInput, type SectionLite } from "@/canvas/sidebar/layer-tree";
import { SIDEBAR_KEY, isSidebarShortcut, readSidebar, typingTarget, writeSidebar } from "@/canvas/sidebar/state";
import { fitViewport } from "@/canvas/viewport";

const key = (o: Partial<KeyboardEventInit> & { target?: EventTarget | null } = {}) => ({ key: "\\", code: "Backslash", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, target: document.body, ...o });

describe("sidebar state, shortcut & layout math", () => {
  beforeEach(() => localStorage.clear());

  it.each([
    [{ metaKey: true }, true, true], [{ ctrlKey: true }, true, false], [{ ctrlKey: true }, false, true],
    [{ metaKey: true }, false, false], [{}, true, false], [{ metaKey: true, altKey: true }, true, false], [{ key: "#", metaKey: true }, true, true],
  ])("shortcut %o (mac=%s) -> %s", (init, mac, want) => expect(isSidebarShortcut(key(init), mac)).toBe(want));

  it("ignores typing targets & persists/validates storage", () => {
    const [input, area, edit, inner] = [document.createElement("input"), document.createElement("textarea"), document.createElement("div"), document.createElement("span")];
    edit.setAttribute("contenteditable", "true"); edit.append(inner); document.body.append(input, area, edit);
    for (const t of [input, area, edit, inner]) { expect(typingTarget(t)).toBe(true); expect(isSidebarShortcut(key({ metaKey: true, target: t }), true)).toBe(false); }
    expect(typingTarget(document.createElement("button"))).toBe(false);
    expect(readSidebar()).toEqual({ open: false, tab: "layers", pinned: false });
    writeSidebar({ open: true, tab: "chats", pinned: true });
    expect(readSidebar()).toEqual({ open: true, tab: "chats", pinned: true });
    for (const bad of ['{"open":"yes","tab":"nope"}', "{not json"]) { localStorage.setItem(SIDEBAR_KEY, bad); expect(readSidebar()).toEqual({ open: false, tab: "layers", pinned: false }); }
  });

  it("computes toolbar centre, fit insets, and clearOfDock with left width", () => {
    const [wide, base] = [{ width: 1440, height: 900 }, { top: 52, right: 80, bottom: 150, left: 80 }];
    expect([toolbarCentre(1440, 0, 0), toolbarCentre(1440, 360, 0), toolbarCentre(1440, 360, 400)]).toEqual([720, 900, 700]);
    expect(dockInsets(base, wide, dockLayout(wide, { docked: false, panel: false, chatWidth: 0, chrome: null }), false, false)).toEqual(base);
    const l = dockLayout(wide, { docked: true, panel: false, chatWidth: 400, chrome: null, leftWidth: 360 });
    const ins = dockInsets(base, wide, l, false, true);
    expect([l.fitLeft, ins.left, ins.right]).toEqual([360, base.left + 360, base.right + 400 + l.width + DOCK_GAP]);
    expect(dockInsets(base, { width: 390, height: 844 }, l, true, false)).toEqual(base);
    const solo = dockLayout(wide, { docked: false, panel: false, chatWidth: 0, chrome: null, leftWidth: 360 });
    expect(fitViewport({ left: 0, top: 0, right: 400, bottom: 400 }, wide, dockInsets(base, wide, solo, false, false)).x).toBeGreaterThanOrEqual(360 + base.left - 1);
    expect([clearOfDock(1440, 900, null), clearOfDock(1440, 900, null, 360)]).toEqual([{ x: 720, y: 450 }, { x: 900, y: 450 }]);
    expect(clearOfDock(1440, 900, { top: 300, left: 460, right: 980, width: 520, height: 520 }, 360).x).toBeGreaterThanOrEqual(360);
  });
});

const box = { left: 0, top: 0, width: 100, height: 100, scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false };
let order = 0;
const oi = () => `a${String(order++).padStart(4, "0")}`;
const frame = (id: string, o: Partial<FrameNode> = {}): FrameNode => ({ ...box, id, type: "frame", name: "Ad", orderIndex: oi(), parentId: null, makeType: "ad", presetId: "p", makeId: null, page: 0, ...o }) as unknown as FrameNode;
const text = (id: string, parentId: string, t: string, o: Partial<NativeNode> = {}): NativeNode => ({ ...box, id, type: "text", name: "Text", parentId, orderIndex: oi(), text: t, ...o }) as unknown as NativeNode;
const layer = (id: string, parentId: string, o: Record<string, unknown> = {}): NativeNode => ({ ...box, id, type: "layer", name: "Layer", parentId, orderIndex: oi(), itemId: "it", ...o }) as unknown as NativeNode;
const card = (id: string, title: string, parentId: string | null = null, o: Partial<CanvasItemNode> = {}): CanvasItemNode => ({ ...box, id, type: "item", parentId, orderIndex: oi(), itemId: `i-${id}`, itemKind: "image", part: null, cache: { title, cover: null, width: 1, height: 1 }, ...o }) as unknown as CanvasItemNode;
const section = (id: string, name: string, parentId: string | null = null): SectionLite => ({ id, name, parentId, orderIndex: oi(), visible: true, locked: false });
const view = (rows: ReturnType<typeof buildLayerRows>) => rows.map((r) => `${"  ".repeat(r.depth)}${r.kind}:${r.name}`);

describe("layer-tree", () => {
  it("builds frames, layers, attached cards, sections, cycles, storyboard shots, and 200 nodes quickly", () => {
    const rows = buildLayerRows({ frames: [frame("f1", { name: "Spring ad" })], children: new Map([["f1", [layer("l1", "f1", { cache: { title: "Beach photo" } }), text("t1", "f1", "Hello  world")]]]), items: [card("c1", "Poster"), card("c2", "Logo")], sections: [] });
    expect(view(rows)).toEqual(["frame:Spring ad", "  text:Hello world", "  layer:Beach photo", "card:Logo", "card:Poster"]);
    expect(rows[0]).toMatchObject({ detail: "Ad", depth: 0, hasChildren: true, selectable: true });
    expect(rows[1]).toMatchObject({ parentId: "f1", depth: 1 });
    expect(buildLayerRows({ frames: [frame("e", { name: "Empty" })], children: new Map(), items: [], sections: [] })[0]).toMatchObject({ kind: "frame", name: "Empty", hasChildren: false });

    const attached = buildLayerRows({ frames: [], children: new Map(), items: [card("c1", "Base", null, { locked: true }), card("c2", "Note", "c1", { visible: false })], sections: [] });
    expect(view(attached)).toEqual(["card:Base", "  card:Note"]);
    expect([attached[0], attached[1]]).toMatchObject([{ locked: true, hidden: false }, { locked: false, hidden: true, parentId: "c1" }]);

    const grouped = buildLayerRows({ frames: [frame("f1", { name: "In section", parentId: "s1" }), frame("f2", { name: "Top" })], children: new Map(), items: [card("c1", "Sectioned", "s1"), card("c2", "Loose")], sections: [section("s1", "Moodboard"), section("s2", "Inner", "s1")] });
    expect(view(grouped)).toEqual(["frame:Top", "card:Loose", "section:Moodboard", "  frame:In section", "  card:Sectioned", "  section:Inner"]);
    expect(grouped.find((r) => r.kind === "section")!.selectable).toBe(false);

    const m = "m_" + "a".repeat(32);
    const sb = [frame("s3", { makeType: "storyboard", makeId: m, page: 2 }), frame("s1", { makeType: "storyboard", makeId: m, page: 0 }), frame("s2", { makeType: "storyboard", makeId: m, page: 1 })];
    expect([...shotNumbers(sb)]).toEqual([["s1", 1], ["s2", 2], ["s3", 3]]);
    expect(buildLayerRows({ frames: sb, children: new Map(), items: [], sections: [] }).map((r) => `${r.id}=${r.name}`)).toEqual(["s2=Shot 2", "s1=Shot 1", "s3=Shot 3"]);
    expect(shotNumbers([frame("solo", { makeType: "storyboard", makeId: null })]).get("solo")).toBe(1);
    expect(buildLayerRows({ frames: [], children: new Map(), items: [card("a", "A", "b"), card("b", "B", "a")], sections: [] }).length).toBeLessThanOrEqual(2);

    const fs = Array.from({ length: 20 }, (_, i) => frame(`f${i}`, { name: `Frame ${i}` }));
    const t0 = performance.now();
    const big = buildLayerRows({ frames: fs, children: new Map(fs.map((f) => [f.id, Array.from({ length: 5 }, (_, j) => text(`${f.id}t${j}`, f.id, `Line ${j}`))])), items: Array.from({ length: 80 }, (_, i) => card(`c${i}`, `Card ${i}`)), sections: [] });
    expect([performance.now() - t0 < 50, big.length, new Set(big.map((r) => r.id)).size]).toEqual([true, 200, 200]);
  });

  it("handles nodeName, slot prefixes, custom names, and exploded parts", () => {
    expect([nodeName(text("t", "f", "  Big\nsale today  ")), nodeName(text("t", "f", "x".repeat(60))).length, nodeName(text("t", "f", "   ", { name: "Headline" })), nodeName(layer("l", "f", { cache: { title: "Red chair" } })), nodeName(layer("l", "f", { name: "sb.still" })), nodeName({ ...box, id: "s", type: "shape", name: "Rectangle", parentId: "f" } as unknown as NativeNode)]).toEqual(["Big sale today", 40, "Headline", "Red chair", "Still image", "Rectangle"]);
    for (const n of ["ad.headline", "ad.cta", "ad.", "brand.swatch.0", "brand.asset.2", "brand.", "sb.still", "sb.still.2"]) expect(isSlotName(n)).toBe(true);
    for (const n of ["photo.jpg", "hero.png", "v1.2", "Headline", "ad", "brand", "app.statusbar.time"]) expect(isSlotName(n)).toBe(false);
    expect([
      nodeName(text("t", "f", "Big sale", { name: "Headline" })), nodeName(text("t", "f", "Big sale", { name: "text" })),
      nodeName(text("t", "f", "Sample words", { name: "Inter", fontFamily: "Inter" } as Partial<NativeNode>)),
      nodeName(layer("l", "f", { name: "Hero", cache: { title: "Red chair" } })), nodeName(layer("l", "f", { name: "layer", cache: { title: "Red chair" } })), nodeName(layer("l", "f", { name: "sb.still", cache: { title: "Red chair" } })),
    ]).toEqual(["Headline", "Big sale", "Sample words", "Hero", "Red chair", "Red chair"]);

    const by = new Map(buildLayerRows({
      frames: [frame("f1")], children: new Map([["f1", [text("t1", "f1", "Big sale", { name: "Headline" }), layer("l1", "f1", { name: "ad.headline" })]]]),
      items: [card("c1", "Chair", null, { name: "Mine" } as Partial<CanvasItemNode>), card("p1", "Poster · Palette", "c0", { name: "Mine · Palette", part: "palette" } as Partial<CanvasItemNode>), card("c0", "Poster"), card("c2", "Poster", null, { name: "Shoot · Day 2" } as Partial<CanvasItemNode>), card("c3", "Poster", null, { name: "Poster · Day 2" } as Partial<CanvasItemNode>)],
      sections: [],
    }).map((r) => [r.id, r]));
    expect(by.get("t1")).toMatchObject({ band: "layer", custom: true, resetName: "Big sale", renameBlock: null });
    expect(by.get("l1")).toMatchObject({ custom: false, renameBlock: "slot" });
    expect(by.get("c1")).toMatchObject({ band: "card", name: "Mine", custom: true, resetName: "Chair" });
    expect(by.get("p1")).toMatchObject({ name: "Poster · Palette", custom: false });
    expect(by.get("c2")).toMatchObject({ name: "Shoot · Day 2", custom: true, resetName: "Poster" });
    expect(by.get("c3")).toMatchObject({ name: "Poster · Day 2", custom: true, resetName: "Poster" });
  });

  describe("sameLayerInput", () => {
    const B: LayerTreeInput = {
      frames: [frame("f1", { name: "Spring ad" }), frame("s1", { makeType: "storyboard", makeId: "m1", page: 0 } as Partial<FrameNode>), frame("s2", { makeType: "storyboard", makeId: "m1", page: 1 } as Partial<FrameNode>), frame("f2", { name: "In sec", parentId: "sec" } as Partial<FrameNode>)],
      children: new Map([["f1", [layer("l1", "f1", { cache: { title: "Beach" } }), text("t1", "f1", "Big sale this weekend")]]]),
      items: [card("c1", "Base"), card("c2", "Note", "c1"), card("c3", "Loose")],
      sections: [section("sec", "Moodboard")],
    };
    const rows = (i: LayerTreeInput) => JSON.stringify(buildLayerRows(i));
    const swap = <T,>(a: readonly T[], i: number, j: number) => { const c = [...a]; [c[i], c[j]] = [c[j]!, c[i]!]; return c; };
    const kids = (f: (k: NativeNode[]) => NativeNode[]) => new Map([["f1", f([...B.children.get("f1")!])]]);
    const cases: [string, LayerTreeInput][] = [
      ["frame z-order", { ...B, frames: swap(B.frames, 0, 3) }], ["layer z-order", { ...B, children: kids((k) => swap(k, 0, 1)) }],
      ["card z-order", { ...B, items: swap(B.items, 0, 2) }], ["frame added", { ...B, frames: [...B.frames, frame("f9", { name: "New" })] }],
      ["frame deleted", { ...B, frames: B.frames.slice(1) }], ["layer added", { ...B, children: kids((k) => [...k, text("t2", "f1", "More")]) }],
      ["layer deleted", { ...B, children: kids((k) => k.slice(1)) }], ["card added", { ...B, items: [...B.items, card("c9", "New")] }],
      ["card deleted", { ...B, items: B.items.slice(0, 2) }], ["text edit", { ...B, children: kids((k) => k.map((n) => (n.id === "t1" ? ({ ...n, text: "Spring" } as NativeNode) : n))) }],
      ["image title", { ...B, children: kids((k) => k.map((n) => (n.id === "l1" ? ({ ...n, cache: { title: "Dunes" } } as unknown as NativeNode) : n))) }],
      ["frame rename", { ...B, frames: B.frames.map((f) => (f.id === "f1" ? { ...f, name: "Summer" } : f)) }],
      ["shot page", { ...B, frames: B.frames.map((f) => (f.id === "s1" ? { ...f, page: 5 } : f)) }],
      ["card attach", { ...B, items: B.items.map((c) => (c.id === "c3" ? { ...c, parentId: "c1" } : c)) }],
      ["card into section", { ...B, items: B.items.map((c) => (c.id === "c3" ? { ...c, parentId: "sec" } : c)) }],
      ["frame out of section", { ...B, frames: B.frames.map((f) => (f.id === "f2" ? { ...f, parentId: null } : f)) }],
      ["card title", { ...B, items: B.items.map((c) => (c.id === "c1" ? ({ ...c, cache: { ...c.cache!, title: "Renamed" } } as CanvasItemNode) : c)) }],
      ["hidden", { ...B, items: B.items.map((c) => (c.id === "c2" ? { ...c, visible: false } : c)) }],
      ["locked", { ...B, children: kids((k) => k.map((n) => (n.id === "t1" ? ({ ...n, locked: true } as NativeNode) : n))) }],
      ["section renamed", { ...B, sections: [section("sec", "Board")] }],
    ];
    it.each(cases)("%s invalidates cached input", (_n, next) => { expect(rows(next)).not.toBe(rows(B)); expect(sameLayerInput(B, next)).toBe(false); });
    it("keeps input on geometry-only changes", () => {
      const move = <T extends { left: number; top: number; width: number }>(n: T) => ({ ...n, left: n.left + 50, top: n.top - 20, width: n.width * 2 });
      const next: LayerTreeInput = { frames: B.frames.map(move), children: kids((k) => k.map(move)), items: B.items.map(move), sections: B.sections };
      expect([rows(next) === rows(B), sameLayerInput(B, next)]).toEqual([true, true]);
    });
  });
});
