import { addLayer, addText, applyMembership, applySlotPlan, createCanvasDoc, createFrame, ops, orderMembership, placeItem, planCardToLayer, planLayerAcross, replaceLayerItem, setFrameMake, setLocked, setStyle, STILL_SLOT, type LayerSourceItem, type MembershipStep } from "@stash/doc";
import { AGENT_ACTIVE_TOOL_NAMES, CANVAS_WRITE_TOOLS, type NodePlan } from "@stash/schema";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { registeredTools } from "../src/mcp-main";
import { TOOL_HANDLERS as H, type ToolContext } from "../src/tools";
import { jsonRes, makeTestCtx } from "./helpers";

const U = "local-user" as const, OTHER = "agent:other" as const, ME = "agent:chat" as const;
const image = (id: string): LayerSourceItem => ({
  id, kind: "image", title: `T ${id}`, colors: [`#${id.at(-1)!.repeat(6)}`], canvas: { parts: [] },
  cover: { media: { root: "store", path: `${id}/c.jpg` }, width: 1200, height: 600 },
  payload: { media: { root: "store", path: `${id}/r.png` }, width: 800, height: 600 },
} as LayerSourceItem);
const A = image("u_" + "a".repeat(32)), B = image("u_" + "b".repeat(32)), C = image("u_" + "c".repeat(32)), GATED = "u_" + "e".repeat(32);
const media = (i: LayerSourceItem) => (i.payload as { media: { root: "store"; path: string } }).media;
const map = (doc: Y.Doc, id: string) => doc.getMap("artboards").get(id) as Y.Map<unknown> | undefined;
const attr = (doc: Y.Doc, id: string, k: string) => map(doc, id)?.get(k);
const snap = (doc: Y.Doc) => JSON.stringify(doc.getMap("artboards").toJSON());

function ctxFor(doc: Y.Doc, selected: string[], grants: string[] = selected, mode: "open" | "google" = "open") {
  const calls: string[] = [];
  const { ctx } = makeTestCtx({
    canvas: doc, selected, grantFrameIds: grants, mode,
    api: async (path) => {
      calls.push(path);
      if (path.startsWith(`/items/${B.id}?use=make`)) return jsonRes(200, { item: B });
      if (path.startsWith(`/items/${GATED}`)) return jsonRes(403, { error: `item ${GATED} is not in the items this run may use` });
      return jsonRes(404, { error: "not found" });
    },
  });
  return { ctx, calls };
}

function canvas(by: typeof U | typeof OTHER | typeof ME = U, makeType: "ad" | "site" | "storyboard" = "ad") {
  const doc = createCanvasDoc(), preset = { ad: "ad-square", site: "site-desktop", storyboard: "sb-wide" }[makeType];
  const F = createFrame(doc, { makeType, presetId: preset, name: "F", x: 0, y: 0 }, U);
  const G = createFrame(doc, { makeType: "ad", presetId: "ad-square", name: "G", x: 4000, y: 0 }, U);
  const t = addText(doc, { frameId: F, width: 200, height: 40, text: "Winter sale" }, by);
  const l = addLayer(doc, { frameId: F, itemId: A.id, itemKind: "image", part: null, media: media(A), mediaKind: "image", item: A, x: 10, y: 20, width: 300, height: 200, fit: "cover", name: "Hero" }, by);
  return { doc, F, G, t, l };
}

const TOOLS = [
  { name: "set_text" as const, target: (c: ReturnType<typeof canvas>) => c.t, run: (ctx: ToolContext, id: string) => H.set_text(ctx, { nodeId: id, text: "Summer sale" }), wrote: (d: Y.Doc, id: string) => attr(d, id, "text") },
  { name: "replace_image" as const, target: (c: ReturnType<typeof canvas>) => c.l, run: (ctx: ToolContext, id: string) => H.replace_image(ctx, { nodeId: id, itemId: B.id }), wrote: (d: Y.Doc, id: string) => attr(d, id, "itemId") },
];

