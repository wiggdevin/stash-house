/** Slot-named node plans on a frame: replace only the engine's nodes, keep locked ones, one undo step; read back. */
import { LOCAL, addText, createCanvasDoc, createFrame, frameChildren, get, getFrame, rename, setLocked, setParent } from "@stash/doc";
import type { NativeNode } from "@stash/schema";
import { buildAdSpec, composeAd } from "@stash/maker/ad";
import { deriveBrandKit } from "@stash/maker/brand";
import { summaryFromItem } from "@/canvas/summary";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { applyPlan } from "@/maker/brand/apply";
import { kitSpecFromFrame, readAd } from "@/maker/brand/read";
import { toSource } from "@/maker/brand/sources";
import { layoutKit } from "@/maker/brand/use-brand-kit";
import { LOGO, PHOTO } from "./helpers";

const kitSpec = () =>
  ({ ...deriveBrandKit({ name: "Dune", sources: [], palette: ["#f4efe6", "#1b1712", "#c2703d", "#6b5d4f"] }).spec, baseSize: 18, scaleRatio: 1.333, radius: 6, voice: ["Calm", "Warm"] });

describe("applyPlan", () => {
  it("replaces only slot nodes, keeps locked ones and the person's own, in one undo step", () => {
    const doc = createCanvasDoc();
    const frameId = createFrame(doc, { makeType: "brand-kit", presetId: "brand-page", x: 0, y: 0 }, LOCAL);
    const mine = addText(doc, { frameId, width: 200, height: 40, text: "My note", name: "note" }, LOCAL);
    const undo = new Y.UndoManager(doc.getMap("artboards"), { trackedOrigins: new Set([LOCAL]), captureTimeout: 0 });
    layoutKit(doc, frameId, kitSpec());
    const first = frameChildren(doc, frameId).filter((n) => n.name.startsWith("brand."));
    expect(first.length).toBeGreaterThan(20);
    const title = first.find((n) => n.name === "brand.title")!;
    setLocked(doc, [title.id], true, LOCAL);
    const kept = layoutKit(doc, frameId, { ...kitSpec(), name: "Dune two" });
    expect(kept).toBe(1);
    const after = frameChildren(doc, frameId);
    expect(after.filter((n) => n.name === "brand.title")).toHaveLength(1);
    expect(after.find((n) => n.name === "brand.title")!.id).toBe(title.id);
    expect(after.some((n) => n.id === mine)).toBe(true);
    expect(after.filter((n) => n.name.startsWith("brand.")).length).toBe(first.length);
    // Undo the relayout: one step brings back the first layout (the locked title kept its id throughout).
    undo.undo();
    expect(frameChildren(doc, frameId).filter((n) => n.name.startsWith("brand.")).map((n) => n.id).sort()).toEqual(first.map((n) => n.id).sort());
  });

  it("reads the kit back from the frame, ramp and radius included", () => {
    const doc = createCanvasDoc();
    const frameId = createFrame(doc, { makeType: "brand-kit", presetId: "brand-page", x: 0, y: 0 }, LOCAL);
    const spec = kitSpec();
    layoutKit(doc, frameId, spec);
    const back = kitSpecFromFrame(doc, getFrame(doc, frameId)!)!;
    expect(back.name).toBe("Dune");
    expect(back.palette).toEqual(spec.palette);
    expect(back.voice).toEqual(["Calm", "Warm"]);
    expect([back.baseSize, back.scaleRatio, back.radius]).toEqual([18, 1.333, 6]);
    expect(back.typefaces.map((t) => t.family)).toEqual(spec.typefaces.slice(0, 2).map((t) => t.family));
    expect(getFrame(doc, frameId)!.background).toBe(spec.palette.find((s) => s.role === "background")!.hex);
  });

  it("is null for a frame without a kit", () => {
    const doc = createCanvasDoc();
    const frameId = createFrame(doc, { makeType: "brand-kit", presetId: "brand-page", x: 0, y: 0 }, LOCAL);
    expect(kitSpecFromFrame(doc, getFrame(doc, frameId)!)).toBeNull();
  });
});

describe("readAd", () => {
  it("infers each layout and the picks back from the nodes", () => {
    for (const templateId of ["overlay", "split", "poster", "inset"] as const) {
      const doc = createCanvasDoc();
      const frameId = createFrame(doc, { makeType: "ad", presetId: "ad-portrait", x: 0, y: 0 }, LOCAL);
      const f = getFrame(doc, frameId)!;
      const { spec } = buildAdSpec({
        frame: f,
        headline: "Quiet light",
        subline: "New season",
        cta: "Shop now",
        templateId,
        background: templateId === "poster" ? null : toSource(summaryFromItem(PHOTO), PHOTO),
        components: [toSource(summaryFromItem(LOGO), LOGO)],
      });
      const { background, plan } = composeAd(spec, f);
      applyPlan(doc, frameId, "ad.", background, plan);
      const back = readAd(doc, frameId);
      expect(back).toMatchObject({ built: true, templateId, headline: "Quiet light", subline: "New season", cta: "Shop now", componentItemIds: ["fx-logo"] });
      expect(back.backgroundItemId).toBe(templateId === "poster" ? null : "fx-photo");
    }
  });
});

