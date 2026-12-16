/**
 * Maker agent handlers, area "brand" (owner: Maker-C). Inputs arrive parsed with the @stash/schema maker
 * schemas. Rules: CONTRACT "Maker layer: agent tools" (own or selected nodes only, untrusted text, per-run caps).
 *
 * The agent package cannot import @stash/maker, so the engine work runs on the web server
 * (POST /makes/:id/brand-kit, which also holds the run to its allowed items) and these handlers do the canvas
 * work with @stash/doc ops under the agent's origin: create the frame, link the make, apply the node plan.
 */
import {
  applySlotPlan,
  createFrame,
  findFreeCentre,
  obstacles,
  removeOwnNodes,
  setFrameMake,
  type OpOrigin,
} from "@stash/doc";
import {
  AdComposeResponseSchema,
  BrandKitDeriveResponseSchema,
  BrandKitWriteResponseSchema,
  MakeResponseSchema,
  framePreset,
  type MakeType,
  type NodePlan,
} from "@stash/schema";
import type { Doc } from "yjs";
import { ToolError } from "../errors";
import type { ToolContext, ToolHandlers } from "../tools";

/** tools.ts imports this module, so its values load lazily (a static import breaks when this module loads first). */
const tools = () => import("../tools");

type Names = "make_brand_kit" | "compose_ad";
const FRAME_GAP = 160;

// Local copies of private tools.ts helpers (integrator request: export call/needCanvas/flushed).
const origin = (ctx: ToolContext): OpOrigin => `agent:${ctx.config.agentName}`;

function needCanvas(ctx: ToolContext): { doc: Doc; canvasId: string } {
  if (ctx.config.scope.type !== "canvas" || !ctx.canvas) throw new ToolError("this tool works only in a canvas conversation");
  return { doc: ctx.canvas, canvasId: ctx.config.scope.canvasId };
}

async function post(ctx: ToolContext, path: string, body: unknown): Promise<unknown> {
  let res: Response;
  try {
    res = await ctx.api(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  } catch {
    throw new ToolError("the Stash House web API is not reachable");
  }
  const json: any = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = typeof json?.error === "string" ? json.error.slice(0, 300) : `HTTP ${res.status}`;
    throw new ToolError(res.status === 501 ? `${msg}; the maker is not available on this build` : msg);
  }
  return json;
}

/**
 * Nodes with their slot as name, applied in one transaction (one undo step for the person). Uses the panel's
 * `applySlotPlan` (@stash/doc): the same stable slot ids, so a person laying out the same frame while this run writes
 * it converges on one layer per slot (review 2z B5). Only managed slot nodes of this frame (name under `prefix`) are
 * replaced; the frame is the run's own.
 */
export function applyPlan(doc: Doc, frameId: string, prefix: "brand." | "ad.", background: string, plan: readonly NodePlan[], o: OpOrigin): string[] {
  return applySlotPlan(doc, frameId, prefix, background, plan, o).ids;
}

/** A frame at the free spot right of what is on the canvas, plus its make (POST /makes). */
async function frameWithMake(ctx: ToolContext, makeType: MakeType, presetId: string, title: string) {
  const { doc, canvasId } = needCanvas(ctx);
  const preset = framePreset(presetId)!;
  const obs = obstacles(doc);
  const near = obs.length ? { x: Math.max(...obs.map((b) => b.left + b.width)) + FRAME_GAP + preset.width / 2, y: Math.min(...obs.map((b) => b.top)) + preset.height / 2 } : { x: 0, y: 0 };
  const at = findFreeCentre(doc, { near, width: preset.width, height: preset.height, gap: FRAME_GAP });
  const o = origin(ctx);
  const frameId = createFrame(doc, { makeType, presetId, x: at.x, y: at.y, name: title.slice(0, 200) }, o);
  try {
    const { make } = MakeResponseSchema.parse(await post(ctx, "/makes", { canvasId, frameId, makeType, title: title.slice(0, 200) }));
    setFrameMake(doc, frameId, make.id, o);
    return { doc, frameId, makeId: make.id, preset };
  } catch (e) {
    removeOwnNodes(doc, [frameId], o);
    throw e;
  }
}

/**
 * Runs `fn`; on failure removes the frame this call placed and keeps its make: the make is never deleted here (it may
 * be another writer's, hold written files, or have been edited meanwhile), so the error names it for a person or an
 * agent to remove (review round 2, 2026-12-15). An error that is not a ToolError stays "tool failed" to the model.
 */
