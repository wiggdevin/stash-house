/**
 * Maker agent handlers, area "storyboard" (owner: S1). Inputs arrive parsed with the @stash/schema maker schemas.
 * Rules: CONTRACT "Maker layer: agent tools" (own or selected nodes only, untrusted text, per-run caps).
 *
 * make_storyboard lays the shots out as frames in one row (one make, shot order = `page`), each with its shot keys,
 * an optional cover layer from an allowed item and an optional caption text node. The row step is the frame width plus
 * FRAME_DUPLICATE_GAP, the same step the panel uses for + Add shot and Duplicate.
 */
import {
  addLayer,
  addText,
  createFrame,
  findFreeCentre,
  FRAME_DUPLICATE_GAP,
  joinMake,
  layerSourceFor,
  obstacles,
  PLACEMENT_GAP,
  removeOwnNodes,
  setFrameMake,
  setShot,
  type LayerSourceItem,
  type OpOrigin,
} from "@stash/doc";
import { MakeResponseSchema, SHOT_DEFAULTS, STORYBOARD_PRESET_IDS, framePreset } from "@stash/schema";
import type { Doc } from "yjs";
import { ToolError } from "../errors";
import type { ToolContext, ToolHandlers } from "../tools";
import { call, needCanvas } from "./http";

/** tools.ts imports this module, so its values load lazily (a static import breaks when this module loads first). */
const tools = () => import("../tools");

type Names = "make_storyboard";
const ROW_GAP = 160;

const origin = (ctx: ToolContext): OpOrigin => `agent:${ctx.config.agentName}`;

/** Centres of `n` frames of `w` x `h` in one row, the row placed at a free spot right of what is on the canvas. */
export function shotRow(doc: Doc, n: number, w: number, h: number): { x: number; y: number }[] {
  const step = w + FRAME_DUPLICATE_GAP;
  const rowW = n * w + (n - 1) * FRAME_DUPLICATE_GAP;
  const obs = obstacles(doc);
  const near = obs.length ? { x: Math.max(...obs.map((b) => b.left + b.width)) + ROW_GAP + rowW / 2, y: Math.min(...obs.map((b) => b.top)) + h / 2 } : { x: 0, y: 0 };
  const at = findFreeCentre(doc, { near, width: rowW, height: h, gap: PLACEMENT_GAP });
  const x0 = at.x - rowW / 2 + w / 2;
  return Array.from({ length: n }, (_, i) => ({ x: x0 + i * step, y: at.y }));
}

export const handlers: Pick<ToolHandlers, Names> = {
  async make_storyboard(ctx, input) {
    const { takeMakerBudget, untrusted } = await tools();
    const { doc, canvasId } = needCanvas(ctx);
    const preset = framePreset(input.presetId);
    if (!preset || preset.makeType !== "storyboard" || !(STORYBOARD_PRESET_IDS as readonly string[]).includes(preset.id))
      throw new ToolError("use sb-wide, sb-scope, sb-vertical or sb-square");
    const shots = input.shots;
    // Count every node before the first await: frames, cover layers and text nodes.
    takeMakerBudget(ctx, "nodes", shots.length + shots.filter((s) => s.itemId).length + shots.filter((s) => s.text).length);

    // Cover sources first (the web route holds the run to its allowed items): nothing lands on the canvas if one fails.
    const covers = new Map<string, { item: LayerSourceItem; src: Exclude<ReturnType<typeof layerSourceFor>, string> }>();
    for (const id of new Set(shots.flatMap((s) => (s.itemId ? [s.itemId] : [])))) {
      const { item } = await call(ctx, `/items/${encodeURIComponent(id)}?use=make`);
      const src = layerSourceFor(item as LayerSourceItem, null);
      if (typeof src === "string") throw new ToolError(src);
      covers.set(id, { item: item as LayerSourceItem, src });
    }

    const o = origin(ctx);
    const { width: w, height: h } = preset;
    const at = shotRow(doc, shots.length, w, h);
    const frameIds: string[] = [];
    let makeId: string | null = null;
    try {
      frameIds.push(createFrame(doc, { makeType: "storyboard", presetId: preset.id, x: at[0]!.x, y: at[0]!.y, name: input.title.slice(0, 200) }, o));
      const { make } = MakeResponseSchema.parse(await call(ctx, "/makes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ canvasId, frameId: frameIds[0], makeType: "storyboard", title: input.title.slice(0, 200) }) }));
      makeId = make.id;
      setFrameMake(doc, frameIds[0]!, make.id, o);
      // One transaction for the rest: the shots appear together.
      doc.transact(() => {
        shots.forEach((s, i) => {
          const frameId = i === 0 ? frameIds[0]! : createFrame(doc, { makeType: "storyboard", presetId: preset.id, x: at[i]!.x, y: at[i]!.y, name: `Shot ${i + 1}` }, o);
          if (i > 0) {
            frameIds.push(frameId);
            joinMake(doc, frameId, make.id, i, o);
          }
          setShot(doc, frameId, { shotCaption: s.caption, shotType: s.shotType ?? SHOT_DEFAULTS.shotType, shotCamera: s.shotCamera ?? SHOT_DEFAULTS.shotCamera, shotDurationS: s.durationS ?? SHOT_DEFAULTS.shotDurationS }, o);
          const cover = s.itemId ? covers.get(s.itemId) : undefined;
          if (cover) {
            // Slot name "sb.still": the panel's ShotStillPicker (web applyPlan, prefix "sb.still") replaces this layer.
            addLayer(
              doc,
              { frameId, itemId: cover.item.id, itemKind: cover.item.kind, part: null, media: cover.src.media, mediaKind: cover.src.mediaKind, item: cover.item, fit: "cover", role: "background", x: 0, y: 0, width: w, height: h, name: "sb.still" },
              o,
            );
          }
          if (s.text) {
            const pad = Math.round(Math.min(w, h) * 0.06);
            addText(doc, { frameId, x: pad, y: Math.round(h * 0.72), width: w - pad * 2, height: Math.round(h * 0.2), text: s.text, style: { fontSize: Math.round(Math.min(w, h) * 0.06) } }, o);
          }
        });
      }, o);
      await ctx.flush?.();
      const totalS = shots.reduce((sum, s) => sum + (s.durationS ?? SHOT_DEFAULTS.shotDurationS), 0);
      return untrusted({
        makeId: make.id,
        frameIds,
        shots: shots.map((s, i) => ({ page: i, frameId: frameIds[i], caption: s.caption, shotType: s.shotType ?? SHOT_DEFAULTS.shotType, durationS: s.durationS ?? SHOT_DEFAULTS.shotDurationS })),
        totalS: Math.round(totalS * 100) / 100,
      });
    } catch (e) {
      removeOwnNodes(doc, frameIds, o);
      await ctx.flush?.();
      if (makeId) await ctx.api(`/makes/${encodeURIComponent(makeId)}`, { method: "DELETE" }).catch(() => undefined);
      throw e;
    }
  },
};

export const descriptions: Record<Names, string> = {
  make_storyboard:
    "Make a storyboard: shot frames in a row (one make, shot order = page), each with a caption, shot type, camera and duration, an optional cover layer from an allowed item and an optional text node. 24 shots and 60 s at most.",
};