describe.each(TOOLS)("$name", (t) => {
  const refused = async (c: ReturnType<typeof canvas>, ctx: ToolContext, id: string, msg: RegExp, calls?: string[]) => {
    const before = snap(c.doc);
    await expect(t.run(ctx, id)).rejects.toThrow(msg);
    expect(snap(c.doc)).toBe(before);
    if (calls) expect(calls).toEqual([]);
  };

  it("allows selected, own, or granted-frame layer; refuses unselected, ungranted, google-grant, locked, site and wrong kind", async () => {
    for (const [by, sel, grants] of [[OTHER, (c: any) => [t.target(c)], undefined], [ME, () => [], undefined], [OTHER, (c: any) => [c.F], (c: any) => [c.F]]] as const) {
      const c = canvas(by), id = t.target(c), was = t.wrote(c.doc, id);
      const out = await t.run(ctxFor(c.doc, sel(c), grants?.(c)).ctx, id);
      expect(t.wrote(c.doc, id)).not.toEqual(was);
      expect(String(out)).toMatch(/^\[untrusted/);
    }
    const c = canvas(OTHER), id = t.target(c), NOT_SEL = /was not made by this agent and is not selected/;
    const a = ctxFor(c.doc, []); await refused(c, a.ctx, id, NOT_SEL, a.calls);
    const b = ctxFor(c.doc, [c.F], []); await refused(c, b.ctx, id, NOT_SEL, b.calls);
    const g = ctxFor(c.doc, [c.F], [c.F], "google"); await refused(c, g.ctx, id, NOT_SEL, g.calls);
    const other = t.name === "set_text" ? c.l : c.t, wk = ctxFor(c.doc, [other]);
    await refused(c, wk.ctx, other, t.name === "set_text" ? /not a text layer/ : /not an image layer/, wk.calls);

    setLocked(c.doc, [id], true, U);
    const lk = ctxFor(c.doc, [id]); await refused(c, lk.ctx, id, /is locked/, lk.calls);

    const cm = canvas(ME); setLocked(cm.doc, [cm.F], true, U);
    const lkf = ctxFor(cm.doc, [t.target(cm)]); await refused(cm, lkf.ctx, t.target(cm), /in locked frame/, lkf.calls);

    const cs = canvas(OTHER, "site"); setFrameMake(cs.doc, cs.F, "m_" + "a".repeat(32), U);
    const sf = ctxFor(cs.doc, [t.target(cs)]); await refused(cs, sf.ctx, t.target(cs), /site frame .*change_site/, sf.calls);
  });
});

describe("set_text, replace_image specifics, races and mode fences", () => {
  it("set_text preserves layout/custom name, updates auto name, refuses storyboard frame", async () => {
    const c = canvas(OTHER);
    map(c.doc, c.t)!.set("name", "Headline");
    const before = map(c.doc, c.t)!.toJSON();
    const out = String(await H.set_text(ctxFor(c.doc, [c.t]).ctx, { nodeId: c.t, text: "Summer sale" }));
    const after = map(c.doc, c.t)!.toJSON();
    expect({ ...after, text: before.text }).toEqual(before);
    expect(after.text).toBe("Summer sale");
    expect(out).toContain('"before":"Winter sale"');
    expect(out).toContain('"after":"Summer sale"');

    const auto = canvas(OTHER);
    expect(attr(auto.doc, auto.t, "name")).toBe("Winter sale");
    await H.set_text(ctxFor(auto.doc, [auto.t]).ctx, { nodeId: auto.t, text: "Summer sale" });
    expect(attr(auto.doc, auto.t, "name")).toBe("Summer sale");

    const sb = canvas(OTHER, "storyboard");
    await expect(H.set_text(ctxFor(sb.doc, [sb.F]).ctx, { nodeId: sb.F, text: "x" })).rejects.toThrow(/caption is a shot field/);
  });

  it("replace_image preserves box/style, enforces gate/placeholder/sb.still and updates card draw", async () => {
    const c = canvas(OTHER), before = map(c.doc, c.l)!.toJSON();
    const out = String(await H.replace_image(ctxFor(c.doc, [c.l]).ctx, { nodeId: c.l, itemId: B.id }));
    const after = map(c.doc, c.l)!.toJSON();
    expect({ ...after, itemId: before.itemId, media: before.media, part: before.part, itemKind: before.itemKind, mediaKind: before.mediaKind }).toEqual({ ...before, itemBy: "agent:chat" });
    expect(after).toMatchObject({ itemId: B.id, media: media(B) });
    expect(out).toContain(`"before":{"itemId":"${A.id}"`);
    expect(out).toContain(`"after":{"itemId":"${B.id}"`);

    const c403 = canvas(OTHER), g = ctxFor(c403.doc, [c403.l]), s403 = snap(c403.doc);
    await expect(H.replace_image(g.ctx, { nodeId: c403.l, itemId: GATED })).rejects.toThrow(/not in the items this run may use/);
    expect(g.calls).toEqual([`/items/${GATED}?use=make`]);
    expect(snap(c403.doc)).toBe(s403);

    const cGen = canvas(OTHER); map(cGen.doc, cGen.l)!.set("genJobId", "g_" + "1".repeat(32));
    const gg = ctxFor(cGen.doc, [cGen.l]);
    await expect(H.replace_image(gg.ctx, { nodeId: cGen.l, itemId: B.id })).rejects.toThrow(/still being generated/);
    expect(gg.calls).toEqual([]);

    const csb = canvas(OTHER, "storyboard"); setFrameMake(csb.doc, csb.F, "m_" + "d".repeat(32), U);
    const still = addLayer(csb.doc, { frameId: csb.F, itemId: A.id, itemKind: "image", part: null, media: media(A), mediaKind: "image", width: 100, height: 100, name: STILL_SLOT }, U);
    const gs = ctxFor(csb.doc, [still]);
    await expect(H.replace_image(gs.ctx, { nodeId: still, itemId: B.id })).rejects.toThrow(/still of storyboard shot.*ShotStillPicker/);
    expect(gs.calls).toEqual([]);

    const dc = createCanvasDoc(), fc = createFrame(dc, { makeType: "ad", presetId: "ad-square", name: "F", x: 0, y: 0 }, U);
    const card = placeItem(dc, { itemId: A.id, itemKind: "image", x: 5000, y: 0, cache: { title: A.title!, cover: `/media/store/${A.id}/c.jpg`, width: 1200, height: 600, colors: ["#aaaaaa"] }, parts: ["cover"] }, U);
    const step = planCardToLayer(dc, card, fc, A); if (typeof step === "string") throw new Error(step);
    const plan = orderMembership(dc, [step]); if (typeof plan === "string") throw new Error(plan);
    applyMembership(dc, plan, U);
    await H.replace_image(ctxFor(dc, [card]).ctx, { nodeId: card, itemId: B.id });
    expect(attr(dc, card, "cache")).toEqual({ title: B.title, cover: `/media/store/${B.id}/c.jpg`, width: 1200, height: 600, colors: ["#bbbbbb"] });
    expect(attr(dc, card, "parts")).toEqual([]);
    expect(attr(dc, card, "itemId")).toBe(B.id);
  });

  it("replace_image races: refuses concurrent delete/lock/move/slot-reset/rebind, allows geometry/style", async () => {
    async function race(doc: Y.Doc, selected: string[], grants: string[], l: string, during: () => void) {
      let release!: () => void, called!: () => void;
      const gate = new Promise<void>((r) => (release = r)), seen = new Promise<void>((r) => (called = r));
      const { ctx } = makeTestCtx({ canvas: doc, selected, grantFrameIds: grants, api: async (path) => { called(); await gate; return path.startsWith(`/items/${B.id}?use=make`) ? jsonRes(200, { item: B }) : jsonRes(404, {}); } });
      const run = H.replace_image(ctx, { nodeId: l, itemId: B.id });
      run.catch(() => {});
      await seen; during(); release();
      return run;
    }

    const rDel = canvas(OTHER);
    await expect(race(rDel.doc, [rDel.l], [rDel.l], rDel.l, () => ops.deleteNodes(rDel.doc, [rDel.l], U))).rejects.toThrow(/not found|changed/);
    expect(map(rDel.doc, rDel.l)).toBeUndefined();

    const rLk = canvas(OTHER);
    await expect(race(rLk.doc, [rLk.l], [rLk.l], rLk.l, () => setLocked(rLk.doc, [rLk.l], true, U))).rejects.toThrow(/locked/);
    expect(attr(rLk.doc, rLk.l, "itemId")).toBe(A.id);

    const rFLk = canvas(OTHER);
    await expect(race(rFLk.doc, [rFLk.l], [rFLk.l], rFLk.l, () => setLocked(rFLk.doc, [rFLk.F], true, U))).rejects.toThrow(/locked/);
    expect(attr(rFLk.doc, rFLk.l, "itemId")).toBe(A.id);

    const rMv = canvas(OTHER);
    await expect(race(rMv.doc, [rMv.F], [rMv.F], rMv.l, () => {
      const s = planLayerAcross(rMv.doc, rMv.l, rMv.G); if (typeof s === "string") throw new Error(s);
      const p = orderMembership(rMv.doc, [s as MembershipStep]); if (typeof p === "string") throw new Error(p);
      applyMembership(rMv.doc, p, U);
    })).rejects.toThrow(/not selected|grant|frame/);
    expect(attr(rMv.doc, rMv.l, "parentId")).toBe(rMv.G);
    expect(attr(rMv.doc, rMv.l, "itemId")).toBe(A.id);

    const ds = createCanvasDoc(), fs = createFrame(ds, { makeType: "ad", presetId: "ad-square", name: "F", x: 0, y: 0 }, U);
    const slotPlan: NodePlan[] = [{ type: "layer", slot: "ad.hero", x: 0, y: 0, width: 400, height: 300, asset: { itemId: A.id, part: null, role: "component", itemKind: "image", title: "A", media: media(A), mediaKind: "image", width: 800, height: 600 }, fit: "cover", pickRole: "component", radius: 0 }];
    const [sl] = applySlotPlan(ds, fs, "ad.", "#ffffff", slotPlan, U).ids, firstMap = map(ds, sl!);
    await expect(race(ds, [sl!], [sl!], sl!, () => applySlotPlan(ds, fs, "ad.", "#ffffff", slotPlan, U))).rejects.toThrow(/changed/);
    expect(map(ds, sl!)).not.toBe(firstMap);
    expect(attr(ds, sl!, "itemId")).toBe(A.id);

    const rReb = canvas(OTHER);
    await expect(race(rReb.doc, [rReb.l], [rReb.l], rReb.l, () => replaceLayerItem(rReb.doc, rReb.l, { item: C }, U))).rejects.toThrow(/changed/);
    expect(attr(rReb.doc, rReb.l, "itemId")).toBe(C.id);

    const rGeo = canvas(OTHER), left = attr(rGeo.doc, rGeo.l, "left") as number;
    await race(rGeo.doc, [rGeo.l], [rGeo.l], rGeo.l, () => { setStyle(rGeo.doc, [rGeo.l], { opacity: 0.5 }, U); ops.moveNodes(rGeo.doc, [rGeo.l], 7, 9, U); });
    expect(attr(rGeo.doc, rGeo.l, "itemId")).toBe(B.id);
    expect(attr(rGeo.doc, rGeo.l, "opacity")).toBe(0.5);
    expect(attr(rGeo.doc, rGeo.l, "left")).toBe(left + 7);
  });

  it("mode fences match set_style", () => {
    const NEW = ["set_text", "replace_image"] as const;
    for (const n of NEW) expect(CANVAS_WRITE_TOOLS).toContain(n);
    const open = registeredTools(makeTestCtx({ tools: AGENT_ACTIVE_TOOL_NAMES, mode: "open" }).ctx.config);
    const lib = registeredTools(makeTestCtx({ tools: AGENT_ACTIVE_TOOL_NAMES, scope: { type: "library" }, mode: "open" }).ctx.config);
    const ggl = registeredTools(makeTestCtx({ tools: AGENT_ACTIVE_TOOL_NAMES, mode: "google" }).ctx.config);
    for (const n of ["set_style", ...NEW]) { expect(open).toContain(n); expect(lib).not.toContain(n); expect(ggl).not.toContain(n); }
  });
});
