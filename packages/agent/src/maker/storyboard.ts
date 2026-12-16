/**
 * Maker agent handlers, area "storyboard" (owner: S1). Inputs arrive parsed with the @stash/schema maker schemas.
 * Rules: CONTRACT "Maker layer: agent tools" (own or selected nodes only, untrusted text, per-run caps).
 *
 * make_storyboard lays the shots out as frames in one row (one make, shot order = `page`), each with its shot keys,
 * an optional cover layer from an allowed item and an optional caption text node. The row step is the frame width plus
 * FRAME_DUPLICATE_GAP, the same step the panel uses for + Add shot and Duplicate. New shot frames get STORYBOARD_FILL.
 *
 * Shot 1 (W1-A): a named `frameId`, else the one selected storyboard frame, is used as shot 1 when it is unlocked, own
 * or selected, has no layers, and has no make or is the only frame of its own draft make. It keeps its place, size and
 * preset; the other shots take that size and continue its row. A named frame that does not qualify is refused; a
 * selected one falls through to a new row and the result says why. A failure part-way removes what this call made
 * and puts back the keys it wrote on the reused frame while they still hold its values. A frame it made is left when it
 * is locked or holds work it did not make; the make goes only when this call created it (POST 201) and no frame links
 * it. The error names what was left (W1-A fix batch 1).
 */
import {
  agentEditRefusal,
  addLayer,
  addText,
  createFrame,
  findFreeCentre,
  frameChildIds,
  frameChildren,
  FRAME_DUPLICATE_GAP,
  getFrame,
  joinMake,
  layerSourceFor,
  listFrames,
  makeFrames,
  obstacles,
  PLACEMENT_GAP,
  removeOwnNodes,
  restoreFrameMake,
  setFrameMake,
  setShot,
  type FrameMakeFields,
  type LayerSourceItem,
  type OpOrigin,
} from "@stash/doc";
import { MakeResponseSchema, SHOT_CAPTION_BAND, SHOT_DEFAULTS, STORYBOARD_FILL, STORYBOARD_PRESET_IDS, framePreset, type FrameNode, type Make } from "@stash/schema";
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

/** Why `frameId` cannot be shot 1 (the checks on the doc), or null. Run before the awaits and again just before the write. */
function shotOneRefusal(ctx: ToolContext, doc: Doc, frameId: string): string | null {
  const why = agentEditRefusal(doc, frameId, origin(ctx), ctx.config.context.selectedNodeIds);
  if (why) return why;
  const f = getFrame(doc, frameId);
  if (!f) return `node ${frameId} is not a frame`;
  if (f.makeType !== "storyboard") return `frame ${frameId} is a ${f.makeType} frame, not a storyboard frame`;
  if (f.presetId !== "custom" && !(STORYBOARD_PRESET_IDS as readonly string[]).includes(f.presetId)) return `frame ${frameId} has the preset ${f.presetId}, not a storyboard preset`;
  if (frameChildIds(doc, f.id).length) return `frame ${frameId} has layers`;
  if (f.makeId && makeFrames(doc, f.makeId).some((x) => x.id !== f.id)) return `frame ${frameId} is one of the shots of a board`;
  return null;
}

/** Why `make` is not frame `frameId`'s own draft (a draft storyboard make of this canvas minted from it, never exported). */
function notOwnDraft(make: Make, canvasId: string, frameId: string): string | null {
  if (make.status !== "draft" || make.rev > 0 || make.outputs.length) return `frame ${frameId} belongs to a saved or exported make`;
  if (make.canvasId !== canvasId || make.makeType !== "storyboard" || make.frameId !== frameId) return `frame ${frameId} belongs to another make`;
  return null;
}

