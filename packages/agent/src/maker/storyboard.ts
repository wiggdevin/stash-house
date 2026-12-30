import { addLayer, addText, createFrame, frameChildIds, frameChildren, FRAME_DUPLICATE_GAP, FRAME_LABEL_CLEARANCE, getFrame, joinMake, layerSourceFor, listFrames, makeFrames, PLACEMENT_GAP, removeOwnNodes, restoreFrameMake, setFrameMake, setShot, type FrameMakeFields, type LayerSourceItem, type OpOrigin, canvasObstacles } from "@stash/doc";
import { MakeResponseSchema, SHOT_CAPTION_BAND, SHOT_DEFAULTS, STORYBOARD_FILL, STORYBOARD_PRESET_IDS, framePreset, type FrameNode, type Make } from "@stash/schema";
import type { Doc } from "yjs";
import { ToolError } from "../errors";
import { untrusted } from "../untrusted";
import type { ToolContext, ToolHandlers } from "../tools";
import { apiFetch, call, changedByOthers, changedNote, cleanupLeft, currentCanvas, editRefusal, flushOk, freeSpotRight, linksOther, makeLeft, needCanvas, origin, post, refundMakerBudget, retake, takeMakerBudget } from "./http";

type Names = "make_storyboard";
function shotRow(doc: Doc, n: number, w: number, h: number): { x: number; y: number }[] {
  const step = w + FRAME_DUPLICATE_GAP, rowW = n * w + (n - 1) * FRAME_DUPLICATE_GAP, at = freeSpotRight(doc, rowW, h), x0 = at.x - rowW / 2 + w / 2;
  return Array.from({ length: n }, (_, i) => ({ x: x0 + i * step, y: at.y }));
}
function shotOneRefusal(ctx: ToolContext, doc: Doc, frameId: string): string | null {
  const why = editRefusal(ctx, doc, frameId);
  if (why) return why;
  const f = getFrame(doc, frameId);
  if (!f) return `node ${frameId} is not a frame`;
  if (f.makeType !== "storyboard") return `frame ${frameId} is a ${f.makeType} frame, not a storyboard frame`;
  if (f.presetId !== "custom" && !(STORYBOARD_PRESET_IDS as readonly string[]).includes(f.presetId)) return `frame ${frameId} has the preset ${f.presetId}, not a storyboard preset`;
  if (frameChildIds(doc, f.id).length) return `frame ${frameId} has layers`;
  return f.makeId && makeFrames(doc, f.makeId).some((x) => x.id !== f.id) ? `frame ${frameId} is one of the shots of a board` : null;
}
function notOwnDraft(make: Make, canvasId: string, frameId: string): string | null {
  if (make.status !== "draft" || make.rev > 0 || make.outputs.length) return `frame ${frameId} belongs to a saved or exported make`;
  return make.canvasId !== canvasId || make.makeType !== "storyboard" || make.frameId !== frameId ? `frame ${frameId} belongs to another make` : null;
}
async function postMake(ctx: ToolContext, body: unknown): Promise<{ make: Make; status: number }> {
  const res = await apiFetch(ctx, "/makes", post(body)), json: any = await res.json().catch(() => null);
  if (!res.ok) throw new ToolError(typeof json?.error === "string" ? json.error.slice(0, 300) : `HTTP ${res.status}`, { failure: { status: res.status } });
  return { make: MakeResponseSchema.parse(json).make, status: res.status };
}
// `above` is the clear space kept over each new shot: a frame the user named asks only for the gap.
function rowFrom(doc: Doc, f: FrameNode, n: number, above: number): { x: number; y: number }[] | string {
  const step = f.width + FRAME_DUPLICATE_GAP, g = PLACEMENT_GAP, obs = canvasObstacles(doc, [f.id]);
  const framed = new Set(listFrames(doc).map((x) => x.id));
  const at = Array.from({ length: n }, (_, i) => ({ x: f.left + i * step, y: f.top }));
  const hit = (p: { x: number; y: number }) => obs.some((b) => b.left < p.x + f.width / 2 + g && b.left + b.width > p.x - f.width / 2 - g && b.top - (framed.has(b.id) ? above : g) < p.y + f.height / 2 + SHOT_CAPTION_BAND && b.top + b.height > p.y - f.height / 2 - above);
  return at.slice(1).some(hit) ? `the row to the right of frame ${f.id} is not free` : at;
}
const makeFields = (f: FrameNode): FrameMakeFields => ({ makeId: f.makeId, page: f.page, shotCaption: f.shotCaption, shotType: f.shotType, shotCamera: f.shotCamera, shotDurationS: f.shotDurationS });

