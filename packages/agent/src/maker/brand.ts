import { applySlotPlan, createFrame, removeOwnNodes, setFrameMake, type OpOrigin } from "@stash/doc";
import { AdComposeResponseSchema, BrandKitDeriveResponseSchema, BrandKitWriteResponseSchema, MakeResponseSchema, framePreset, type MakeType, type NodePlan } from "@stash/schema";
import type { Doc } from "yjs";
import { ToolError } from "../errors";
import { untrusted } from "../untrusted";
import type { ToolContext, ToolHandlers } from "../tools";
import { call, freeSpotRight, needCanvas, origin, post, takeMakerBudget } from "./http";

type Names = "make_brand_kit" | "compose_ad";
const FRAME_GAP = 160;
const postBrand = (ctx: ToolContext, path: string, body: unknown) => call(ctx, path, post(body), (m) => `${m}; the maker is not available on this build`);

export function applyPlan(doc: Doc, frameId: string, prefix: "brand." | "ad.", background: string, plan: readonly NodePlan[], o: OpOrigin): string[] {
  return applySlotPlan(doc, frameId, prefix, background, plan, o).ids;
}

async function frameWithMake(ctx: ToolContext, makeType: MakeType, presetId: string, title: string) {
  const { doc, canvasId } = needCanvas(ctx);
  const preset = framePreset(presetId)!;
  const at = freeSpotRight(doc, preset.width, preset.height, FRAME_GAP, FRAME_GAP);
  const o = origin(ctx);
  const frameId = createFrame(doc, { makeType, presetId, x: at.x, y: at.y, name: title.slice(0, 200) }, o);
  try {
    const { make } = MakeResponseSchema.parse(await postBrand(ctx, "/makes", { canvasId, frameId, makeType, title: title.slice(0, 200) }));
    setFrameMake(doc, frameId, make.id, o);
    return { doc, frameId, makeId: make.id, preset };
  } catch (e) { removeOwnNodes(doc, [frameId], o); throw e; }
}

async function withFrame<T>(ctx: ToolContext, doc: Doc, frameId: string, makeId: string, fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (e) {
    const gone = removeOwnNodes(doc, [frameId], origin(ctx)).removed.includes(frameId);
    const kept = gone ? `make ${makeId} was kept with no frame linking it` : `make ${makeId} was kept and frame ${frameId} still links it`;
    throw new ToolError(`${e instanceof ToolError ? e.message : "tool failed"}. ${kept}.`, { cause: e });
  }
}

export const handlers: Pick<ToolHandlers, Names> = {
  async make_brand_kit(ctx, input) {
    needCanvas(ctx);
    takeMakerBudget(ctx, "nodes", 1);
    const { doc, frameId, makeId } = await frameWithMake(ctx, "brand-kit", "brand-page", input.name);
    return withFrame(ctx, doc, frameId, makeId, async () => {
      const derived = BrandKitDeriveResponseSchema.parse(await postBrand(ctx, `/makes/${makeId}/brand-kit`, { action: "derive", name: input.name, sourceItemIds: input.sourceItemIds ?? [], boardId: input.boardId, palette: input.palette, fontItemIds: input.fontItemIds }));
      takeMakerBudget(ctx, "nodes", derived.plan.length);
      const background = derived.spec.palette.find((s) => s.role === "background")?.hex ?? "#ffffff";
      const ids = applyPlan(doc, frameId, "brand.", background, derived.plan, origin(ctx));
      const written = BrandKitWriteResponseSchema.parse(await postBrand(ctx, `/makes/${makeId}/brand-kit`, { action: "write", spec: derived.spec, expectRev: derived.rev }));
      await ctx.flush?.();
      return untrusted({
        frameId, makeId, nodes: ids.length,
        palette: derived.spec.palette.map((s) => ({ role: s.role, hex: s.hex })),
        typefaces: derived.spec.typefaces.map((t) => ({ role: t.role, family: t.family })),
        assets: derived.spec.assets.map((a) => ({ role: a.role, itemId: a.itemId })),
        voice: derived.spec.voice, outputs: written.outputs, madeFrom: derived.madeFrom, notes: derived.notes,
      });
    });
  },
  async compose_ad(ctx, input) {
    needCanvas(ctx);
    const preset = framePreset(input.presetId);
    if (!preset || preset.makeType !== "ad") throw new ToolError(`${input.presetId} is not an ad preset; use ad-square, ad-portrait, ad-story, ad-link or ad-wide`);
    takeMakerBudget(ctx, "nodes", 1);
    const { doc, frameId, makeId } = await frameWithMake(ctx, "ad", preset.id, input.headline.slice(0, 60));
    return withFrame(ctx, doc, frameId, makeId, async () => {
      const { presetId: _p, ...rest } = input;
      const composed = AdComposeResponseSchema.parse(await postBrand(ctx, `/makes/${makeId}/brand-kit`, { action: "compose-ad", width: preset.width, height: preset.height, ...rest }));
      takeMakerBudget(ctx, "nodes", composed.plan.length);
      const ids = applyPlan(doc, frameId, "ad.", composed.spec.colors.background, composed.plan, origin(ctx));
      await ctx.flush?.();
      return untrusted({ frameId, makeId, nodes: ids.length, templateId: composed.spec.templateId, colors: composed.spec.colors, font: composed.spec.font, madeFrom: composed.madeFrom, notes: composed.notes });
    });
  },
};

export const descriptions: Record<Names, string> = {
  make_brand_kit: "Build a brand kit page (1920x1080 frame: palette with roles and AA contrast, type specimen and ramp, logos, components, button, voice) from library items, a board, or a palette and fonts. Writes DESIGN.md and tokens.css. Only items the user selected, on this canvas or on the board in context.",
  compose_ad: "Compose an ad frame from a preset (ad-square, ad-portrait, ad-story, ad-link, ad-wide): headline, optional subline and call to action, a background image, components, a palette item or brand kit make, and a font. Templates: overlay, split, poster, inset (chosen from the media and shape when not given).",
};