/** POST /makes with its status, as site.ts reads it: 201 = this call created the make, 200 = it existed. */
async function postMake(ctx: ToolContext, body: unknown): Promise<{ make: Make; status: number }> {
  let res: Response;
  try {
    res = await ctx.api("/makes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  } catch {
    throw new ToolError("the Stash House web API is not reachable");
  }
  const json: any = await res.json().catch(() => null);
  if (!res.ok) throw new ToolError(typeof json?.error === "string" ? json.error.slice(0, 300) : `HTTP ${res.status}`);
  return { make: MakeResponseSchema.parse(json).make, status: res.status };
}

/** The make a reusable frame already has, when it is the frame's own draft. */
async function ownDraftMake(ctx: ToolContext, canvasId: string, f: FrameNode): Promise<Make | string> {
  const { make } = MakeResponseSchema.parse(await call(ctx, `/makes/${encodeURIComponent(f.makeId!)}`));
  return notOwnDraft(make, canvasId, f.id) ?? make;
}

/** Centres of `n` shots continuing the row of frame `f` (f is shot 1), or why the row is not free (a new shot's caption band included). */
function rowFrom(doc: Doc, f: FrameNode, n: number): { x: number; y: number }[] | string {
  const step = f.width + FRAME_DUPLICATE_GAP;
  const at = Array.from({ length: n }, (_, i) => ({ x: f.left + i * step, y: f.top }));
  const obs = obstacles(doc, [f.id]);
  const g = PLACEMENT_GAP;
  const hit = (p: { x: number; y: number }) =>
    obs.some((b) => b.left < p.x + f.width / 2 + g && b.left + b.width > p.x - f.width / 2 - g && b.top < p.y + f.height / 2 + SHOT_CAPTION_BAND + g && b.top + b.height > p.y - f.height / 2 - g);
  return at.slice(1).some(hit) ? `the row to the right of frame ${f.id} is not free` : at;
}

/** The keys this call writes on a reused frame, as they are now. */
const makeFields = (f: FrameNode): FrameMakeFields => ({
  makeId: f.makeId,
  page: f.page,
  shotCaption: f.shotCaption,
  shotType: f.shotType,
  shotCamera: f.shotCamera,
  shotDurationS: f.shotDurationS,
});

export const handlers: Pick<ToolHandlers, Names> = {
  async make_storyboard(ctx, input) {
    const { refundMakerBudget, takeMakerBudget, untrusted } = await tools();
    const { doc, canvasId } = needCanvas(ctx);
    const preset = framePreset(input.presetId);
    if (!preset || preset.makeType !== "storyboard" || !(STORYBOARD_PRESET_IDS as readonly string[]).includes(preset.id))
      throw new ToolError("use sb-wide, sb-scope, sb-vertical or sb-square");
    const shots = input.shots;

    // Shot 1: the named frame (refused when it does not qualify), else the one selected storyboard frame if it does.
    const named = input.frameId !== undefined;
    const sel = ctx.config.context.selectedNodeIds;
    const candidate = input.frameId ?? (sel.length === 1 && getFrame(doc, sel[0]!)?.makeType === "storyboard" ? sel[0] : undefined);
    let reuse: FrameNode | null = null;
    let note: string | undefined;
    const skip = (why: string) => {
      if (named) throw new ToolError(`${why}. Nothing was made. Name an empty storyboard frame you made or the user selected, or leave frameId out.`);
      note = `The selected frame was not used as shot 1 (${why}), so the board is a new row.`;
      reuse = null;
    };
    if (candidate) {
      const f = getFrame(doc, candidate);
      const why = shotOneRefusal(ctx, doc, candidate) ?? (f ? rowFrom(doc, f, shots.length) : null);
      if (typeof why === "string") skip(why);
      else reuse = f;
    }
    const covered = shots.filter((s) => s.itemId).length + shots.filter((s) => s.text).length;
    // Count every node before the first await: new frames, cover layers and text nodes.
    let taken = shots.length - (reuse ? 1 : 0) + covered;
    takeMakerBudget(ctx, "nodes", taken);

    // Cover sources first (the web route holds the run to its allowed items): nothing lands on the canvas if one fails.
    const covers = new Map<string, { item: LayerSourceItem; src: Exclude<ReturnType<typeof layerSourceFor>, string> }>();
    // A reused frame's own draft make is kept; any other make rules the frame out.
    let kept: Make | null = null;
    try {
      for (const id of new Set(shots.flatMap((s) => (s.itemId ? [s.itemId] : [])))) {
        const { item } = await call(ctx, `/items/${encodeURIComponent(id)}?use=make`);
        const src = layerSourceFor(item as LayerSourceItem, null);
        if (typeof src === "string") throw new ToolError(src);
        covers.set(id, { item: item as LayerSourceItem, src });
      }
      if (reuse && (reuse as FrameNode).makeId) {
        let got: Make | string;
        try {
          got = await ownDraftMake(ctx, canvasId, reuse);
        } catch (e) {
          if (!(e instanceof ToolError)) throw e;
          got = e.message;
        }
        if (typeof got === "string") {
          skip(got);
          takeMakerBudget(ctx, "nodes"); // shot 1 is a new frame after all
          taken++;
        } else kept = got;
      }
    } catch (e) {
      refundMakerBudget(ctx, "nodes", taken); // nothing was made yet (audit 2026-12-15)
      throw e;
    }

    const o = origin(ctx);
    const shotOne: FrameNode | null = reuse;
    const w = shotOne ? shotOne.width : preset.width;
    const h = shotOne ? shotOne.height : preset.height;
    const presetId = shotOne ? shotOne.presetId : preset.id;
    const frameIds: string[] = [];
    const newFrames: string[] = []; // frames this call made, shot order
    const created = new Set<string>(); // every node this call made: frames, cover layers, texts
    let madeMake: string | null = null; // set only on 201: a make this call created
    let wrote: FrameMakeFields = {}; // keys written on the reused frame
    let prev: FrameMakeFields = {}; // those keys before the write
    const mint = async (frameId: string) => {
      const { make, status } = await postMake(ctx, { canvasId, frameId, makeType: "storyboard", title: input.title.slice(0, 200) });
      if (status === 201) madeMake = make.id;
      else {
        // 200: the frame already had a make (the panel can link one while this call waits); only its own draft is used.
        const why = notOwnDraft(make, canvasId, frameId);
        if (why) throw new ToolError(`${why}. Nothing was made.`);
      }
      return make;
    };
    const frameMade = (id: string) => (newFrames.push(id), created.add(id), id);
    try {
      let make: Make;
      let at: { x: number; y: number }[];
      if (shotOne) {
        make = kept ?? (await mint(shotOne.id));
        // Check the frame again just before the write: it can change while this call waits on the API.
        const now = getFrame(doc, shotOne.id);
        const why =
          shotOneRefusal(ctx, doc, shotOne.id) ??
          (now!.makeId !== shotOne.makeId && now!.makeId !== make.id
            ? "its make changed"
            : now!.width !== w || now!.height !== h
              ? "it was resized"
              : now!.presetId !== shotOne.presetId
                ? "its preset changed"
                : null) ??
          rowFrom(doc, now!, shots.length);
        if (typeof why === "string") throw new ToolError(`frame ${shotOne.id} changed while the storyboard was made (${why}). Nothing was made.`);
        at = why;
        prev = makeFields(now!);
      } else {
        at = shotRow(doc, shots.length, w, h);
        frameMade(createFrame(doc, { makeType: "storyboard", presetId, x: at[0]!.x, y: at[0]!.y, name: input.title.slice(0, 200), background: STORYBOARD_FILL }, o));
        make = await mint(newFrames[0]!);
        setFrameMake(doc, newFrames[0]!, make.id, o);
      }
      // One transaction for the rest: the shots appear together.
      doc.transact(() => {
        shots.forEach((s, i) => {
          let frameId: string;
          const reused = i === 0 && !!shotOne;
          if (reused) {
            frameId = shotOne!.id;
            joinMake(doc, frameId, make.id, 0, o);
            wrote = { makeId: make.id, page: 0 };
          } else if (i === 0) frameId = newFrames[0]!;
          else {
            frameId = frameMade(createFrame(doc, { makeType: "storyboard", presetId, width: w, height: h, x: at[i]!.x, y: at[i]!.y, name: `Shot ${i + 1}`, background: STORYBOARD_FILL }, o));
            joinMake(doc, frameId, make.id, i, o);
          }
          frameIds.push(frameId);
          const shot = { shotCaption: s.caption, shotType: s.shotType ?? SHOT_DEFAULTS.shotType, shotCamera: s.shotCamera ?? SHOT_DEFAULTS.shotCamera, shotDurationS: s.durationS ?? SHOT_DEFAULTS.shotDurationS };
          setShot(doc, frameId, shot, o);
          if (reused) wrote = { ...wrote, ...shot };
          const cover = s.itemId ? covers.get(s.itemId) : undefined;
          if (cover) {
            // Slot name "sb.still": the panel's ShotStillPicker (web applyPlan, prefix "sb.still") replaces this layer.
            created.add(
              addLayer(
                doc,
                { frameId, itemId: cover.item.id, itemKind: cover.item.kind, part: null, media: cover.src.media, mediaKind: cover.src.mediaKind, item: cover.item, fit: "cover", role: "background", x: 0, y: 0, width: w, height: h, name: "sb.still" },
                o,
              ),
            );
          }
          if (s.text) {
            const pad = Math.round(Math.min(w, h) * 0.06);
            created.add(addText(doc, { frameId, x: pad, y: Math.round(h * 0.72), width: w - pad * 2, height: Math.round(h * 0.2), text: s.text, style: { fontSize: Math.round(Math.min(w, h) * 0.06) } }, o));
          }
        });
      }, o);
      await ctx.flush?.();
      const totalS = shots.reduce((sum, s) => sum + (s.durationS ?? SHOT_DEFAULTS.shotDurationS), 0);
      return untrusted({
        makeId: make.id,
        frameIds,
        reusedFrameId: shotOne?.id ?? null,
        presetId,
        shots: shots.map((s, i) => ({ page: i, frameId: frameIds[i], caption: s.caption, shotType: s.shotType ?? SHOT_DEFAULTS.shotType, durationS: s.durationS ?? SHOT_DEFAULTS.shotDurationS })),
        totalS: Math.round(totalS * 100) / 100,
        ...(note ? { note } : {}),
      });
    } catch (e) {
      const left = rollBack(doc, o, { newFrames, created, reusedId: shotOne?.id ?? null, wrote, prev });
      let synced = true;
      await Promise.resolve(ctx.flush?.()).catch(() => (synced = false));
      // Every node this call made is gone again and the sync confirmed it: its units go back. A node the rollback had
      // to leave, or a sync that did not answer, keeps them (review round 1, 2026-12-15).
      if (!left.length && synced) refundMakerBudget(ctx, "nodes", taken);
      const mk = madeMake as string | null;
      if (mk) {
        const linked = makeFrames(doc, mk).map((x) => x.id);
        if (!synced) left.push(`make ${mk} was kept: the sync did not answer, so the frames that link it are not known`);
        else if (linked.length) left.push(`make ${mk} was kept: frame ${linked.join(", ")} still links it`);
        else {
          const res = await ctx.api(`/makes/${encodeURIComponent(mk)}`, { method: "DELETE" }).catch(() => null);
          if (!res?.ok) {
            const err = await res?.json().then((b: any) => b?.error, () => undefined);
            left.push(`make ${mk} could not be deleted (${res ? `HTTP ${res.status}` : "the web API is not reachable"}${typeof err === "string" ? `: ${err.slice(0, 200)}` : ""})`);
          }
        }
      }
      if (!left.length) throw e;
      // Only a ToolError's text is ours to show (mcp-main.ts); anything else gets a plain line.
      const first = e instanceof ToolError ? e.message : "The storyboard could not be made.";
      throw new ToolError(`${first} Cleanup was not complete: ${left.join("; ")}.`);
    }
  },
};

/**
 * Undo a failed call in one transaction and return what was left and why. A frame this call made goes only when it is
 * unlocked and holds nothing but nodes this call made; the reused frame loses this call's layers and gets back the keys
 * this call wrote that still hold its values.
 */
function rollBack(doc: Doc, o: OpOrigin, r: { newFrames: string[]; created: Set<string>; reusedId: string | null; wrote: FrameMakeFields; prev: FrameMakeFields }): string[] {
  const left: string[] = [];
  doc.transact(() => {
    const go: string[] = [];
    for (const id of r.newFrames) {
      const f = getFrame(doc, id);
      if (!f) continue;
      const kids = frameChildren(doc, id);
      if (f.locked || kids.some((k) => k.locked)) left.push(`frame ${id} was left: it or a layer in it is locked`);
      else if (kids.some((k) => !r.created.has(k.id))) left.push(`frame ${id} was left: it holds work this call did not make`);
      else go.push(id);
    }
    // This call's layers outside its new frames: on the reused frame, or moved to another frame since.
    const fresh = new Set(r.newFrames);
    for (const f of listFrames(doc)) if (!fresh.has(f.id)) go.push(...frameChildIds(doc, f.id).filter((id) => r.created.has(id)));
    for (const id of removeOwnNodes(doc, go, o).refused) left.push(`node ${id} was left: it is locked`);
    if (r.reusedId) restoreFrameMake(doc, r.reusedId, r.wrote, r.prev, o);
  }, o);
  return left;
}

export const descriptions: Record<Names, string> = {
  make_storyboard:
    "Make a storyboard: shot frames in a row (one make, shot order = page), each with a caption, shot type, camera and duration, an optional cover layer from an allowed item and an optional text node. 24 shots and 60 s at most. When the user selected one empty storyboard frame (unlocked, no layers, not a shot of another board), it becomes shot 1: it keeps its place, size and preset (presetId is then ignored) and the other shots continue its row. frameId names such a frame (one you made or the user selected); it is refused when it does not qualify. The result gives reusedFrameId, and a note when a selected frame was not used.",
};
