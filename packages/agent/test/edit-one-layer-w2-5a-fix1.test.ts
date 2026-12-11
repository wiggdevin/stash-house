/**
 * W2-5a fix batch 1 (review of a1a58f4f), replace_image handler. WARN 2: the target is remembered (its map and its
 * binding) before the item read; a change that lands while the read is pending refuses the call and writes nothing,
 * while a geometry or style change does not. BLOCK 1: a layer that came from a card gets the new item's card draw by
 * place_item's rule.
 */
import {
  applyMembership,
  applySlotPlan,
  createCanvasDoc,
  createFrame,
  ops,
  addLayer,

  orderMembership,
  placeItem,
  planCardToLayer,
  planLayerAcross,
  replaceLayerItem,
  setLocked,
  setStyle,
  type LayerSourceItem,
  type MembershipStep,
} from "@stash/doc";
import type { NodePlan } from "@stash/schema";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { readConfig } from "../src/config";
import { TOOL_HANDLERS as H, type ToolContext } from "../src/tools";

const U = "local-user" as const;
const OTHER = "agent:other" as const;
const base = {
  STASH_API: "http://127.0.0.1:5340/api",
  STASH_SYNC: "ws://127.0.0.1:5341",
  STASH_AGENT_NAME: "chat",
  STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId: "main" }),
  STASH_AGENT_RUN: "r_" + "c".repeat(32),
};
type Ref = { root: "store"; path: string };
const image = (id: string) =>
  ({
    id,
    kind: "image",
    title: `T ${id}`,
    colors: [`#${id.at(-1)!.repeat(6)}`],
    canvas: { parts: [] },
    cover: { media: { root: "store", path: `${id}/c.jpg` }, width: 1200, height: 600 },
    payload: { media: { root: "store", path: `${id}/r.png` }, width: 800, height: 600 },
  }) as LayerSourceItem;
const A = image("u_" + "a".repeat(32));
const B = image("u_" + "b".repeat(32));
const C = image("u_" + "c".repeat(32));
const media = (i: LayerSourceItem) => (i.payload as { media: Ref }).media;

/** A context whose item read waits: `seen` resolves when the read starts, `release()` lets it answer with B. */
function deferredCtx(doc: Y.Doc, selected: string[], grants: string[] = selected) {
  let release!: () => void;
  let called!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const seen = new Promise<void>((r) => (called = r));
  const config = readConfig({ ...base, STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: selected, itemIds: [] }) });
  const ctx: ToolContext = {
    config: { ...config, mode: "open", grantFrameIds: grants },
    canvas: doc,
    budget: { generations: 0, removals: 0 },
    async api(path) {
      called();
      await gate;
      if (path.startsWith(`/items/${B.id}?use=make`)) return new Response(JSON.stringify({ item: B }), { status: 200 });
      return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    },
  };
  return { ctx, release, seen };
}

const map = (doc: Y.Doc, id: string) => doc.getMap("artboards").get(id) as Y.Map<unknown> | undefined;
const attr = (doc: Y.Doc, id: string, k: string) => map(doc, id)?.get(k);

function canvas(by: typeof U | typeof OTHER = OTHER) {
  const doc = createCanvasDoc();
  const F = createFrame(doc, { makeType: "ad", presetId: "ad-square", name: "F", x: 0, y: 0 }, U);
  const G = createFrame(doc, { makeType: "ad", presetId: "ad-square", name: "G", x: 4000, y: 0 }, U);
  const l = addLayer(doc, { frameId: F, itemId: A.id, itemKind: "image", part: null, media: media(A), mediaKind: "image", item: A, x: 10, y: 20, width: 300, height: 200, fit: "cover", name: "Hero" }, by);
  return { doc, F, G, l };
}

/** Start replace_image(l -> B), wait for its item read, run `during`, then let the read answer. */
async function race(ctx: ToolContext, release: () => void, seen: Promise<void>, l: string, during: () => void) {
  const run = H.replace_image(ctx, { nodeId: l, itemId: B.id });
  run.catch(() => {});
  await seen;
  during();
  release();
  return run;
}