describe("applyPlan on two peers (review 2z B5)", () => {
  const adPlan = (doc: Y.Doc, frameId: string, headline: string) => {
    const f = getFrame(doc, frameId)!;
    const { spec } = buildAdSpec({ frame: f, headline, subline: "New season", cta: "Shop now", templateId: "poster", components: [] });
    return composeAd(spec, f);
  };
  const sync = (a: Y.Doc, b: Y.Doc) => {
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)));
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a)));
  };
  const slots = (doc: Y.Doc, frameId: string) => frameChildren(doc, frameId).filter((n) => n.name.startsWith("ad.")).map((n) => n.name).sort();

  it("concurrent applies on the same frame converge on exactly one layer per slot", () => {
    const a = createCanvasDoc();
    const frameId = createFrame(a, { makeType: "ad", presetId: "ad-portrait", x: 0, y: 0 }, LOCAL);
    // A first layout made before stable ids existed (random ids), then shared with peer b.
    const first = adPlan(a, frameId, "Before");
    for (const n of first.plan) if (n.type === "text") addText(a, { frameId, x: n.x, y: n.y, width: n.width, height: n.height, name: n.slot, text: n.text }, LOCAL);
    const b = new Y.Doc();
    sync(a, b);
    // Both peers press Update while offline from each other.
    applyPlan(a, frameId, "ad.", "#111111", adPlan(a, frameId, "From peer A").plan);
    applyPlan(b, frameId, "ad.", "#222222", adPlan(b, frameId, "From peer B").plan);
    sync(a, b);
    const expected = adPlan(a, frameId, "x").plan.map((n) => n.slot).sort();
    expect(slots(a, frameId)).toEqual(expected);
    expect(slots(b, frameId)).toEqual(expected);
    expect(new Set(slots(a, frameId)).size).toBe(expected.length);
    expect(frameChildren(a, frameId).map((n) => n.id).sort()).toEqual(frameChildren(b, frameId).map((n) => n.id).sort());
    // A second round from a converged state converges again.
    applyPlan(a, frameId, "ad.", "#333333", adPlan(a, frameId, "Again A").plan);
    applyPlan(b, frameId, "ad.", "#444444", adPlan(b, frameId, "Again B").plan);
    sync(a, b);
    expect(slots(a, frameId)).toEqual(expected);
    expect(slots(b, frameId)).toEqual(expected);
  });

  it("leaves a slot layer the person moved to another frame or renamed, and both peers still converge (review 2z N2)", () => {
    const a = createCanvasDoc();
    const frameId = createFrame(a, { makeType: "ad", presetId: "ad-portrait", x: 0, y: 0 }, LOCAL);
    const other = createFrame(a, { makeType: "ad", presetId: "ad-portrait", x: 2000, y: 0 }, LOCAL);
    applyPlan(a, frameId, "ad.", "#111111", adPlan(a, frameId, "First").plan);
    const [moved, renamed] = frameChildren(a, frameId).filter((n) => n.name.startsWith("ad."));
    setParent(a, [moved!.id], other, LOCAL);
    rename(a, renamed!.id, "my headline", LOCAL);
    expect(get<NativeNode>(a, "artboards", moved!.id)?.parentId).toBe(other);
    const b = new Y.Doc();
    sync(a, b);
    applyPlan(a, frameId, "ad.", "#111111", adPlan(a, frameId, "Again A").plan);
    applyPlan(b, frameId, "ad.", "#222222", adPlan(b, frameId, "Again B").plan);
    sync(a, b);
    for (const doc of [a, b]) {
      expect(get<NativeNode>(doc, "artboards", moved!.id)?.parentId, "the moved layer survives in its new frame").toBe(other);
      expect(get<NativeNode>(doc, "artboards", renamed!.id)?.name, "the renamed layer survives").toBe("my headline");
    }
    const expected = adPlan(a, frameId, "x").plan.map((n) => n.slot).sort();
    expect(slots(a, frameId)).toEqual(expected);
    expect(slots(b, frameId)).toEqual(expected);
    expect(frameChildren(a, frameId).map((n) => n.id).sort()).toEqual(frameChildren(b, frameId).map((n) => n.id).sort());
  });

  it("the agent's compose_ad apply and a panel apply on the same frame converge on one layer per slot (review 2z B5)", async () => {
    const { applyPlan: agentApply } = await import("../../../../../packages/agent/src/maker/brand");
    const a = createCanvasDoc();
    const frameId = createFrame(a, { makeType: "ad", presetId: "ad-portrait", x: 0, y: 0 }, LOCAL);
    const b = new Y.Doc();
    sync(a, b);
    // Peer a is the agent writing its new frame; peer b is the person pressing Update on it before the run synced.
    agentApply(a, frameId, "ad.", "#111111", adPlan(a, frameId, "From the agent").plan, "agent:chat");
    applyPlan(b, frameId, "ad.", "#222222", adPlan(b, frameId, "From the panel").plan);
    sync(a, b);
    const expected = adPlan(a, frameId, "x").plan.map((n) => n.slot).sort();
    expect(slots(a, frameId)).toEqual(expected);
    expect(slots(b, frameId)).toEqual(expected);
    expect(frameChildren(a, frameId).map((n) => n.id).sort()).toEqual(frameChildren(b, frameId).map((n) => n.id).sort());
  });

  it("refuses a plan that would overfill the frame before writing anything", async () => {
    const { planProblem } = await import("@/maker/brand/apply");
    const doc = createCanvasDoc();
    const frameId = createFrame(doc, { makeType: "ad", presetId: "ad-portrait", x: 0, y: 0 }, LOCAL);
    const { plan } = adPlan(doc, frameId, "Full");
    expect(planProblem(doc, frameId, "ad.", plan)).toBeNull();
    for (let i = frameChildren(doc, frameId).length; i < 400 - plan.length + 1; i++) addText(doc, { frameId, width: 10, height: 10, text: `n${i}`, name: `mine.${i}` }, LOCAL);
    expect(planProblem(doc, frameId, "ad.", plan)).toMatch(/the most is 400/);
  });
});
