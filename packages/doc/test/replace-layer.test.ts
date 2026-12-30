import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { mediaUrl, type MediaRef } from "@stash/schema";
import {
  addLayer, addShape, addText, createCanvasDoc, createFrame, createUndoManager,
  layerEditProblem, markMembershipStep, membershipUndoProblem, placeItem,
  planCardToLayer, replaceLayerItem, setFrameMake, setLocked, setStyle, STILL_SLOT,
  trackMembership, updateProblem, type CardDraw, type LayerSourceItem, type MembershipStep,
} from "../src/index.ts";
import { applySteps, arts, cloneDoc, delta, gateOf, recorder, U } from "./helpers.ts";

const AGENT = "agent:chat" as const;
type Ref = { root: "store" | "library"; path: string };
const store = (path: string): Ref => ({ root: "store", path });
const img = (id: string, colors: string[], parts: string[], w = 1600, h = 900) =>
  ({ id, kind: "image", title: `T ${id}`, colors, canvas: { parts }, cover: { media: store(`${id}/c.jpg`), width: w, height: h }, payload: { media: store(`${id}/r.png`), width: w, height: h } }) as LayerSourceItem & { colors: string[]; canvas: { parts: string[] } };
const A = img("u_" + "a".repeat(32), ["#aa0000"], ["cover"]);
const B = img("u_" + "b".repeat(32), ["#00bb00", "#0000bb"], [], 800, 800);
const V: LayerSourceItem = { id: "u_" + "c".repeat(32), kind: "video", title: "V", payload: { media: store("v/v.mp4"), width: 1920, height: 1080 } };
const K = { id: "u_" + "d".repeat(32), kind: "design-kit", title: "Kit", colors: [], canvas: { parts: ["assets[0]"] }, cover: { media: store("kit/c.jpg"), width: 1200, height: 800 }, assets: [{ kind: "image", media: store("kit/a0.png"), poster: null, width: 640, height: 480 }], payload: {} } as unknown as LayerSourceItem & { colors: string[]; canvas: { parts: string[] } };
const ITEMS = new Map<string, LayerSourceItem>([A, B, V, K].map((i) => [i.id, i]));
const resolveItem = (id: string) => ITEMS.get(id) ?? null;
const draw = (i: { title?: string; cover?: { media: MediaRef; width: number | null; height: number | null } | null; colors?: string[] }): CardDraw => ({
  title: i.title ?? "", cover: i.cover ? mediaUrl(i.cover.media, undefined, "open") : null,
  width: i.cover?.width ?? 400, height: i.cover?.height ?? 500, ...(i.colors?.length ? { colors: i.colors.slice(0, 5) } : {}),
});
const cardOf = (i: typeof A) => ({ cache: draw(i), parts: i.canvas.parts });
const json = (d: Y.Doc, id: string) => arts(d).get(id)!.toJSON() as Record<string, unknown>;
const BINDING = ["itemId", "itemKind", "part", "media", "mediaKind"] as const;
const binding = (n: Record<string, unknown>) => Object.fromEntries(BINDING.map((k) => [k, n[k] ?? null]));
function canvas() {
  const doc = createCanvasDoc();
  const F = createFrame(doc, { makeType: "ad", presetId: "ad-square", name: "F", x: 0, y: 0 }, U);
  const L = addLayer(doc, { frameId: F, itemId: A.id, itemKind: "image", part: null, media: store(`${A.id}/r.png`), mediaKind: "image", item: A, x: 40, y: 60, width: 500, height: 300, fit: "contain", role: "component", name: "Hero shot" }, U);
  const back = addShape(doc, { frameId: F, shape: "rect", x: 0, y: 0, width: 10, height: 10 }, U);
  const T = addText(doc, { frameId: F, width: 200, height: 40, text: "Winter sale" }, U);
  setStyle(doc, [L], { radius: 12, opacity: 0.8 }, U);
  return { doc, F, L, T, back };
}
function cardLayer() {
  const base = createCanvasDoc();
  const F = createFrame(base, { makeType: "ad", presetId: "ad-square", name: "F", x: 0, y: 0 }, U);
  const c = placeItem(base, { itemId: A.id, itemKind: "image", x: 5000, y: 0, name: "Hero", cache: draw(A), parts: A.canvas.parts }, U);
  const a = cloneDoc(base), um = createUndoManager(a, U);
  trackMembership(um);
  const s = planCardToLayer(a, c, F, A) as MembershipStep;
  applySteps(a, [s]);
  markMembershipStep(um, [s]);
  return { base, a, um, F, c };
}

