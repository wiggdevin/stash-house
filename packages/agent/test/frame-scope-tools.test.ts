import { addText, createCanvasDoc, createFrame, createSection, frameChildIds, pinLivePanel, placeItem, setLocked, setVisible, updateProblem } from "@stash/doc";
import { AGENT_ACTIVE_TOOL_NAMES } from "@stash/schema";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { readConfig } from "../src/config";
import { TOOL_HANDLERS as H, type ToolContext } from "../src/tools";
import { BASE_ENV, makeTestCtx, withMcpClient } from "./helpers";

const U = "local-user" as const;
const MAKE = "m_" + "a".repeat(32);
const NOT_SELECTED = /was not made by this agent and is not selected/;
type Kind = "ad" | "app-screen" | "motion";
const PRESET: Record<Kind, string> = { ad: "ad-square", "app-screen": "app-iphone", motion: "motion-wide" };

function ctxFor(doc: Y.Doc, selected: string[], mode: "open" | "google" = "open", grants: string[] = selected) {
  const calls: string[] = [];
  const { ctx } = makeTestCtx({
    canvas: doc, selected, mode, grantFrameIds: grants,
    api: async (path) => { calls.push(path); return new Response(JSON.stringify({ error: "not reachable in this test" }), { status: 500 }); },
  });
  return { ctx, calls };
}

function canvas(kind: Kind) {
  const doc = createCanvasDoc();
  const frame = (x: number, name: string) => createFrame(doc, { makeType: kind, presetId: PRESET[kind], name, x, y: 0, ...(kind === "app-screen" ? { makeId: MAKE } : {}) }, U);
  const F = frame(0, "F"), f1 = addText(doc, { frameId: F, width: 200, height: 40, text: "one" }, U), f2 = addText(doc, { frameId: F, x: 0, y: 100, width: 200, height: 40, text: "two" }, U);
  const G = frame(4000, "G"), g1 = addText(doc, { frameId: G, width: 200, height: 40, text: "other" }, U), T = frame(8000, "T");
  const card = placeItem(doc, { itemId: "u_" + "b".repeat(32), itemKind: "image", x: 0, y: 4000 }, U);
  return { doc, F, f1, f2, G, g1, T, card };
}
function siteCanvas(built: boolean) {
  const doc = createCanvasDoc();
  const S = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Site", x: 0, y: 0, ...(built ? { makeId: MAKE } : {}) }, U);
  const s1 = addText(doc, { frameId: S, width: 200, height: 40, text: "hero" }, U);
  return { doc, S, s1 };
}
type Canvas = ReturnType<typeof canvas>;
const snap = (doc: Y.Doc) => JSON.stringify(doc.getMap("artboards").toJSON());
const attr = (doc: Y.Doc, id: string, k: string) => (doc.getMap("artboards").get(id) as Y.Map<unknown>).get(k);

const IN_PLACE = [
  { name: "move_nodes", kind: "ad" as Kind, run: (ctx: ToolContext, _c: Canvas, id: string) => H.move_nodes(ctx, { nodeIds: [id], dx: 25, dy: 0 }), wrote: (d: Y.Doc, id: string) => attr(d, id, "left"), google: true, widened: true },
  { name: "resize_node", kind: "ad" as Kind, run: (ctx: ToolContext, _c: Canvas, id: string) => H.resize_node(ctx, { nodeId: id, width: 321, height: 40 }), wrote: (d: Y.Doc, id: string) => attr(d, id, "width"), google: true, widened: true },
  { name: "set_style", kind: "ad" as Kind, run: (ctx: ToolContext, _c: Canvas, id: string) => H.set_style(ctx, { nodeIds: [id], style: { color: "#FF0000" } }), wrote: (d: Y.Doc, id: string) => attr(d, id, "color"), google: true, widened: true },
  { name: "link_screens", kind: "app-screen" as Kind, run: (ctx: ToolContext, c: Canvas, id: string) => H.link_screens(ctx, { links: [{ nodeId: id, toFrameId: c.T }] }), wrote: (d: Y.Doc, id: string) => attr(d, id, "linkTo"), google: true, widened: false },
  { name: "animate_nodes", kind: "motion" as Kind, run: (ctx: ToolContext, _c: Canvas, id: string, frameId: string) => H.animate_nodes(ctx, { frameId, preset: "fade-up", nodeIds: [id] }), wrote: (d: Y.Doc, id: string) => JSON.stringify(attr(d, id, "anim") ?? null), google: false, widened: false },
];

