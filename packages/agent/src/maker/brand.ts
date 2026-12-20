import { applySlotPlan, createFrame, getFrame, removeOwnNodes, setFrameMake, type OpOrigin } from "@stash/doc";
import { AdComposeResponseSchema, BrandKitDeriveResponseSchema, BrandKitWriteResponseSchema, MakeResponseSchema, framePreset, type MakeType, type NodePlan } from "@stash/schema";
import type { Doc } from "yjs";
import { ToolError } from "../errors";
import { untrusted } from "../untrusted";
import type { ToolContext, ToolHandlers } from "../tools";
import { call, currentCanvas, flushOk, freeSpotRight, needCanvas, origin, post, retake, takeMakerBudget } from "./http";

type Names = "make_brand_kit" | "compose_ad";
const FRAME_GAP = 160;
const postBrand = (ctx: ToolContext, path: string, body: unknown) => call(ctx, path, post(body), (m) => `${m}; the maker is not available on this build`);
export const applyPlan = (doc: Doc, frameId: string, prefix: "brand." | "ad.", background: string, plan: readonly NodePlan[], o: OpOrigin): string[] =>
  applySlotPlan(doc, frameId, prefix, background, plan, o).ids;
/**
 * Makes the frame and its make, then runs `fn`. A write after an await goes to the copy current then (retake), and only
 * once what the call wrote before it waited is on the sync server: `fn` gets the copy its frame is on, and takes it again
 * after its own awaits. Undoing works on the copy current at the end.
 */
async function withNewMakeFrame<T>(ctx: ToolContext, makeType: MakeType, presetId: string, title: string, fn: (a: { doc: Doc; frameId: string; makeId: string }) => Promise<T>): Promise<T> {
  const { canvasId } = needCanvas(ctx), first = await currentCanvas(ctx), preset = framePreset(presetId)!, o = origin(ctx), at = freeSpotRight(first, preset.width, preset.height, FRAME_GAP, FRAME_GAP);
  takeMakerBudget(ctx, "nodes", 1);
  const frameId = createFrame(first, { makeType, presetId, x: at.x, y: at.y, name: title.slice(0, 200) }, o);
  // undone on the copy current now, and gone once the sync server confirms it: a frame missing from a copy the peer
  // reloaded since `from` is not on the canvas, so there is nothing to undo
  const undo = async (from: Doc): Promise<boolean> => {
    let now: Doc;
    try { now = await currentCanvas(ctx); } catch { return false; }
    const gone = (now !== from && !getFrame(now, frameId)) || removeOwnNodes(now, [frameId], o).removed.includes(frameId);
    return gone && (await flushOk(ctx, now));
  };
  let makeId: string, doc = first;
  try {
    makeId = MakeResponseSchema.parse(await postBrand(ctx, "/makes", { canvasId, frameId, makeType, title: title.slice(0, 200) })).make.id;
    doc = await retake(ctx, doc, [frameId]);
    setFrameMake(doc, frameId, makeId, o);
  } catch (e) { await undo(doc); throw e; }
  try { return await fn({ doc, frameId, makeId }); } catch (e) {
    const gone = await undo(doc);
    throw new ToolError(`${e instanceof ToolError ? e.message : "tool failed"}. make ${makeId} was kept ${gone ? "with no frame linking it" : `and frame ${frameId} still links it`}.`, { cause: e });
  }
}

export const handlers: Pick<ToolHandlers, Names> = {
  make_brand_kit: (ctx, input) => withNewMakeFrame(ctx, "brand-kit", "brand-page", input.name, async ({ doc, frameId, makeId }) => {
    const derived = BrandKitDeriveResponseSchema.parse(await postBrand(ctx, `/makes/${makeId}/brand-kit`, { action: "derive", name: input.name, sourceItemIds: input.sourceItemIds ?? [], boardId: input.boardId, palette: input.palette, fontItemIds: input.fontItemIds }));
    doc = await retake(ctx, doc, [frameId]);
    takeMakerBudget(ctx, "nodes", derived.plan.length);
    const ids = applyPlan(doc, frameId, "brand.", derived.spec.palette.find((s) => s.role === "background")?.hex ?? "#ffffff", derived.plan, origin(ctx));
    const written = BrandKitWriteResponseSchema.parse(await postBrand(ctx, `/makes/${makeId}/brand-kit`, { action: "write", spec: derived.spec, expectRev: derived.rev }));
    await ctx.flush?.(doc);
    return untrusted({
      frameId, makeId, nodes: ids.length, palette: derived.spec.palette.map((s) => ({ role: s.role, hex: s.hex })),
      typefaces: derived.spec.typefaces.map((t) => ({ role: t.role, family: t.family })), assets: derived.spec.assets.map((a) => ({ role: a.role, itemId: a.itemId })),
      voice: derived.spec.voice, outputs: written.outputs, madeFrom: derived.madeFrom, notes: derived.notes,
    });
  }),
  compose_ad(ctx, input) {
    needCanvas(ctx);
    const preset = framePreset(input.presetId);
    if (!preset || preset.makeType !== "ad") throw new ToolError(`${input.presetId} is not an ad preset; use ad-square, ad-portrait, ad-story, ad-link or ad-wide`);
    return withNewMakeFrame(ctx, "ad", preset.id, input.headline.slice(0, 60), async ({ doc, frameId, makeId }) => {
      const { presetId: _p, ...rest } = input;
      const composed = AdComposeResponseSchema.parse(await postBrand(ctx, `/makes/${makeId}/brand-kit`, { action: "compose-ad", width: preset.width, height: preset.height, ...rest }));
      doc = await retake(ctx, doc, [frameId]);
      takeMakerBudget(ctx, "nodes", composed.plan.length);
      const ids = applyPlan(doc, frameId, "ad.", composed.spec.colors.background, composed.plan, origin(ctx));
      await ctx.flush?.(doc);
      return untrusted({ frameId, makeId, nodes: ids.length, templateId: composed.spec.templateId, colors: composed.spec.colors, font: composed.spec.font, madeFrom: composed.madeFrom, notes: composed.notes });
    });
  },
};
export const descriptions: Record<Names, string> = {
  make_brand_kit: "Build a brand kit page (1920x1080 frame: palette with roles and AA contrast, type specimen and ramp, logos, components, button, voice) from library items, a board, or a palette and fonts. Writes DESIGN.md and tokens.css. Only items the user selected, on this canvas or on the board in context.",
  compose_ad: "Compose an ad frame from a preset (ad-square, ad-portrait, ad-story, ad-link, ad-wide): headline, optional subline and call to action, a background image, components, a palette item or brand kit make, and a font. Templates: overlay, split, poster, inset (chosen from the media and shape when not given).",
};
