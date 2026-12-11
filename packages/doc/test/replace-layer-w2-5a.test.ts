/**
 * W2-5a: replace a frame layer's picture in place (`replaceLayerItem`) and the shared refusal of an in-place layer
 * edit (`layerEditProblem`, also used by the agent's set_text). Every field but the item binding stays; the sync
 * server's check (`updateProblem` with `resolveItem`) accepts the write and refuses a wrong kind, a missing item and
 * media of another item.
 */
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  addLayer,
  addShape,
  addText,
  createCanvasDoc,
  createFrame,
  layerEditProblem,
  LOCAL,
  replaceLayerItem,
  setFrameMake,
  setLocked,
  setStyle,
  STILL_SLOT,
  updateProblem,
  type LayerSourceItem,
} from "../src/index.ts";

const AGENT = "agent:chat" as const;
const image = (id: string, w = 1600, h = 900): LayerSourceItem => ({ id, kind: "image", title: `T ${id}`, payload: { media: { root: "store", path: `${id}/r.png` }, width: w, height: h } });
const video = (id: string): LayerSourceItem => ({ id, kind: "video", title: id, payload: { media: { root: "store", path: `${id}/v.mp4` }, width: 1920, height: 1080 } });
const A = image("u_" + "a".repeat(32));
const B = image("u_" + "b".repeat(32), 800, 800);
const V = video("u_" + "c".repeat(32));
const ITEMS = new Map([A, B, V].map((i) => [i.id, i]));
const resolveItem = (id: string) => ITEMS.get(id) ?? null;

const node = (doc: Y.Doc, id: string) => (doc.getMap("artboards").get(id) as Y.Map<unknown>).toJSON() as Record<string, unknown>;
const BINDING = ["itemId", "itemKind", "part", "media", "mediaKind"];
const without = (o: Record<string, unknown>, keys: string[]) => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));

function canvas() {
  const doc = createCanvasDoc();
  const F = createFrame(doc, { makeType: "ad", presetId: "ad-square", name: "F", x: 0, y: 0 }, LOCAL);
  const src = A.payload as { media: { root: "store"; path: string } };
  const L = addLayer(doc, { frameId: F, itemId: A.id, itemKind: "image", part: null, media: src.media, mediaKind: "image", item: A, x: 40, y: 60, width: 500, height: 300, fit: "contain", role: "component", name: "Hero shot" }, LOCAL);
  const back = addShape(doc, { frameId: F, shape: "rect", x: 0, y: 0, width: 10, height: 10 }, LOCAL);
  const T = addText(doc, { frameId: F, width: 200, height: 40, text: "Winter sale" }, LOCAL);
  setStyle(doc, [L], { radius: 12, opacity: 0.8 }, LOCAL);
  return { doc, F, L, T, back };
}

