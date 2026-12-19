import { LOCAL, addText, createCanvasDoc, createFrame, frameChildren, get, getFrame, rename, setLocked, setParent } from "@stash/doc";
import { buildAdSpec, composeAd } from "@stash/maker/ad";
import { deriveBrandKit } from "@stash/maker/brand";
import type { NativeNode } from "@stash/schema";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { summaryFromItem } from "@/canvas/summary";
import { applyPlan, planProblem } from "@/maker/brand/apply";
import { kitSpecFromFrame, readAd } from "@/maker/brand/read";
import { toSource } from "@/maker/brand/sources";
import { layoutKit } from "@/maker/brand/use-brand-kit";
import { LOGO, PHOTO } from "./helpers";

const kitSpec = () => ({ ...deriveBrandKit({ name: "Dune", sources: [], palette: ["#f4efe6", "#1b1712", "#c2703d", "#6b5d4f"] }).spec, baseSize: 18, scaleRatio: 1.333, radius: 6, voice: ["Calm", "Warm"] });
const adPlan = (doc: Y.Doc, frameId: string, headline: string) => {
  const f = getFrame(doc, frameId)!;
  return composeAd(buildAdSpec({ frame: f, headline, subline: "New season", cta: "Shop now", templateId: "poster", components: [] }).spec, f);
};
const sync = (a: Y.Doc, b: Y.Doc) => {
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)));
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a)));
};
const slots = (doc: Y.Doc, frameId: string) => frameChildren(doc, frameId).filter((n) => n.name.startsWith("ad.")).map((n) => n.name).sort();

describe("applyPlan, kitSpecFromFrame, and readAd", () => {
  it("replaces slot nodes in one undo step, preserves locked/user nodes, and reads kit back", () => {
    const doc = createCanvasDoc();
    const frameId = createFrame(doc, { makeType: "brand-kit", presetId: "brand-page", x: 0, y: 0 }, LOCAL);
    expect(kitSpecFromFrame(doc, getFrame(doc, frameId)!)).toBeNull();
    const mine = addText(doc, { frameId, width: 200, height: 40, text: "My note", name: "note" }, LOCAL);
    const undo = new Y.UndoManager(doc.getMap("artboards"), { trackedOrigins: new Set([LOCAL]), captureTimeout: 0 });
    const spec = kitSpec();
    layoutKit(doc, frameId, spec);
    const first = frameChildren(doc, frameId).filter((n) => n.name.startsWith("brand."));
    expect(first.length).toBeGreaterThan(20);
    const back = kitSpecFromFrame(doc, getFrame(doc, frameId)!)!;
    expect(back).toMatchObject({ name: "Dune", palette: spec.palette, voice: ["Calm", "Warm"], baseSize: 18, scaleRatio: 1.333, radius: 6 });

    const title = first.find((n) => n.name === "brand.title")!;
    setLocked(doc, [title.id], true, LOCAL);
    expect(layoutKit(doc, frameId, { ...spec, name: "Dune two" })).toBe(1);
    const after = frameChildren(doc, frameId);
    expect(after.find((n) => n.name === "brand.title")!.id).toBe(title.id);
    expect(after.some((n) => n.id === mine)).toBe(true);
    undo.undo();
    expect(frameChildren(doc, frameId).filter((n) => n.name.startsWith("brand.")).map((n) => n.id).sort()).toEqual(first.map((n) => n.id).sort());
  });

  it("infers every ad template and picks back via readAd", () => {
    for (const templateId of ["overlay", "split", "poster", "inset"] as const) {
      const doc = createCanvasDoc();
      const frameId = createFrame(doc, { makeType: "ad", presetId: "ad-portrait", x: 0, y: 0 }, LOCAL);
      const f = getFrame(doc, frameId)!;
      const { spec } = buildAdSpec({
        frame: f, headline: "Quiet light", subline: "New season", cta: "Shop now", templateId,
        background: templateId === "poster" ? null : toSource(summaryFromItem(PHOTO), PHOTO),
        components: [toSource(summaryFromItem(LOGO), LOGO)],
      });
      const { background, plan } = composeAd(spec, f);
      applyPlan(doc, frameId, "ad.", background, plan);
      expect(readAd(doc, frameId)).toMatchObject({
        built: true, templateId, headline: "Quiet light", subline: "New season", cta: "Shop now",
        backgroundItemId: templateId === "poster" ? null : "fx-photo", componentItemIds: ["fx-logo"],
      });
    }
  });

  it("converges across peers & agent applies, leaves moved/renamed layers intact, and checks layer caps", async () => {
    const { applyPlan: agentApply } = await import("../../../../../packages/agent/src/maker/brand");
    const a = createCanvasDoc();
    const frameId = createFrame(a, { makeType: "ad", presetId: "ad-portrait", x: 0, y: 0 }, LOCAL);
    const other = createFrame(a, { makeType: "ad", presetId: "ad-portrait", x: 2000, y: 0 }, LOCAL);
    applyPlan(a, frameId, "ad.", "#111111", adPlan(a, frameId, "First").plan);
    const [moved, renamed] = frameChildren(a, frameId).filter((n) => n.name.startsWith("ad."));
    setParent(a, [moved!.id], other, LOCAL);
    rename(a, renamed!.id, "my headline", LOCAL);
    const b = new Y.Doc();
    sync(a, b);
    applyPlan(a, frameId, "ad.", "#111111", adPlan(a, frameId, "A").plan);
    applyPlan(b, frameId, "ad.", "#222222", adPlan(b, frameId, "B").plan);
    sync(a, b);
    const expected = adPlan(a, frameId, "x").plan.map((n) => n.slot).sort();
    for (const d of [a, b]) {
      expect(slots(d, frameId)).toEqual(expected);
      expect(get<NativeNode>(d, "artboards", moved!.id)?.parentId).toBe(other);
      expect(get<NativeNode>(d, "artboards", renamed!.id)?.name).toBe("my headline");
    }
    agentApply(a, frameId, "ad.", "#333333", adPlan(a, frameId, "Agent").plan, "agent:chat");
    applyPlan(b, frameId, "ad.", "#444444", adPlan(b, frameId, "Panel").plan);
    sync(a, b);
    expect(frameChildren(a, frameId).map((n) => n.id).sort()).toEqual(frameChildren(b, frameId).map((n) => n.id).sort());

    const c = createCanvasDoc();
    const cId = createFrame(c, { makeType: "ad", presetId: "ad-portrait", x: 0, y: 0 }, LOCAL);
    const { plan } = adPlan(c, cId, "Full");
    expect(planProblem(c, cId, "ad.", plan)).toBeNull();
    for (let i = 0; i < 400 - plan.length + 1; i++) addText(c, { frameId: cId, width: 10, height: 10, text: `n${i}`, name: `mine.${i}` }, LOCAL);
    expect(planProblem(c, cId, "ad.", plan)).toMatch(/the most is 400/);
  });
});
