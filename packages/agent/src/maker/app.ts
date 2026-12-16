/**
 * Maker agent handlers, area "app" (owner: A1). Inputs arrive parsed with the @stash/schema maker schemas.
 * Rules: CONTRACT "Maker layer: agent tools" (own or selected nodes only, untrusted text, per-run caps).
 *
 * make_app_screens lays the screens out in one row (one make, order = `page`), each with a white background and a
 * status bar of composer nodes named `app.statusbar.*` (none on desktop). A screen that names a reference gets that
 * item as a library card to its left, top-aligned; the row leaves room for the card and for the flow arrows' lane.
 * link_screens sets `linkTo` on own or selected nodes, all links checked before the first write.
 */
import {
  addShape,
  addText,
  agentEditRefusal,
  agentPlaceItem,
  createFrame,
  findFreeCentre,
  FRAME_DUPLICATE_GAP,
  get,
  getFrame,
  joinMake,
  obstacles,
  PLACEMENT_GAP,
  removeOwnNodes,
  setFrameMake,
  setLink,
  type OpOrigin,
} from "@stash/doc";
import { APP_PRESET_IDS, MakeResponseSchema, framePreset, mediaUrl, type AppDevice } from "@stash/schema";
import type { Doc } from "yjs";
import { ToolError } from "../errors";
import type { ToolContext, ToolHandlers } from "../tools";

/** tools.ts imports this module, so its values load lazily (a static import breaks when this module loads first). */
const tools = () => import("../tools");

type Names = "make_app_screens" | "link_screens";
type Json = Record<string, any>;

/** Reference card width (world px) and the space it keeps from the screen on its right (clear of the arrow lane). */
export const REF_CARD_W = 240;
export const REF_CARD_GAP = 80;
const ROW_GAP = 160;

const origin = (ctx: ToolContext): OpOrigin => `agent:${ctx.config.agentName}`;

function needCanvas(ctx: ToolContext): { doc: Doc; canvasId: string } {
  if (ctx.config.scope.type !== "canvas" || !ctx.canvas) throw new ToolError("this tool works only in a canvas conversation");
  return { doc: ctx.canvas, canvasId: ctx.config.scope.canvasId };
}

async function call(ctx: ToolContext, path: string, init?: RequestInit): Promise<any> {
  let res: Response;
  try {
    res = await ctx.api(path, init);
  } catch {
    throw new ToolError("the Stash House web API is not reachable");
  }
  const body: any = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = typeof body?.error === "string" ? body.error.slice(0, 300) : `HTTP ${res.status}`;
    throw new ToolError(res.status === 501 ? `${msg} (this part of Stash is not available yet)` : msg);
  }
  return body;
}

/** Status bar geometry per device (frame-local px). Desktop screens have none. */
const STATUS_BAR: Record<Exclude<AppDevice, "desktop">, { h: number; font: number; pad: number }> = {
  iphone: { h: 54, font: 17, pad: 32 },
  android: { h: 28, font: 13, pad: 16 },
  tablet: { h: 28, font: 13, pad: 20 },
};
/** Nodes one status bar adds: time, four signal bars, battery body, battery fill. */
export const STATUS_BAR_NODES = 7;

function addStatusBar(doc: Doc, frameId: string, device: AppDevice | undefined, width: number, o: OpOrigin): string[] {
  if (!device || device === "desktop") return [];
  const s = STATUS_BAR[device];
  const ink = "#111111";
  const cy = s.h / 2;
  const th = Math.round(s.font * 1.3);
  const bw = Math.round(s.font * 1.55);
  const bh = Math.round(s.font * 0.75);
  const bx = width - s.pad - bw;
  const bar = Math.max(2, Math.round(s.font * 0.18));
  const barGap = Math.max(1, Math.round(s.font * 0.08));
  const sh = Math.round(s.font * 0.7);
  const sx = bx - 8 - (bar * 4 + barGap * 3);
  return [
    addText(doc, { frameId, name: "app.statusbar.time", x: s.pad, y: Math.round(cy - th / 2), width: Math.round(s.font * 3.4), height: th, text: "9:41", style: { fontSize: s.font, fontWeight: 600, color: ink, lineHeight: 1.3 } }, o),
    ...[0.4, 0.6, 0.8, 1].map((k, i) => {
      const bh = Math.max(2, Math.round(sh * k));
      return addShape(doc, { frameId, name: `app.statusbar.signal-${i + 1}`, shape: "rect", x: sx + i * (bar + barGap), y: Math.round(cy + sh / 2 - bh), width: bar, height: bh, style: { fill: ink, radius: 1 } }, o);
    }),
    addShape(doc, { frameId, name: "app.statusbar.battery", shape: "rect", x: bx, y: Math.round(cy - bh / 2), width: bw, height: bh, style: { fill: null, stroke: ink, strokeWidth: 1.5, radius: 4 } }, o),
    addShape(doc, { frameId, name: "app.statusbar.battery-level", shape: "rect", x: bx + 2.5, y: Math.round(cy - bh / 2) + 2.5, width: bw - 8, height: bh - 5, style: { fill: ink, radius: 2 } }, o),
  ];
}