describe("replaceLayerItem", () => {
  it("keeps every field but the item binding, and the sync server accepts the update", () => {
    const { doc, L, F } = canvas();
    (doc.getMap("artboards").get(L) as Y.Map<unknown>).set("anim", [{ prop: "opacity", t: 0, dur: 1, from: 0, to: 1, ease: "linear" }]);
    const before = node(doc, L);
    const server = new Y.Doc();
    Y.applyUpdate(server, Y.encodeStateAsUpdate(doc));
    const sv = Y.encodeStateVector(doc);

    const out = replaceLayerItem(doc, L, { item: B, part: null }, AGENT);

    const after = node(doc, L);
    expect(without(after, BINDING)).toEqual(without(before, BINDING));
    for (const k of ["id", "parentId", "left", "top", "width", "height", "orderIndex", "fit", "role", "radius", "opacity", "name", "anim", "locked", "visible"]) expect(after[k]).toEqual(before[k]);
    expect(after.parentId).toBe(F);
    expect(after.itemId).toBe(B.id);
    expect(after.media).toEqual((B.payload as { media: unknown }).media);
    expect(after.media).not.toEqual(before.media);
    expect(out).toEqual({ nodeId: L, before: { itemId: A.id, part: null }, after: { itemId: B.id, part: null } });
    expect(updateProblem(server, Y.encodeStateAsUpdate(doc, sv), { resolveItem })).toBeNull();
  });

  it("is one transaction with the caller's origin", () => {
    const { doc, L } = canvas();
    const origins: unknown[] = [];
    doc.on("afterTransaction", (t: Y.Transaction) => origins.push(t.origin));
    replaceLayerItem(doc, L, { item: B }, AGENT);
    expect(origins).toEqual([AGENT]);
  });

  it("refuses a layer bound to a wrong kind, a missing item and media of another item (sync check)", () => {
    const { doc, L } = canvas();
    const server = new Y.Doc();
    Y.applyUpdate(server, Y.encodeStateAsUpdate(doc));
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
    const sv = Y.encodeStateVector(peer);
    const patch = (fields: Record<string, unknown>) => {
      const m = peer.getMap("artboards").get(L) as Y.Map<unknown>;
      peer.transact(() => Object.entries(fields).forEach(([k, v]) => m.set(k, v)), AGENT);
      const u = Y.encodeStateAsUpdate(peer, sv);
      return updateProblem(server, u, { resolveItem });
    };
    expect(patch({ itemId: B.id, itemKind: "video", media: (B.payload as { media: unknown }).media })).toMatch(/is a video, the item is a image/);
    expect(patch({ itemId: "u_" + "f".repeat(32), itemKind: "image", media: (B.payload as { media: unknown }).media })).toMatch(/was not found/);
    expect(patch({ itemId: B.id, itemKind: "image", media: (A.payload as { media: unknown }).media })).toMatch(/not the media of item/);
  });

  it("the op itself refuses a wrong kind, a missing part and a video source, writing nothing", () => {
    const { doc, L } = canvas();
    const before = JSON.stringify(doc.getMap("artboards").toJSON());
    expect(() => replaceLayerItem(doc, L, { item: { ...B, kind: "video" } }, AGENT)).toThrow(/draws a video|video/);
    expect(() => replaceLayerItem(doc, L, { item: B, part: "assets[3]" }, AGENT)).toThrow(/has no assets\[3\]/);
    expect(() => replaceLayerItem(doc, L, { item: V }, AGENT)).toThrow(/video/);
    expect(() => replaceLayerItem(doc, L, { item: { id: "u_" + "e".repeat(32), kind: "image", payload: { media: { root: "remote", url: "https://x.test/a.png" } } } }, AGENT)).toThrow(/remote/);
    expect(JSON.stringify(doc.getMap("artboards").toJSON())).toBe(before);
  });

  it("refuses a text node, a shape, a locked layer, a layer of a locked frame, a site frame and a shot's still", () => {
    const { doc, L, T, back, F } = canvas();
    expect(() => replaceLayerItem(doc, T, { item: B }, AGENT)).toThrow(/is a text node, not an image layer/);
    expect(() => replaceLayerItem(doc, back, { item: B }, AGENT)).toThrow(/is a shape node, not an image layer/);
    expect(() => replaceLayerItem(doc, F, { item: B }, AGENT)).toThrow(/is a frame node, not an image layer/);
    setLocked(doc, [L], true, LOCAL);
    expect(() => replaceLayerItem(doc, L, { item: B }, AGENT)).toThrow(/is locked/);
    setLocked(doc, [L], false, LOCAL);
    setLocked(doc, [F], true, LOCAL);
    expect(() => replaceLayerItem(doc, L, { item: B }, AGENT)).toThrow(/in locked frame/);

    const site = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "S", x: 5000, y: 0 }, LOCAL);
    const src = A.payload as { media: { root: "store"; path: string } };
    const sl = addLayer(doc, { frameId: site, itemId: A.id, itemKind: "image", part: null, media: src.media, mediaKind: "image", width: 100, height: 100 }, LOCAL);
    expect(() => replaceLayerItem(doc, sl, { item: B }, AGENT)).toThrow(/site frame.*change_site/);

    const shot = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", name: "Shot", x: 9000, y: 0 }, LOCAL);
    setFrameMake(doc, shot, "m_" + "d".repeat(32), LOCAL);
    const still = addLayer(doc, { frameId: shot, itemId: A.id, itemKind: "image", part: null, media: src.media, mediaKind: "image", width: 100, height: 100, name: STILL_SLOT }, LOCAL);
    expect(() => replaceLayerItem(doc, still, { item: B }, AGENT)).toThrow(/still of storyboard shot.*ShotStillPicker/);
    // Any other image layer of a shot is an ordinary layer.
    const other = addLayer(doc, { frameId: shot, itemId: A.id, itemKind: "image", part: null, media: src.media, mediaKind: "image", width: 100, height: 100, name: "logo" }, LOCAL);
    expect(() => replaceLayerItem(doc, other, { item: B }, AGENT)).not.toThrow();
  });

  it("refuses a video layer and a running generation placeholder", () => {
    const { doc, F, L } = canvas();
    const vsrc = V.payload as { media: { root: "store"; path: string } };
    const vl = addLayer(doc, { frameId: F, itemId: V.id, itemKind: "video", part: null, media: vsrc.media, mediaKind: "video", width: 100, height: 100 }, LOCAL);
    expect(() => replaceLayerItem(doc, vl, { item: B }, AGENT)).toThrow(/draws a video/);
    (doc.getMap("artboards").get(L) as Y.Map<unknown>).set("genJobId", "g_" + "1".repeat(32));
    expect(() => replaceLayerItem(doc, L, { item: B }, AGENT)).toThrow(/still being generated/);
  });
});

describe("layerEditProblem for text", () => {
  it("allows an unlocked text layer and refuses the rest with a plain reason", () => {
    const { doc, T, L, F } = canvas();
    expect(layerEditProblem(doc, T, "text")).toBeNull();
    expect(layerEditProblem(doc, L, "text")).toMatch(/is a layer node, not a text layer/);
    expect(layerEditProblem(doc, F, "text")).toMatch(/is a frame node, not a text layer/);
    expect(layerEditProblem(doc, "nope", "text")).toMatch(/not found/);
    setLocked(doc, [F], true, LOCAL);
    expect(layerEditProblem(doc, T, "text")).toMatch(/in locked frame/);
  });

  it("refuses text of a built site, allows text of a site frame with no build", () => {
    const doc = createCanvasDoc();
    const S = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "S", x: 0, y: 0 }, LOCAL);
    const t = addText(doc, { frameId: S, width: 200, height: 40, text: "hero" }, LOCAL);
    expect(layerEditProblem(doc, t, "text")).toBeNull();
    setFrameMake(doc, S, "m_" + "a".repeat(32), LOCAL);
    expect(layerEditProblem(doc, t, "text")).toMatch(/built site.*change_site/);
  });

  it("names the shot fields for a storyboard shot frame (its caption is not a text layer)", () => {
    const doc = createCanvasDoc();
    const shot = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", name: "Shot", x: 0, y: 0 }, LOCAL);
    expect(layerEditProblem(doc, shot, "text")).toMatch(/caption is a shot field/);
  });
});
