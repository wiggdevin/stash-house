import { addShape, addText, agentPlaceItem, createFrame, FRAME_DUPLICATE_GAP, get, getFrame, joinMake, setFrameMake, setLink, type OpOrigin } from "@stash/doc";
import { APP_PRESET_IDS, MakeResponseSchema, framePreset, mediaUrl, type AppDevice } from "@stash/schema";
import type { Doc } from "yjs";
import { CanvasWriteRefused, ToolError } from "../errors";
import { untrusted } from "../untrusted";
import type { ToolContext, ToolHandlers } from "../tools";
import { call, callMade, cleanupLeft, currentCanvas, editRefusal, flushOk, freeSpotRight, LinkChanged, linksOther, makeLeft, needCanvas, notFreshDraft, notMade, origin, post, refundMakerBudget, retake, takeBack, takeMakerBudget, unconfirmedRemoval } from "./http";

type Names = "make_app_screens" | "link_screens";
type Json = Record<string, any>;
export const REF_CARD_W = 240, REF_CARD_GAP = 80;
const STATUS_BAR_NODES = 7;
const STATUS_BAR: Record<Exclude<AppDevice, "desktop">, { h: number; font: number; pad: number }> = { iphone: { h: 54, font: 17, pad: 32 }, android: { h: 28, font: 13, pad: 16 }, tablet: { h: 28, font: 13, pad: 20 } };

function addStatusBar(doc: Doc, frameId: string, device: AppDevice | undefined, width: number, o: OpOrigin): string[] {
  if (!device || device === "desktop") return [];
  const s = STATUS_BAR[device], ink = "#111111", cy = s.h / 2, th = Math.round(s.font * 1.3), bw = Math.round(s.font * 1.55), bh = Math.round(s.font * 0.75);
  const bx = width - s.pad - bw, bar = Math.max(2, Math.round(s.font * 0.18)), barGap = Math.max(1, Math.round(s.font * 0.08)), sh = Math.round(s.font * 0.7), sx = bx - 8 - (bar * 4 + barGap * 3);
  return [
    addText(doc, { frameId, name: "app.statusbar.time", x: s.pad, y: Math.round(cy - th / 2), width: Math.round(s.font * 3.4), height: th, text: "9:41", style: { fontSize: s.font, fontWeight: 600, color: ink, lineHeight: 1.3 } }, o),
    ...[0.4, 0.6, 0.8, 1].map((k, i) => { const h = Math.max(2, Math.round(sh * k)); return addShape(doc, { frameId, name: `app.statusbar.signal-${i + 1}`, shape: "rect", x: sx + i * (bar + barGap), y: Math.round(cy + sh / 2 - h), width: bar, height: h, style: { fill: ink, radius: 1 } }, o); }),
    addShape(doc, { frameId, name: "app.statusbar.battery", shape: "rect", x: bx, y: Math.round(cy - bh / 2), width: bw, height: bh, style: { fill: null, stroke: ink, strokeWidth: 1.5, radius: 4 } }, o),
    addShape(doc, { frameId, name: "app.statusbar.battery-level", shape: "rect", x: bx + 2.5, y: Math.round(cy - bh / 2) + 2.5, width: bw - 8, height: bh - 5, style: { fill: ink, radius: 2 } }, o),
  ];
}
function screenRow(doc: Doc, n: number, w: number, h: number, withCards: boolean): { x: number; y: number }[] {
  const lead = withCards ? REF_CARD_W + REF_CARD_GAP : 0, step = w + lead + FRAME_DUPLICATE_GAP, rowW = n * w + (n - 1) * (lead + FRAME_DUPLICATE_GAP) + lead;
  const at = freeSpotRight(doc, rowW, h), x0 = at.x - rowW / 2 + lead + w / 2;
  return Array.from({ length: n }, (_, i) => ({ x: x0 + i * step, y: at.y }));
}