describe.each(IN_PLACE)("$name on a direct layer of a selected frame", (t) => {
  async function refused(c: Canvas, selected: string[], id: string, frameId: string, msg: RegExp = NOT_SELECTED, mode: "open" | "google" = "open", grants: string[] = selected) {
    const before = snap(c.doc);
    await expect(t.run(ctxFor(c.doc, selected, mode, grants).ctx, c, id, frameId)).rejects.toThrow(msg);
    expect(snap(c.doc)).toBe(before);
  }

  it("enforces selection, send-time grants, hidden/site frames, locks, nesting, section & google fences", async () => {
    const c = canvas(t.kind);
    if (t.name !== "link_screens") {
      const before = t.wrote(c.doc, c.f1);
      await t.run(ctxFor(c.doc, [c.F]).ctx, c, c.f1, c.F);
      expect(t.wrote(c.doc, c.f1)).not.toEqual(before);
    } else {
      await refused(c, [c.F], c.f1, c.F);
    }

    if (t.widened) {
      const cNoGrant = canvas(t.kind);
      await refused(cNoGrant, [cNoGrant.F], cNoGrant.f1, cNoGrant.F, NOT_SELECTED, "open", []);
      const cHid = canvas(t.kind); setVisible(cHid.doc, [cHid.F], false, U);
      await refused(cHid, [cHid.F], cHid.f1, cHid.F);

      const sPage = siteCanvas(false);
      (sPage.doc.getMap("artboards").get(sPage.S) as Y.Map<unknown>).set("sitePage", "programs");
      await expect(t.run(ctxFor(sPage.doc, [sPage.S]).ctx, { doc: sPage.doc } as Canvas, sPage.s1, sPage.S)).rejects.toThrow(NOT_SELECTED);
      const sBuilt = siteCanvas(true);
      await expect(t.run(ctxFor(sBuilt.doc, [sBuilt.S]).ctx, { doc: sBuilt.doc } as Canvas, sBuilt.s1, sBuilt.S)).rejects.toThrow(NOT_SELECTED);
      const sSrc = siteCanvas(false), sBefore = t.wrote(sSrc.doc, sSrc.s1);
      await t.run(ctxFor(sSrc.doc, [sSrc.S]).ctx, sSrc as unknown as Canvas, sSrc.s1, sSrc.S);
      expect(t.wrote(sSrc.doc, sSrc.s1)).not.toEqual(sBefore);
    }

    const c2 = canvas(t.kind);
    await refused(c2, [], c2.f1, c2.F);
    await refused(c2, [c2.F], c2.g1, c2.G);
    await refused(c2, [c2.f1], c2.f2, c2.F);
    const panel = pinLivePanel(c2.doc, { libraryId: "chat", version: 1, source: 'root = Palette("Tide", ["#112233"])', targetIds: [c2.F], x: 0, y: -3000, name: "Tide" }, U);
    await refused(c2, [panel], c2.f1, c2.F);
    if (t.google) await refused(c2, [c2.F], c2.f1, c2.F, NOT_SELECTED, "google", [c2.F]);

    const cSec = canvas(t.kind), S = createSection(cSec.doc, { left: 0, top: 0, width: 40000, height: 40000, name: "S" }, U);
    (cSec.doc.getMap("artboards").get(cSec.F) as Y.Map<unknown>).set("parentId", S);
    await refused(cSec, [S], cSec.f1, cSec.F);

    const cGrand = canvas(t.kind);
    (cGrand.doc.getMap("artboards").get(cGrand.f2) as Y.Map<unknown>).set("parentId", cGrand.f1);
    expect(frameChildIds(cGrand.doc, cGrand.F)).toEqual([cGrand.f1]);
    const grandRe = t.name === "animate_nodes" ? /is not a layer of motion frame/ : NOT_SELECTED;
    await refused(cGrand, [cGrand.F], cGrand.f2, cGrand.F, grandRe);
    await refused(cGrand, [cGrand.F, cGrand.f1], cGrand.f2, cGrand.F, grandRe);

    const cLk = canvas(t.kind); setLocked(cLk.doc, [cLk.f1], true, U);
    await refused(cLk, [cLk.F], cLk.f1, cLk.F, /is locked\./);
    const cFlk = canvas(t.kind); setLocked(cFlk.doc, [cFlk.F], true, U);
    await refused(cFlk, [cFlk.F], cFlk.f1, cFlk.F, t.widened ? /is in locked frame/ : NOT_SELECTED);
  });
});