describe("replaceLayerItem & layerEditProblem", () => {
  it("keeps every field except binding, runs in one tx, and passes/refuses sync checks", () => {
    const { doc, L, F } = canvas();
    arts(doc).get(L)!.set("anim", [{ prop: "opacity", t: 0, dur: 1, from: 0, to: 1, ease: "linear" }]);
    const before = json(doc, L), server = cloneDoc(doc), sv = Y.encodeStateVector(doc), seen = recorder(doc);
    const out = replaceLayerItem(doc, L, { item: B, part: null }, AGENT);
    expect(seen).toEqual([AGENT]);
    const after = json(doc, L);
    for (const k of Object.keys(before)) if (!(BINDING as readonly string[]).includes(k)) expect(after[k]).toEqual(before[k]);
    expect(after).toMatchObject({ parentId: F, itemId: B.id, media: store(`${B.id}/r.png`) });
    expect(out).toEqual({ nodeId: L, before: { itemId: A.id, part: null }, after: { itemId: B.id, part: null } });
    expect(updateProblem(server, Y.encodeStateAsUpdate(doc, sv), { resolveItem })).toBeNull();
    const bad = (fields: Record<string, unknown>) => gateOf(server, (p) => p.transact(() => Object.entries(fields).forEach(([k, v]) => arts(p).get(L)!.set(k, v)), AGENT), { resolveItem });
    expect(bad({ itemId: B.id, itemKind: "video", media: store(`${B.id}/r.png`) })).toMatch(/is a video, the item is a image/);
    expect(bad({ itemId: "u_" + "f".repeat(32), itemKind: "image", media: store(`${B.id}/r.png`) })).toMatch(/was not found/);
    expect(bad({ itemId: B.id, itemKind: "image", media: store(`${A.id}/r.png`) })).toMatch(/not the media of item/);
  });
  it("refuses bad sources, raw SVG, non-image layers, locks, site frames, shot stills & placeholders", () => {
    const { doc, L, T, back, F } = canvas();
    const snap = JSON.stringify(doc.getMap("artboards").toJSON());
    expect(() => replaceLayerItem(doc, L, { item: { ...B, kind: "video" } }, AGENT)).toThrow(/video/);
    expect(() => replaceLayerItem(doc, L, { item: B, part: "assets[3]" }, AGENT)).toThrow(/has no assets\[3\]/);
    expect(() => replaceLayerItem(doc, L, { item: V }, AGENT)).toThrow(/video/);
    expect(() => replaceLayerItem(doc, L, { item: { id: "u_" + "e".repeat(32), kind: "image", payload: { media: { root: "remote", url: "https://x.test/a.png" } } } }, AGENT)).toThrow(/remote/);
    for (const path of ["logos/mark.svg", "logos/MARK.SVG"]) {
      expect(() => replaceLayerItem(doc, L, { item: { id: "u_" + "f".repeat(32), kind: "image", title: "Mark", payload: { media: { root: "library", path }, width: 512, height: 512 } } }, AGENT)).toThrow(/svg/i);
    }
    expect(JSON.stringify(doc.getMap("artboards").toJSON())).toBe(snap);
    replaceLayerItem(doc, L, { item: { id: "u_" + "f".repeat(32), kind: "image", title: "Mark", payload: { media: { root: "library", path: "logos/mark.svg.png" }, width: 512, height: 512 } } }, AGENT);
    expect(json(doc, L).media).toEqual({ root: "library", path: "logos/mark.svg.png" });
    expect(() => replaceLayerItem(doc, T, { item: B }, AGENT)).toThrow(/text node, not an image layer/);
    expect(() => replaceLayerItem(doc, back, { item: B }, AGENT)).toThrow(/shape node, not an image layer/);
    expect(() => replaceLayerItem(doc, F, { item: B }, AGENT)).toThrow(/frame node, not an image layer/);
    setLocked(doc, [L], true, U); expect(() => replaceLayerItem(doc, L, { item: B }, AGENT)).toThrow(/is locked/);
    setLocked(doc, [L], false, U); setLocked(doc, [F], true, U);
    expect(() => replaceLayerItem(doc, L, { item: B }, AGENT)).toThrow(/in locked frame/);
    expect(layerEditProblem(doc, T, "text")).toMatch(/in locked frame/);
    setLocked(doc, [F], false, U);
    expect(layerEditProblem(doc, T, "text")).toBeNull();
    expect(layerEditProblem(doc, L, "text")).toMatch(/layer node, not a text layer/);
    expect(layerEditProblem(doc, "nope", "text")).toMatch(/not found/);
    const site = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "S", x: 5000, y: 0 }, U);
    const sl = addLayer(doc, { frameId: site, itemId: A.id, itemKind: "image", part: null, media: store(`${A.id}/r.png`), mediaKind: "image", width: 100, height: 100 }, U);
    const st = addText(doc, { frameId: site, width: 200, height: 40, text: "hero" }, U);
    expect(() => replaceLayerItem(doc, sl, { item: B }, AGENT)).toThrow(/site frame.*change_site/);
    expect(layerEditProblem(doc, st, "text")).toBeNull();
    setFrameMake(doc, site, "m_" + "a".repeat(32), U);
    expect(layerEditProblem(doc, st, "text")).toMatch(/built site.*change_site/);
    const shot = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", name: "Shot", x: 9000, y: 0 }, U);
    expect(layerEditProblem(doc, shot, "text")).toMatch(/caption is a shot field/);
    setFrameMake(doc, shot, "m_" + "d".repeat(32), U);
    const still = addLayer(doc, { frameId: shot, itemId: A.id, itemKind: "image", part: null, media: store(`${A.id}/r.png`), mediaKind: "image", width: 100, height: 100, name: STILL_SLOT }, U);
    expect(() => replaceLayerItem(doc, still, { item: B }, AGENT)).toThrow(/still of storyboard shot.*ShotStillPicker/);
    const other = addLayer(doc, { frameId: shot, itemId: A.id, itemKind: "image", part: null, media: store(`${A.id}/r.png`), mediaKind: "image", width: 100, height: 100, name: "logo" }, U);
    expect(() => replaceLayerItem(doc, other, { item: B }, AGENT)).not.toThrow();
    const vl = addLayer(doc, { frameId: F, itemId: V.id, itemKind: "video", part: null, media: store("v/v.mp4"), mediaKind: "video", width: 100, height: 100 }, U);
    expect(() => replaceLayerItem(doc, vl, { item: B }, AGENT)).toThrow(/draws a video/);
    arts(doc).get(L)!.set("genJobId", "g_" + "1".repeat(32));
    expect(() => replaceLayerItem(doc, L, { item: B }, AGENT)).toThrow(/still being generated/);
  });
  it("refreshes card draw & parts on card-originated layers, keeps undo valid, and refuses missing card draw", () => {
    const { base, a, um, F, c } = cardLayer();
    const was = json(a, c);
    expect(() => replaceLayerItem(a, c, { item: B }, AGENT)).toThrow(/card/);
    expect(json(a, c)).toEqual(was);
    replaceLayerItem(a, c, { item: B, card: cardOf(B) }, AGENT);
    const now = json(a, c), { name: _n, ...rest } = now;
    expect(JSON.stringify(rest)).not.toContain(A.id);
    expect(JSON.stringify(rest)).not.toContain("#aa0000");
    expect(now).toMatchObject({ cache: draw(B), parts: [], name: was.name, left: was.left, top: was.top });
    const opts = { resolveItem, mediaPathPrefix: "" };
    expect(membershipUndoProblem(a, um, "undo", opts)).toBeNull();
    um.undo(); expect(json(a, c)).toMatchObject({ type: "item", itemId: B.id, cache: draw(B) });
    expect(updateProblem(cloneDoc(base), delta(a, base), opts)).toBeNull();
    expect(membershipUndoProblem(a, um, "redo", opts)).toBeNull();
    um.redo(); expect(json(a, c)).toMatchObject({ type: "layer", itemId: B.id });
    const native = addLayer(a, { frameId: F, itemId: A.id, itemKind: "image", part: null, media: store(`${A.id}/r.png`), mediaKind: "image", item: A, width: 100, height: 100 }, U);
    replaceLayerItem(a, native, { item: B, card: cardOf(B) }, AGENT);
    expect(json(a, native).cache).toBeUndefined();
    expect(json(a, native).parts).toBeUndefined();
  });
  it.each(["native", "card"] as const)("two peers replacing the same %s layer converge on one whole binding", (shape) => {
    const whole = [
      { itemId: B.id, itemKind: B.kind, part: null, media: store(`${B.id}/r.png`), mediaKind: "image" },
      { itemId: K.id, itemKind: K.kind, part: "assets[0]", media: store("kit/a0.png"), mediaKind: "image" },
    ];
    for (const [xId, yId] of [[900_001, 100], [100, 900_001]]) {
      for (const xFirst of [true, false]) {
        const { base, L } = shape === "native" ? (() => { const c = canvas(); return { base: c.doc, L: c.L }; })() : (() => { const c = cardLayer(); return { base: c.a, L: c.c }; })();
        const x = cloneDoc(base, xId), y = cloneDoc(base, yId), server = cloneDoc(base);
        replaceLayerItem(x, L, { item: B, card: cardOf(B) }, AGENT);
        replaceLayerItem(y, L, { item: K, part: "assets[0]", card: cardOf(K) }, AGENT);
        for (const u of xFirst ? [delta(x, base), delta(y, base)] : [delta(y, base), delta(x, base)]) {
          expect(updateProblem(server, u, { resolveItem })).toBeNull();
          Y.applyUpdate(server, u);
        }
        const n = json(server, L);
        expect(whole).toContainEqual(binding(n));
        if (n.cache !== undefined) expect(n.cache).toEqual(draw(n.itemId === B.id ? B : K));
      }
    }
  });
});

describe("who chose a layer's picture", () => {
  it("is recorded when the picture changes, whoever changes it", () => {
    const { doc, L } = canvas();
    replaceLayerItem(doc, L, { item: A }, AGENT);
    expect(json(doc, L)).not.toHaveProperty("itemBy");
    replaceLayerItem(doc, L, { item: B }, AGENT);
    expect([json(doc, L).itemBy, json(doc, L).createdBy]).toEqual([AGENT, undefined]);
    replaceLayerItem(doc, L, { item: A }, U);
    expect(json(doc, L).itemBy).toBe(U);
  });
});