export const handlers: Pick<ToolHandlers, Names> = {
  async make_storyboard(ctx, input) {
    const { doc: start, canvasId } = needCanvas(ctx), preset = framePreset(input.presetId);
    let doc = start;
    if (!preset || preset.makeType !== "storyboard" || !(STORYBOARD_PRESET_IDS as readonly string[]).includes(preset.id)) throw new ToolError("use sb-wide, sb-scope, sb-vertical or sb-square");
    const shots = input.shots, named = input.frameId !== undefined, sel = ctx.config.context.selectedNodeIds;
    const candidate = input.frameId ?? (sel.length === 1 && getFrame(doc, sel[0]!)?.makeType === "storyboard" ? sel[0] : undefined);
    let reuse: FrameNode | null = null, note: string | undefined;
    const skip = (why: string) => {
      if (named) throw new ToolError(`${why}. Nothing was made. Name an empty storyboard frame you made or the user selected, or leave frameId out.`);
      note = `The selected frame was not used as shot 1 (${why}), so the board is a new row.`; reuse = null;
    };
    if (candidate) { const f = getFrame(doc, candidate), why = shotOneRefusal(ctx, doc, candidate) ?? (f ? rowFrom(doc, f, shots.length, named ? PLACEMENT_GAP : FRAME_LABEL_CLEARANCE) : null); if (typeof why === "string") skip(why); else reuse = f; }
    let taken = shots.length - (reuse ? 1 : 0) + shots.filter((s) => s.itemId).length + shots.filter((s) => s.text).length;
    takeMakerBudget(ctx, "nodes", taken);
    const covers = new Map<string, { item: LayerSourceItem; src: Exclude<ReturnType<typeof layerSourceFor>, string> }>();
    let kept: Make | null = null;
    try {
      for (const id of new Set(shots.flatMap((s) => (s.itemId ? [s.itemId] : [])))) {
        const { item } = await call(ctx, `/items/${encodeURIComponent(id)}?use=make`), src = layerSourceFor(item as LayerSourceItem, null);
        if (typeof src === "string") throw new ToolError(src);
        covers.set(id, { item: item as LayerSourceItem, src });
      }
      if (reuse && (reuse as FrameNode).makeId) {
        let got: Make | string;
        try { const { make } = MakeResponseSchema.parse(await call(ctx, `/makes/${encodeURIComponent(reuse.makeId!)}`)); got = notOwnDraft(make, canvasId, reuse.id) ?? make; }
        catch (e) { if (!(e instanceof ToolError)) throw e; got = e.message; }
        if (typeof got === "string") { skip(got); takeMakerBudget(ctx, "nodes"); taken++; } else kept = got;
      }
      // each write goes to the copy current at that moment: a refused write elsewhere can reload it while this waits
      doc = await retake(ctx, doc, reuse ? [(reuse as FrameNode).id] : []);
    } catch (e) { refundMakerBudget(ctx, "nodes", taken); throw e; }

    const o = origin(ctx), shotOne: FrameNode | null = reuse, w = shotOne ? shotOne.width : preset.width, h = shotOne ? shotOne.height : preset.height, presetId = shotOne ? shotOne.presetId : preset.id;
    const frameIds: string[] = [], newFrames: string[] = [], created = new Set<string>();
    // callMake: the make this call links its frames to, once known (made here, or an existing one it reuses)
    let madeMake: string | null = null, callMake: string | null = null, wrote: FrameMakeFields = {}, prev: FrameMakeFields = {};
    const mint = async (frameId: string) => {
      const { make, status } = await postMake(ctx, { canvasId, frameId, makeType: "storyboard", title: input.title.slice(0, 200) });
      if (status === 201) madeMake = make.id;
      else { const why = notOwnDraft(make, canvasId, frameId); if (why) throw new ToolError(`${why}. Nothing was made.`); }
      return make;
    };
    const frameMade = (id: string) => (newFrames.push(id), created.add(id), id);
    try {
      let make: Make, at: { x: number; y: number }[];
      if (shotOne) {
        make = kept ?? (await mint(shotOne.id));
        callMake = make.id;
        doc = await retake(ctx, doc, [shotOne.id]);
        const now = getFrame(doc, shotOne.id);
        const why = shotOneRefusal(ctx, doc, shotOne.id)
          ?? (now!.makeId !== shotOne.makeId && now!.makeId !== make.id ? "its make changed" : now!.width !== w || now!.height !== h ? "it was resized" : now!.presetId !== shotOne.presetId ? "its preset changed" : null)
          ?? rowFrom(doc, now!, shots.length, named ? PLACEMENT_GAP : FRAME_LABEL_CLEARANCE);
        if (typeof why === "string") throw new ToolError(`frame ${shotOne.id} changed while the storyboard was made (${why}). Nothing was made.`);
        at = why; prev = makeFields(now!);
      } else {
        at = shotRow(doc, shots.length, w, h);
        frameMade(createFrame(doc, { makeType: "storyboard", presetId, x: at[0]!.x, y: at[0]!.y, name: input.title.slice(0, 200), background: STORYBOARD_FILL }, o));
        make = await mint(newFrames[0]!);
        callMake = make.id;
        // the new first shot must still link no make: another link is someone else's change, left as it is
        doc = await retake(ctx, doc, [newFrames[0]!], { [newFrames[0]!]: [null, make.id] });
        setFrameMake(doc, newFrames[0]!, make.id, o);
      }
      doc.transact(() => {
        shots.forEach((s, i) => {
          const reused = i === 0 && !!shotOne;
          let frameId: string;
          if (reused) { frameId = shotOne!.id; joinMake(doc, frameId, make.id, 0, o); wrote = { makeId: make.id, page: 0 }; }
          else if (i === 0) frameId = newFrames[0]!;
          else { frameId = frameMade(createFrame(doc, { makeType: "storyboard", presetId, width: w, height: h, x: at[i]!.x, y: at[i]!.y, name: `Shot ${i + 1}`, background: STORYBOARD_FILL }, o)); joinMake(doc, frameId, make.id, i, o); }
          frameIds.push(frameId);
          const shot = { shotCaption: s.caption, shotType: s.shotType ?? SHOT_DEFAULTS.shotType, shotCamera: s.shotCamera ?? SHOT_DEFAULTS.shotCamera, shotDurationS: s.durationS ?? SHOT_DEFAULTS.shotDurationS };
          setShot(doc, frameId, shot, o);
          if (reused) wrote = { ...wrote, ...shot };
          const cover = s.itemId ? covers.get(s.itemId) : undefined;
          if (cover) created.add(addLayer(doc, { frameId, itemId: cover.item.id, itemKind: cover.item.kind, part: null, media: cover.src.media, mediaKind: cover.src.mediaKind, item: cover.item, fit: "cover", role: "background", x: 0, y: 0, width: w, height: h, name: "sb.still" }, o));
          if (s.text) { const pad = Math.round(Math.min(w, h) * 0.06); created.add(addText(doc, { frameId, x: pad, y: Math.round(h * 0.72), width: w - pad * 2, height: Math.round(h * 0.2), text: s.text, style: { fontSize: Math.round(Math.min(w, h) * 0.06) } }, o)); }
        });
      }, o);
      await ctx.flush?.(doc);
      const totalS = shots.reduce((sum, s) => sum + (s.durationS ?? SHOT_DEFAULTS.shotDurationS), 0);
      return untrusted({
        makeId: make.id, frameIds, reusedFrameId: shotOne?.id ?? null, presetId,
        shots: shots.map((s, i) => ({ page: i, frameId: frameIds[i], caption: s.caption, shotType: s.shotType ?? SHOT_DEFAULTS.shotType, durationS: s.durationS ?? SHOT_DEFAULTS.shotDurationS })),
        totalS: Math.round(totalS * 100) / 100, ...(note ? { note } : {}),
      });
    } catch (e) {
      // undone on the canvas as the sync server holds it now: what it lacks is not on the canvas, and a person's change
      // made while this call waited is seen before anything is rolled back
      const now = await currentCanvas(ctx).catch(() => needCanvas(ctx).doc), left = rollBack(now, o, { newFrames, created, reusedId: shotOne?.id ?? null, wrote, prev, makeId: callMake }), synced = await flushOk(ctx, now);
      if (!left.length && synced) refundMakerBudget(ctx, "nodes", taken);
      // a run's cleanup never deletes a make (makeLeft): one this call made is left behind, named with what links it
      const mk = madeMake as string | null;
      if (mk) left.push(makeLeft(now, mk, synced));
      if (!left.length) throw e;
      throw cleanupLeft(e, "The storyboard could not be made.", ...left);
    }
  },
};

