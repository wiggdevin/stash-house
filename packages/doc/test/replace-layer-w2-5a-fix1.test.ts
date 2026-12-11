/**
 * W2-5a fix batch 1 (review of a1a58f4f). BLOCK 1: a layer that came from a card keeps the card's draw cache and part
 * list on the same map; a new picture refreshes both, so the membership undo back to a card stays valid. WARN 1: every
 * binding key (and the card draw) is written on each replace, so two peers converge on one whole binding. WARN 3: a raw
 * `.svg` file is refused; its `.svg.png` render is not.
 */
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { mediaUrl, type MediaRef } from "@stash/schema";
import {
  addLayer,
  applyMembership,
  createCanvasDoc,
  createFrame,
  createUndoManager,
  LOCAL,
  markMembershipStep,
  membershipUndoProblem,
  orderMembership,
  placeItem,
  planCardToLayer,
  replaceLayerItem,
  trackMembership,
  updateProblem,
  type CardDraw,
  type LayerSourceItem,
  type MembershipStep,
} from "../src/index.ts";

const AGENT = "agent:chat" as const;
type Ref = { root: "store" | "library"; path: string };
const store = (path: string): Ref => ({ root: "store", path });
const image = (id: string, colors: string[], parts: string[]) =>
  ({
    id,
    kind: "image",
    title: `T ${id}`,
    colors,
    canvas: { parts },
    cover: { media: store(`${id}/c.jpg`), width: 1600, height: 900 },
    payload: { media: store(`${id}/r.png`), width: 1600, height: 900 },
  }) as LayerSourceItem & { colors: string[]; canvas: { parts: string[] } };
const A = image("u_" + "a".repeat(32), ["#aa0000"], ["cover"]);
const B = image("u_" + "b".repeat(32), ["#00bb00", "#0000bb"], []);
/** A design kit whose first asset is an image: another kind and a part, for the two-peer case. */
const K = {
  id: "u_" + "d".repeat(32),
  kind: "design-kit",
  title: "Kit",
  colors: [],
  canvas: { parts: ["assets[0]"] },
  cover: { media: store("kit/c.jpg"), width: 1200, height: 800 },
  assets: [{ kind: "image", media: store("kit/a0.png"), poster: null, width: 640, height: 480 }],
  payload: {},
} as unknown as LayerSourceItem & { colors: string[]; canvas: { parts: string[] } };
const ITEMS = new Map<string, LayerSourceItem>([A, B, K].map((i) => [i.id, i]));
const resolveItem = (id: string) => ITEMS.get(id) ?? null;

/** The placement rule (agent place_item / web cacheFromSummary) for these fixtures, open mode. */
const draw = (i: { title?: string; cover?: { media: MediaRef; width: number | null; height: number | null } | null; colors?: string[] }): CardDraw => ({
  title: i.title ?? "",
  cover: i.cover ? mediaUrl(i.cover.media, undefined, "open") : null,
  width: i.cover?.width ?? 400,
  height: i.cover?.height ?? 500,
  ...(i.colors?.length ? { colors: i.colors.slice(0, 5) } : {}),
});
const cardOf = (i: typeof A) => ({ cache: draw(i), parts: i.canvas.parts });

const json = (d: Y.Doc, id: string) => (d.getMap("artboards").get(id) as Y.Map<unknown>).toJSON() as Record<string, unknown>;
const peer = (d: Y.Doc, clientID?: number) => {
  const v = new Y.Doc();
  if (clientID !== undefined) v.clientID = clientID;
  Y.applyUpdate(v, Y.encodeStateAsUpdate(d));
  return v;
};
const delta = (d: Y.Doc, base: Y.Doc) => Y.encodeStateAsUpdate(d, Y.encodeStateVector(base));
const apply = (doc: Y.Doc, steps: MembershipStep[]) => {
  const plan = orderMembership(doc, steps);
  if (typeof plan === "string") throw new Error(plan);
  applyMembership(doc, plan, LOCAL);
};
const step = (r: MembershipStep | string) => {
  if (typeof r === "string") throw new Error(r);
  return r;
};
const BINDING = ["itemId", "itemKind", "part", "media", "mediaKind"] as const;
const binding = (n: Record<string, unknown>) => Object.fromEntries(BINDING.map((k) => [k, n[k] ?? null]));
const bindingOf = (i: LayerSourceItem, part: string | null, media: Ref) => ({ itemId: i.id, itemKind: i.kind, part, media, mediaKind: "image" });

/** Frame F and card c of A (named "Hero"), moved into F by the person's membership gesture on `a`, tracked for undo. */
function cardLayer() {
  const base = createCanvasDoc();
  const F = createFrame(base, { makeType: "ad", presetId: "ad-square", name: "F", x: 0, y: 0 }, LOCAL);
  const c = placeItem(base, { itemId: A.id, itemKind: "image", x: 5000, y: 0, name: "Hero", cache: draw(A), parts: A.canvas.parts }, LOCAL);
  const a = peer(base);
  const um = createUndoManager(a, LOCAL);
  trackMembership(um);
  const s = step(planCardToLayer(a, c, F, A));
  apply(a, [s]);
  markMembershipStep(um, [s]);
  return { base, a, um, F, c };
}