describe("WARN 2: replace_image refuses a target changed while its item read is pending", () => {
  it("node deleted: refused, and the layer is not brought back", async () => {
    const { doc, l } = canvas();
    const d = deferredCtx(doc, [l]);
    await expect(race(d.ctx, d.release, d.seen, l, () => ops.deleteNodes(doc, [l], U))).rejects.toThrow(/not found|changed/);
    expect(map(doc, l)).toBeUndefined();
  });

  it("node locked: refused, binding unchanged", async () => {
    const { doc, l } = canvas();
    const d = deferredCtx(doc, [l]);
    await expect(race(d.ctx, d.release, d.seen, l, () => setLocked(doc, [l], true, U))).rejects.toThrow(/locked/);
    expect(attr(doc, l, "itemId")).toBe(A.id);
  });

  it("frame locked: refused, binding unchanged", async () => {
    const { doc, F, l } = canvas();
    const d = deferredCtx(doc, [l]);
    await expect(race(d.ctx, d.release, d.seen, l, () => setLocked(doc, [F], true, U))).rejects.toThrow(/locked/);
    expect(attr(doc, l, "itemId")).toBe(A.id);
  });

  it("layer moved out of its granted frame: refused, binding unchanged", async () => {
    const { doc, F, G, l } = canvas(OTHER);
    const d = deferredCtx(doc, [F], [F]);
    await expect(
      race(d.ctx, d.release, d.seen, l, () => {
        const s = planLayerAcross(doc, l, G);
        if (typeof s === "string") throw new Error(s);
        const plan = orderMembership(doc, [s as MembershipStep]);
        if (typeof plan === "string") throw new Error(plan);
        applyMembership(doc, plan, U);
      }),
    ).rejects.toThrow(/not selected|grant|frame/);
    expect(attr(doc, l, "parentId")).toBe(G);
    expect(attr(doc, l, "itemId")).toBe(A.id);
  });

  it("same-id slot reset by applySlotPlan: refused, the new slot layer keeps its picture", async () => {
    const doc = createCanvasDoc();
    const F = createFrame(doc, { makeType: "ad", presetId: "ad-square", name: "F", x: 0, y: 0 }, U);
    const plan: NodePlan[] = [
      {
        type: "layer",
        slot: "ad.hero",
        x: 0,
        y: 0,
        width: 400,
        height: 300,
        asset: { itemId: A.id, part: null, role: "component", itemKind: "image", title: "A", media: media(A), mediaKind: "image", width: 800, height: 600 },
        fit: "cover",
        pickRole: "component",
        radius: 0,
      },
    ];
    const [l] = applySlotPlan(doc, F, "ad.", "#ffffff", plan, U).ids;
    const first = map(doc, l!);
    const d = deferredCtx(doc, [l!]);
    await expect(race(d.ctx, d.release, d.seen, l!, () => applySlotPlan(doc, F, "ad.", "#ffffff", plan, U))).rejects.toThrow(/changed/);
    expect(map(doc, l!)).not.toBe(first);
    expect(attr(doc, l!, "itemId")).toBe(A.id);
  });

  it("binding changed on the same map: refused, the other change stays", async () => {
    const { doc, l } = canvas();
    const d = deferredCtx(doc, [l]);
    await expect(race(d.ctx, d.release, d.seen, l, () => replaceLayerItem(doc, l, { item: C }, U))).rejects.toThrow(/changed/);
    expect(attr(doc, l, "itemId")).toBe(C.id);
  });

  it("a geometry or style change meanwhile does not refuse, and stays", async () => {
    const { doc, l } = canvas();
    const d = deferredCtx(doc, [l]);
    const left = attr(doc, l, "left") as number;
    await race(d.ctx, d.release, d.seen, l, () => {
      setStyle(doc, [l], { opacity: 0.5 }, U);
      ops.moveNodes(doc, [l], 7, 9, U);
    });
    expect(attr(doc, l, "itemId")).toBe(B.id);
    expect(attr(doc, l, "opacity")).toBe(0.5);
    expect(attr(doc, l, "left")).toBe(left + 7);
  });
});

describe("BLOCK 1: replace_image on a layer that came from a card", () => {
  it("writes B's card draw by place_item's rule (cover URL, size, colours) and B's part list", async () => {
    const doc = createCanvasDoc();
    const F = createFrame(doc, { makeType: "ad", presetId: "ad-square", name: "F", x: 0, y: 0 }, U);
    const a = A as LayerSourceItem & { colors: string[]; cover: { media: Ref; width: number; height: number } };
    const c = placeItem(doc, { itemId: A.id, itemKind: "image", x: 5000, y: 0, cache: { title: a.title!, cover: `/media/store/${a.cover.media.path}`, width: 1200, height: 600, colors: a.colors }, parts: ["cover"] }, U);
    const s = planCardToLayer(doc, c, F, A);
    if (typeof s === "string") throw new Error(s);
    const plan = orderMembership(doc, [s]);
    if (typeof plan === "string") throw new Error(plan);
    applyMembership(doc, plan, U);
    const d = deferredCtx(doc, [c]);
    d.release();
    await H.replace_image(d.ctx, { nodeId: c, itemId: B.id });
    expect(attr(doc, c, "cache")).toEqual({ title: B.title, cover: `/media/store/${B.id}/c.jpg`, width: 1200, height: 600, colors: ["#bbbbbb"] });
    expect(attr(doc, c, "parts")).toEqual([]);
    expect(attr(doc, c, "itemId")).toBe(B.id);
  });
});