function rollBack(doc: Doc, o: OpOrigin, r: { newFrames: string[]; created: Set<string>; reusedId: string | null; wrote: FrameMakeFields; prev: FrameMakeFields; makeId: string | null }): string[] {
  const left: string[] = [];
  // a reused shot 1 that links another make now is someone else's: its caption, shot fields and the layers this call
  // added there stay as they are, like a new frame that was linked to another make
  const relinked = r.reusedId && r.makeId && linksOther(doc, r.reusedId, r.makeId) ? r.reusedId : null;
  if (relinked) left.push(`frame ${relinked} was left as it is: it links make ${getFrame(doc, relinked)!.makeId} now`);
  doc.transact(() => {
    const go: string[] = [];
    for (const id of r.newFrames) {
      const f = getFrame(doc, id);
      if (!f) continue;
      const kids = frameChildren(doc, id);
      if (linksOther(doc, id, r.makeId)) left.push(`frame ${id} was left: it links make ${f.makeId} now`);
      else if (f.locked || kids.some((k) => k.locked)) left.push(`frame ${id} was left: it or a layer in it is locked`);
      else if (kids.some((k) => !r.created.has(k.id))) left.push(`frame ${id} was left: it holds work this call did not make`);
      else if (changedByOthers(doc, id)) left.push(changedNote(id));
      else go.push(id);
    }
    // a layer this call added to a frame it did not make (the reused shot 1) goes unless someone else changed it since
    const fresh = new Set(r.newFrames);
    for (const f of listFrames(doc)) {
      if (fresh.has(f.id) || f.id === relinked) continue;
      for (const id of frameChildIds(doc, f.id).filter((k) => r.created.has(k))) { if (changedByOthers(doc, id)) left.push(changedNote(id, "node")); else go.push(id); }
    }
    for (const id of removeOwnNodes(doc, go, o).refused) left.push(`node ${id} was left: it is locked`);
    if (r.reusedId && !relinked) restoreFrameMake(doc, r.reusedId, r.wrote, r.prev, o);
  }, o);
  return left;
}
export const descriptions: Record<Names, string> = {
  make_storyboard: "Make a storyboard: shot frames in a row (one make, shot order = page), each with a caption, shot type, camera and duration, an optional cover layer from an allowed item and an optional text node. 24 shots and 60 s at most. When the user selected one empty storyboard frame (unlocked, no layers, not a shot of another board), it becomes shot 1: it keeps its place, size and preset (presetId is then ignored) and the other shots continue its row. frameId names such a frame (one you made or the user selected); it is refused when it does not qualify. The result gives reusedFrameId, and a note when a selected frame was not used.",
};