export const handlers: Pick<ToolHandlers, Names> = {
  async make_app_screens(ctx, input) {
    const { doc: start, canvasId } = needCanvas(ctx), preset = framePreset(input.presetId);
    if (!preset || preset.makeType !== "app-screen" || !(APP_PRESET_IDS as readonly string[]).includes(preset.id)) throw new ToolError("use app-iphone, app-android, app-tablet or app-desktop");
    const screens = input.screens, device = preset.id.slice(4) as AppDevice, cards = screens.filter((s) => s.referenceItemId).length;
    const taken = screens.length * (1 + (device === "desktop" ? 0 : STATUS_BAR_NODES)) + cards;
    takeMakerBudget(ctx, "nodes", taken);
    const refs = new Map<string, Json>();
    // each write goes to the copy current at that moment: a refused write elsewhere can reload it while this waits
    let doc: Doc;
    try {
      for (const id of new Set(screens.flatMap((s) => (s.referenceItemId ? [s.referenceItemId] : [])))) refs.set(id, (await call(ctx, `/items/${encodeURIComponent(id)}?use=make`)).item as Json);
      doc = await retake(ctx, start, []);
    } catch (e) { refundMakerBudget(ctx, "nodes", taken); throw e; }
    const o = origin(ctx), { width: w, height: h } = preset, at = screenRow(doc, screens.length, w, h, cards > 0);
    const frameIds: string[] = [], cardIds: string[] = [];
    let makeId: string | null = null, ownMake = false;
    try {
      frameIds.push(createFrame(doc, { makeType: "app-screen", presetId: preset.id, x: at[0]!.x, y: at[0]!.y, name: screens[0]!.name, background: "#ffffff" }, o));
      const created = await callMade(ctx, "/makes", post({ canvasId, frameId: frameIds[0], makeType: "app-screen", title: input.title.slice(0, 200) }));
      const { make } = MakeResponseSchema.parse(created.body);
      makeId = make.id; ownMake = created.made;
      // a make the web API already had for the new screen (answered 200) was made by someone else meanwhile: this call
      // joins its screens to it only when it is still a fresh draft of this screen
      const taken = created.made ? null : notFreshDraft(make, { canvasId, frameId: frameIds[0]!, makeType: "app-screen" });
      if (taken) throw new ToolError(`${taken}, so this call left it as it is`);
      // the first screen must still link no make: another link is someone else's change, left as it is
      doc = await retake(ctx, doc, [frameIds[0]!], { [frameIds[0]!]: [null, make.id] });
      setFrameMake(doc, frameIds[0]!, make.id, o);
      const out: { page: number; frameId: string; name: string; statusBar: string[]; referenceNodeId: string | null }[] = [];
      doc.transact(() => {
        screens.forEach((s, i) => {
          const frameId = i === 0 ? frameIds[0]! : createFrame(doc, { makeType: "app-screen", presetId: preset.id, x: at[i]!.x, y: at[i]!.y, name: s.name, background: "#ffffff" }, o);
          if (i > 0) { frameIds.push(frameId); joinMake(doc, frameId, make.id, i, o); }
          const statusBar = addStatusBar(doc, frameId, device, w, o), item = s.referenceItemId ? refs.get(s.referenceItemId) : undefined;
          let referenceNodeId: string | null = null;
          if (item) {
            const cw = Number(item.cover?.width) || 400, ch = Number(item.cover?.height) || 500, cardH = Math.min(h, Math.round((REF_CARD_W * ch) / cw));
            const cache = { title: String(item.title ?? ""), cover: item.cover?.media && item.cover.media.root !== "remote" ? mediaUrl(item.cover.media) : null, width: cw, height: ch };
            referenceNodeId = agentPlaceItem(doc, { itemId: item.id, itemKind: item.kind, x: at[i]!.x - w / 2 - REF_CARD_GAP - REF_CARD_W / 2, y: at[i]!.y - h / 2 + cardH / 2, width: REF_CARD_W, height: cardH, name: cache.title || "Reference", cache }, o);
            cardIds.push(referenceNodeId);
          }
          out.push({ page: i, frameId, name: s.name, statusBar, referenceNodeId });
        });
      }, o);
      await ctx.flush?.(doc);
      return untrusted({ makeId: make.id, frameIds, device, size: `${w}x${h}`, screens: out, next: "These are for a rough flow; a finished design is build_site with app: true. Fill each screen with add_elements (its shapes and texts in one or two calls), add_layer or layout_frame (keep clear of the status bar), then link buttons to screens with link_screens." });
    } catch (err) {
      // undone on the canvas as the sync server holds it now (a person may have locked, moved or deleted a screen
      // meanwhile): a node missing from a copy reloaded since is not on the canvas, and a screen that now links another
      // make, or a screen or card someone else changed, is theirs, and stays with their change (takeBack)
      const now = await currentCanvas(ctx).catch(() => needCanvas(ctx).doc), other = frameIds.filter((id) => linksOther(now, id, makeId));
      // a write the sync server refused while a screen now links another make: a person linked it right after this
      // call's last check, and the server refused the write that rested on that check, so the call stops for that change
      const e = other.length && err instanceof CanvasWriteRefused ? new LinkChanged(other[0]!, getFrame(now, other[0]!)?.makeId ?? null) : err;
      // a screen this call wrote only to a copy dropped since never reached the canvas, so a node there with its id is not this call's
      const made = [...cardIds, ...frameIds].filter((id) => now === doc || get(now, "artboards", id));
      const { removed, left } = takeBack(ctx, now, made, makeId), synced = await flushOk(ctx, now);
      if (!left.length && synced) refundMakerBudget(ctx, "nodes", taken);
      if (removed.length && !synced) left.push(unconfirmedRemoval(removed));
      // a run's cleanup never deletes a make (makeLeft); one the web API already had for the screen is not this call's
      if (makeId) left.push(ownMake ? makeLeft(now, makeId, synced) : notMade(makeId));
      if (left.length) throw cleanupLeft(e, "The app screens could not be made.", ...left);
      throw e;
    }
  },
  async link_screens(ctx, input) {
    const { doc } = needCanvas(ctx), o = origin(ctx), seen = new Set<string>();
    for (const { nodeId, toFrameId } of input.links) {
      if (seen.has(nodeId)) throw new ToolError(`node ${nodeId} is listed twice; a node links to one screen`);
      seen.add(nodeId);
      const why = editRefusal(ctx, doc, nodeId);
      if (why) throw new ToolError(`${why}. Link only nodes you made or the user selected.`);
      const n = get<Json>(doc, "artboards", nodeId), from = n?.parentId ? getFrame(doc, n.parentId) : null;
      if (!from || n?.type === "frame") throw new ToolError(`node ${nodeId} is not a layer on a screen`);
      if (from.makeType !== "app-screen" || !from.makeId) throw new ToolError(`node ${nodeId} is not on an app screen`);
      const to = getFrame(doc, toFrameId);
      if (!to || to.makeType !== "app-screen" || to.makeId !== from.makeId) throw new ToolError(`frame ${toFrameId} is not a screen of the same app`);
      if (to.id === from.id) throw new ToolError(`node ${nodeId} cannot link to its own screen`);
      if (to.locked || from.locked) throw new ToolError("a locked screen cannot change");
    }
    doc.transact(() => { for (const { nodeId, toFrameId } of input.links) setLink(doc, nodeId, toFrameId, o); }, o);
    await ctx.flush?.(doc);
    return untrusted({ linked: input.links.map(({ nodeId, toFrameId }) => ({ nodeId, toFrameId })) });
  },
};
export const descriptions: Record<Names, string> = {
  make_app_screens: "Rough app flows only: for a finished or good-looking app design use build_site with app: true. Makes device frames in a row (one make, order = page) with a status bar, and a library reference card left of each screen that names one. 12 screens at most.",
  link_screens: "Link nodes to app screens of the same make (a hotspot per node; the canvas draws the flow arrows). Own or selected nodes only.",
};