describe("mixed lists, google MCP dispatch, peer sync, strict/frame tools & grant cap", () => {
  it("refuses mixed lists atomically, google MCP dispatch, strict tools, frame-id tools, and caps grantFrameIds at 200", async () => {
    for (const [run, key] of [
      [(ctx: ToolContext, ids: string[]) => H.move_nodes(ctx, { nodeIds: ids, dx: 25, dy: 0 }), "left"],
      [(ctx: ToolContext, ids: string[]) => H.set_style(ctx, { nodeIds: ids, style: { color: "#FF0000" } }), "color"],
    ] as const) {
      const c = canvas("ad"), before = attr(c.doc, c.f1, key), all = snap(c.doc);
      await expect(run(ctxFor(c.doc, [c.F]).ctx, [c.f1, c.g1])).rejects.toThrow(NOT_SELECTED);
      expect([attr(c.doc, c.f1, key), snap(c.doc)]).toEqual([before, all]);
    }

    for (const [name, args] of [["move_nodes", { nodeIds: ["F1"], dx: 25, dy: 0 }], ["resize_node", { nodeId: "F1", width: 321, height: 40 }]] as const) {
      const c = canvas("ad"), { ctx } = ctxFor(c.doc, [c.F], "google", [c.F]);
      ctx.config = { ...ctx.config, tools: new Set(AGENT_ACTIVE_TOOL_NAMES) };
      const before = snap(c.doc);
      await withMcpClient(ctx, async (client) => {
        const r = await client.callTool({ name, arguments: JSON.parse(JSON.stringify(args).replaceAll("F1", c.f1)) });
        expect(r.isError).toBe(true);
        expect(JSON.stringify(r.content)).toMatch(NOT_SELECTED);
      });
      expect(snap(c.doc)).toBe(before);
    }

    const cp = canvas("ad"), server = new Y.Doc(), mate = new Y.Doc();
    Y.applyUpdate(server, Y.encodeStateAsUpdate(cp.doc));
    Y.applyUpdate(mate, Y.encodeStateAsUpdate(server));
    const left0 = attr(cp.doc, cp.f1, "left") as number, aFrom = Y.encodeStateVector(cp.doc);
    await H.move_nodes(ctxFor(cp.doc, [cp.F]).ctx, { nodeIds: [cp.f1], dx: 25, dy: 0 });
    const mFrom = Y.encodeStateVector(mate); setLocked(mate, [cp.F], true, U);
    const lock = Y.encodeStateAsUpdate(mate, mFrom), move = Y.encodeStateAsUpdate(cp.doc, aFrom);
    expect([updateProblem(server, lock), updateProblem(server, move)]).toEqual([null, null]);
    Y.applyUpdate(server, lock); Y.applyUpdate(server, move);
    expect([attr(server, cp.F, "locked"), attr(server, cp.f1, "left")]).toEqual([true, left0 + 25]);

    const cs = canvas("ad"), sBefore = snap(cs.doc);
    expect(await H.remove_nodes(ctxFor(cs.doc, [cs.F]).ctx, { nodeIds: [cs.f1] })).toMatchObject({ removed: [], refused: [cs.f1] });
    await expect(H.create_section(ctxFor(cs.doc, [cs.F]).ctx, { name: "Out", nodeIds: [cs.f1] })).rejects.toThrow(NOT_SELECTED);
    await expect(H.explode_node(ctxFor(cs.doc, [cs.F]).ctx, { nodeId: cs.f1 })).rejects.toThrow(NOT_SELECTED);
    expect(snap(cs.doc)).toBe(sBefore);

    const FRAME_TOOLS: ((ctx: ToolContext, frameId: string) => Promise<unknown>)[] = [
      (ctx, frameId) => H.add_text(ctx, { frameId, text: "x" }),
      (ctx, frameId) => H.add_shape(ctx, { frameId, shape: "rect", x: 0, y: 0, width: 10, height: 10 }),
      (ctx, frameId) => H.add_elements(ctx, { frameId, elements: [{ type: "shape", shape: "rect", x: 0, y: 0, width: 10, height: 10 }, { type: "text", text: "x" }] }),
      (ctx, frameId) => H.add_layer(ctx, { frameId, itemId: "u_" + "b".repeat(32) }),
      (ctx, frameId) => H.apply_palette(ctx, { frameId, swatches: ["#112233"] }),
      (ctx, frameId) => H.layout_frame(ctx, { frameId, layout: "grid" }),
      (ctx, frameId) => H.export_frame(ctx, { frameId, format: "png" }),
      (ctx, frameId) => H.save_make(ctx, { frameId }),
    ];
    for (const run of FRAME_TOOLS) {
      const cf = canvas("ad"), fBefore = snap(cf.doc), { ctx, calls } = ctxFor(cf.doc, [cf.f1]);
      await expect(run(ctx, cf.F)).rejects.toThrow(NOT_SELECTED);
      expect([snap(cf.doc), calls]).toEqual([fBefore, []]);
    }

    const ids = Array.from({ length: 205 }, (_, i) => `f${i}`);
    expect(readConfig({ ...BASE_ENV, STASH_AGENT_FRAME_GRANTS: JSON.stringify(ids) }).grantFrameIds).toEqual(ids.slice(0, 200));
  });
});