async function withFrame<T>(ctx: ToolContext, doc: Doc, frameId: string, makeId: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    const gone = removeOwnNodes(doc, [frameId], origin(ctx)).removed.includes(frameId);
    const kept = gone ? `make ${makeId} was kept with no frame linking it` : `make ${makeId} was kept and frame ${frameId} still links it`;
    throw new ToolError(`${e instanceof ToolError ? e.message : "tool failed"}. ${kept}.`, { cause: e });
  }
}

export const handlers: Pick<ToolHandlers, Names> = {
  async make_brand_kit(ctx, input) {
    const { takeMakerBudget, untrusted } = await tools();
    needCanvas(ctx);
    takeMakerBudget(ctx, "nodes", 1);
    const { doc, frameId, makeId } = await frameWithMake(ctx, "brand-kit", "brand-page", input.name);
    return withFrame(ctx, doc, frameId, makeId, async () => {
      const derived = BrandKitDeriveResponseSchema.parse(
        await post(ctx, `/makes/${makeId}/brand-kit`, { action: "derive", name: input.name, sourceItemIds: input.sourceItemIds ?? [], boardId: input.boardId, palette: input.palette, fontItemIds: input.fontItemIds }),
      );
      takeMakerBudget(ctx, "nodes", derived.plan.length);
      const background = derived.spec.palette.find((s) => s.role === "background")?.hex ?? "#ffffff";
      const ids = applyPlan(doc, frameId, "brand.", background, derived.plan, origin(ctx));
      const written = BrandKitWriteResponseSchema.parse(await post(ctx, `/makes/${makeId}/brand-kit`, { action: "write", spec: derived.spec, expectRev: derived.rev }));
      await ctx.flush?.();
      return untrusted({
        frameId,
        makeId,
        nodes: ids.length,
        palette: derived.spec.palette.map((s) => ({ role: s.role, hex: s.hex })),
        typefaces: derived.spec.typefaces.map((t) => ({ role: t.role, family: t.family })),
        assets: derived.spec.assets.map((a) => ({ role: a.role, itemId: a.itemId })),
        voice: derived.spec.voice,
        outputs: written.outputs,
        madeFrom: derived.madeFrom,
        notes: derived.notes,
      });
    });
  },
  async compose_ad(ctx, input) {
    const { takeMakerBudget, untrusted } = await tools();
    needCanvas(ctx);
    const preset = framePreset(input.presetId);
    if (!preset || preset.makeType !== "ad") throw new ToolError(`${input.presetId} is not an ad preset; use ad-square, ad-portrait, ad-story, ad-link or ad-wide`);
    takeMakerBudget(ctx, "nodes", 1);
    const { doc, frameId, makeId } = await frameWithMake(ctx, "ad", preset.id, input.headline.slice(0, 60));
    return withFrame(ctx, doc, frameId, makeId, async () => {
      const { presetId: _p, ...rest } = input;
      const composed = AdComposeResponseSchema.parse(await post(ctx, `/makes/${makeId}/brand-kit`, { action: "compose-ad", width: preset.width, height: preset.height, ...rest }));
      takeMakerBudget(ctx, "nodes", composed.plan.length);
      const ids = applyPlan(doc, frameId, "ad.", composed.spec.colors.background, composed.plan, origin(ctx));
      await ctx.flush?.();
      return untrusted({ frameId, makeId, nodes: ids.length, templateId: composed.spec.templateId, colors: composed.spec.colors, font: composed.spec.font, madeFrom: composed.madeFrom, notes: composed.notes });
    });
  },
};

export const descriptions: Record<Names, string> = {
  make_brand_kit:
    "Build a brand kit page (1920x1080 frame: palette with roles and AA contrast, type specimen and ramp, logos, components, button, voice) from library items, a board, or a palette and fonts. Writes DESIGN.md and tokens.css. Only items the user selected, on this canvas or on the board in context.",
  compose_ad:
    "Compose an ad frame from a preset (ad-square, ad-portrait, ad-story, ad-link, ad-wide): headline, optional subline and call to action, a background image, components, a palette item or brand kit make, and a font. Templates: overlay, split, poster, inset (chosen from the media and shape when not given).",
};