/**
 * Centres of `n` screens of `w` x `h` in one row at a free spot right of what is on the canvas. With reference cards
 * every screen keeps a card column (REF_CARD_W + REF_CARD_GAP) on its left; without, screens sit FRAME_DUPLICATE_GAP apart.
 */
export function screenRow(doc: Doc, n: number, w: number, h: number, withCards: boolean): { x: number; y: number }[] {
  const lead = withCards ? REF_CARD_W + REF_CARD_GAP : 0;
  const step = w + lead + FRAME_DUPLICATE_GAP;
  const rowW = n * w + (n - 1) * (lead + FRAME_DUPLICATE_GAP) + lead;
  const obs = obstacles(doc);
  const near = obs.length ? { x: Math.max(...obs.map((b) => b.left + b.width)) + ROW_GAP + rowW / 2, y: Math.min(...obs.map((b) => b.top)) + h / 2 } : { x: 0, y: 0 };
  const at = findFreeCentre(doc, { near, width: rowW, height: h, gap: PLACEMENT_GAP });
  const x0 = at.x - rowW / 2 + lead + w / 2;
  return Array.from({ length: n }, (_, i) => ({ x: x0 + i * step, y: at.y }));
}

export const handlers: Pick<ToolHandlers, Names> = {
  async make_app_screens(ctx, input) {
    const { refundMakerBudget, takeMakerBudget, untrusted } = await tools();
    const { doc, canvasId } = needCanvas(ctx);
    const preset = framePreset(input.presetId);
    if (!preset || preset.makeType !== "app-screen" || !(APP_PRESET_IDS as readonly string[]).includes(preset.id))
      throw new ToolError("use app-iphone, app-android, app-tablet or app-desktop");
    const screens = input.screens;
    const device = preset.id.slice(4) as AppDevice;
    const barNodes = device === "desktop" ? 0 : STATUS_BAR_NODES;
    const cards = screens.filter((s) => s.referenceItemId).length;
    // Count every node before the first await: screens, status bar nodes and reference cards.
    const taken = screens.length * (1 + barNodes) + cards;
    takeMakerBudget(ctx, "nodes", taken);

    // References first (the web route holds the run to its allowed items): nothing lands on the canvas if one fails.
    const refs = new Map<string, Json>();
    try {
      for (const id of new Set(screens.flatMap((s) => (s.referenceItemId ? [s.referenceItemId] : [])))) {
        const { item } = await call(ctx, `/items/${encodeURIComponent(id)}?use=make`);
        refs.set(id, item as Json);
      }
    } catch (e) {
      refundMakerBudget(ctx, "nodes", taken); // nothing was made (audit 2026-12-15)
      throw e;
    }

    const o = origin(ctx);
    const { width: w, height: h } = preset;
    const at = screenRow(doc, screens.length, w, h, cards > 0);
    const frameIds: string[] = [];
    const cardIds: string[] = [];
    let makeId: string | null = null;
    const title = input.title.slice(0, 200);
    try {
      frameIds.push(createFrame(doc, { makeType: "app-screen", presetId: preset.id, x: at[0]!.x, y: at[0]!.y, name: screens[0]!.name, background: "#ffffff" }, o));
      const { make } = MakeResponseSchema.parse(
        await call(ctx, "/makes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ canvasId, frameId: frameIds[0], makeType: "app-screen", title }) }),
      );
      makeId = make.id;
      setFrameMake(doc, frameIds[0]!, make.id, o);
      const out: { page: number; frameId: string; name: string; statusBar: string[]; referenceNodeId: string | null }[] = [];
      // One transaction for the rest: the screens appear together.
      doc.transact(() => {
        screens.forEach((s, i) => {
          const frameId = i === 0 ? frameIds[0]! : createFrame(doc, { makeType: "app-screen", presetId: preset.id, x: at[i]!.x, y: at[i]!.y, name: s.name, background: "#ffffff" }, o);
          if (i > 0) {
            frameIds.push(frameId);
            joinMake(doc, frameId, make.id, i, o);
          }
          const statusBar = addStatusBar(doc, frameId, device, w, o);
          let referenceNodeId: string | null = null;
          const item = s.referenceItemId ? refs.get(s.referenceItemId) : undefined;
          if (item) {
            const cw = Number(item.cover?.width) || 400;
            const ch = Number(item.cover?.height) || 500;
            const cardH = Math.min(h, Math.round((REF_CARD_W * ch) / cw));
            const cache = { title: String(item.title ?? ""), cover: item.cover?.media && item.cover.media.root !== "remote" ? mediaUrl(item.cover.media) : null, width: cw, height: ch };
            referenceNodeId = agentPlaceItem(
              doc,
              { itemId: item.id, itemKind: item.kind, x: at[i]!.x - w / 2 - REF_CARD_GAP - REF_CARD_W / 2, y: at[i]!.y - h / 2 + cardH / 2, width: REF_CARD_W, height: cardH, name: cache.title || "Reference", cache },
              o,
            );
            cardIds.push(referenceNodeId);
          }
          out.push({ page: i, frameId, name: s.name, statusBar, referenceNodeId });
        });
      }, o);
      await ctx.flush?.();
      return untrusted({
        makeId: make.id,
        frameIds,
        device,
        size: `${w}x${h}`,
        screens: out,
        next: "Fill each screen with add_elements (its shapes and texts in one or two calls), add_layer or layout_frame (keep clear of the status bar), then link buttons to screens with link_screens.",
      });
    } catch (e) {
      // Give the units back only when every node this call made is gone again (a locked one stays and counts) and the
      // sync confirmed it (review round 1, 2026-12-15).
      const gone = !removeOwnNodes(doc, [...cardIds, ...frameIds], o).refused.length;
      const synced = await Promise.resolve(ctx.flush?.()).then(() => true, () => false);
      if (gone && synced) refundMakerBudget(ctx, "nodes", taken);
      // The make delete as before this branch: once the rollback flush answers (a rejected flush used to throw first).
      if (synced && makeId) await ctx.api(`/makes/${encodeURIComponent(makeId)}`, { method: "DELETE" }).catch(() => undefined);
      throw e;
    }
  },

  async link_screens(ctx, input) {
    const { untrusted } = await tools();
    const { doc } = needCanvas(ctx);
    const o = origin(ctx);
    const selected = ctx.config.context.selectedNodeIds;
    // Check every link before the first write: a refused link leaves the canvas unchanged.
    const seen = new Set<string>();
    for (const { nodeId, toFrameId } of input.links) {
      if (seen.has(nodeId)) throw new ToolError(`node ${nodeId} is listed twice; a node links to one screen`);
      seen.add(nodeId);
      const why = agentEditRefusal(doc, nodeId, o, selected);
      if (why) throw new ToolError(`${why}. Link only nodes you made or the user selected.`);
      const n = get<Json>(doc, "artboards", nodeId);
      const from = n?.parentId ? getFrame(doc, n.parentId) : null;
      if (!from || n?.type === "frame") throw new ToolError(`node ${nodeId} is not a layer on a screen`);
      if (from.makeType !== "app-screen" || !from.makeId) throw new ToolError(`node ${nodeId} is not on an app screen`);
      const to = getFrame(doc, toFrameId);
      if (!to || to.makeType !== "app-screen" || to.makeId !== from.makeId) throw new ToolError(`frame ${toFrameId} is not a screen of the same app`);
      if (to.id === from.id) throw new ToolError(`node ${nodeId} cannot link to its own screen`);
      if (to.locked || from.locked) throw new ToolError("a locked screen cannot change");
    }
    doc.transact(() => {
      for (const { nodeId, toFrameId } of input.links) setLink(doc, nodeId, toFrameId, o);
    }, o);
    await ctx.flush?.();
    return untrusted({ linked: input.links.map((l) => ({ nodeId: l.nodeId, toFrameId: l.toFrameId })) });
  },
};

export const descriptions: Record<Names, string> = {
  make_app_screens:
    "Make app screens: device frames in a row (one make, order = page) with a status bar, and a library reference card left of each screen that names one. 12 screens at most.",
  link_screens: "Link nodes to app screens of the same make (a hotspot per node; the canvas draws the flow arrows). Own or selected nodes only.",
};