describe("BLOCK 1: a layer that came from a card gets the new item's card draw", () => {
  it("leaves nothing of A on the layer, keeps box, crop, name and style, and the undo back to a card is valid", () => {
    const { base, a, um, c } = cardLayer();
    const was = json(a, c);
    expect(was.type).toBe("layer");
    expect(was.cache).toEqual(draw(A));
    expect(was.parts).toEqual(["cover"]);

    replaceLayerItem(a, c, { item: B, card: cardOf(B) }, AGENT);

    const now = json(a, c);
    // Name stays by decision (it is A's card name "Hero", not A's id or title).
    const { name: _name, ...rest } = now;
    expect(JSON.stringify(rest)).not.toContain(A.id);
    expect(JSON.stringify(rest)).not.toContain("#aa0000");
    expect(now.cache).toEqual(draw(B));
    expect(now.parts).toEqual([]);
    for (const k of ["left", "top", "width", "height", "fit", "role", "name", "parentId", "orderIndex"]) expect(now[k]).toEqual(was[k]);

    const opts = { resolveItem, mediaPathPrefix: "" };
    expect(membershipUndoProblem(a, um, "undo", opts)).toBeNull();
    um.undo();
    expect(json(a, c)).toMatchObject({ type: "item", itemId: B.id, cache: draw(B) });
    const server = peer(base);
    expect(updateProblem(server, delta(a, server), opts)).toBeNull();
    expect(membershipUndoProblem(a, um, "redo", opts)).toBeNull();
    um.redo();
    expect(json(a, c)).toMatchObject({ type: "layer", itemId: B.id });
  });

  it("refuses a layer with a card draw when the caller gives no new draw, and writes nothing", () => {
    const { a, c } = cardLayer();
    const before = JSON.stringify(json(a, c));
    expect(() => replaceLayerItem(a, c, { item: B }, AGENT)).toThrow(/card/);
    expect(JSON.stringify(json(a, c))).toBe(before);
  });

  it("a native layer (no card draw) gets none", () => {
    const { a, F } = cardLayer();
    const l = addLayer(a, { frameId: F, itemId: A.id, itemKind: "image", part: null, media: store(`${A.id}/r.png`), mediaKind: "image", item: A, width: 100, height: 100 }, LOCAL);
    replaceLayerItem(a, l, { item: B, card: cardOf(B) }, AGENT);
    expect(json(a, l).cache).toBeUndefined();
    expect(json(a, l).parts).toBeUndefined();
  });
});

describe("WARN 1: two peers replacing the same layer converge on one whole binding", () => {
  const nativeBase = () => {
    const base = createCanvasDoc();
    const F = createFrame(base, { makeType: "ad", presetId: "ad-square", name: "F", x: 0, y: 0 }, LOCAL);
    const L = addLayer(base, { frameId: F, itemId: A.id, itemKind: "image", part: null, media: store(`${A.id}/r.png`), mediaKind: "image", item: A, width: 100, height: 100 }, LOCAL);
    return { base, L };
  };
  const cardBase = () => {
    const { a, c } = cardLayer();
    return { base: a, L: c };
  };
  const WHOLE = [bindingOf(B, null, store(`${B.id}/r.png`)), bindingOf(K, "assets[0]", store("kit/a0.png"))];

  for (const [shape, make] of [["native layer", nativeBase], ["layer from a card", cardBase]] as const) {
    // Yjs settles a two-way write to one key by client id, so both winners are tried, in both delivery orders.
    for (const [xId, yId] of [[900_001, 100], [100, 900_001]]) {
      for (const order of ["x first", "y first"] as const) {
        it(`${shape}: B on x (client ${xId}) vs kit assets[0] on y (client ${yId}), ${order}`, () => {
          const { base, L } = make();
          const x = peer(base, xId);
          const y = peer(base, yId);
          replaceLayerItem(x, L, { item: B, card: cardOf(B) }, AGENT);
          replaceLayerItem(y, L, { item: K, part: "assets[0]", card: cardOf(K) }, AGENT);
          const server = peer(base);
          const updates = order === "x first" ? [delta(x, base), delta(y, base)] : [delta(y, base), delta(x, base)];
          for (const u of updates) {
            expect(updateProblem(server, u, { resolveItem })).toBeNull();
            Y.applyUpdate(server, u);
          }
          const n = json(server, L);
          expect(WHOLE).toContainEqual(binding(n));
          if (n.cache !== undefined) expect(n.cache).toEqual(draw(n.itemId === B.id ? B : K));
        });
      }
    }
  }
});

describe("WARN 3: raw SVG is refused, its .svg.png render is not", () => {
  const svgItem = (path: string): LayerSourceItem => ({ id: "u_" + "f".repeat(32), kind: "image", title: "Mark", payload: { media: { root: "library", path }, width: 512, height: 512 } });
  for (const path of ["logos/mark.svg", "logos/MARK.SVG"]) {
    it(`refuses ${path} and writes nothing`, () => {
      const { base: doc, L } = (() => {
        const base = createCanvasDoc();
        const F = createFrame(base, { makeType: "ad", presetId: "ad-square", name: "F", x: 0, y: 0 }, LOCAL);
        return { base, L: addLayer(base, { frameId: F, itemId: A.id, itemKind: "image", part: null, media: store(`${A.id}/r.png`), mediaKind: "image", item: A, width: 100, height: 100 }, LOCAL) };
      })();
      const before = JSON.stringify(json(doc, L));
      expect(() => replaceLayerItem(doc, L, { item: svgItem(path) }, AGENT)).toThrow(/svg/i);
      expect(JSON.stringify(json(doc, L))).toBe(before);
    });
  }
  it("allows the .svg.png render", () => {
    const doc = createCanvasDoc();
    const F = createFrame(doc, { makeType: "ad", presetId: "ad-square", name: "F", x: 0, y: 0 }, LOCAL);
    const L = addLayer(doc, { frameId: F, itemId: A.id, itemKind: "image", part: null, media: store(`${A.id}/r.png`), mediaKind: "image", item: A, width: 100, height: 100 }, LOCAL);
    replaceLayerItem(doc, L, { item: svgItem("logos/mark.svg.png") }, AGENT);
    expect(json(doc, L).media).toEqual({ root: "library", path: "logos/mark.svg.png" });
  });
});
