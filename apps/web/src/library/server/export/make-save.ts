import { rmSync } from "node:fs";
import { MakeStore, buildMadeItem, getStore, workspaceMediaPath, type Store } from "@stash/data";
import { ExportUnavailableError } from "@stash/maker/export";
import { MADE_BOARD_ID, MULTI_FRAME_MAKE_TYPES, animSettleS, isSheetOutput, type AnimStep, type MadeFrom, type Make, type MakeOutput, type Rights, type StashItem, type StoreScope } from "@stash/schema";
import { CanvasPeerError } from "@/agent-server/canvas-peer";
import { motionFingerprintMatches, motionSpec, type MotionSpec } from "@/maker/motion/fingerprint";
import { findItem } from "../catalog";
import { clipPoster, type ClipPoster } from "./clip-poster";
import { FileJournal } from "./file-journal";
import { framesFingerprint, readFrame, readMakeFrames, type FrameSnapshot } from "./frame-source";
import { exportMake, MakeExportError, readyForOutput, type ExportDeps } from "./make-export";
import { SavePayloadError, brandKitSave, clipMadeFrom, siteSave } from "./make-save-payloads";
import { MADE_FROM_MAX, madeFromNodes } from "./sheet-provenance";

export { MADE_FROM_MAX, madeFromNodes };

type SaveInput = { title?: string; boardIds?: string[]; expectFrame?: string };
type SaveDeps = ExportDeps & { store?: Store; lookup?: (id: string) => StashItem | null; poster?: (video: MakeOutput, opts?: { at?: number }) => Promise<ClipPoster>; frames?: (canvasId: string, makeId: string) => Promise<FrameSnapshot[]> };
export class MakeSaveError extends Error { constructor(message: string, readonly status: 400 | 404 | 409) { super(message); } }

const IMAGE_TYPES = new Set<Make["makeType"]>(["ad", "board", "storyboard", "app-screen"]);
const SHEET_TYPES = new Set<Make["makeType"]>(["storyboard", "app-screen"]);
const refOnlyRights = (attribution: string, note: string, basis: string): Rights => ({ use: "educational", educationalUse: true, commercialUse: false, redistribution: false, attribution, note, basis, setAt: "" });
const UNRESOLVED_RIGHTS = refOnlyRights("Unknown: the source item is no longer in the library.", "Source item not found.", "maker: unresolved source");
const UNKNOWN_OUTPUT_RIGHTS = refOnlyRights("Unknown: this image was exported before Stash House recorded its sources.", "Export sources unknown.", "maker: unknown export provenance");
const newest = (make: Make, kinds: MakeOutput["kind"][]) => [...make.outputs].reverse().find((o) => kinds.includes(o.kind)) ?? null;
const posterPath = (item: StashItem | null): string | null => {
  const poster = (item?.payload as { poster?: { root?: unknown; path?: unknown } | null } | null | undefined)?.poster;
  return poster?.root === "store" && typeof poster.path === "string" ? poster.path : null;
};

async function readSnaps(make: Make, deps: SaveDeps, needsFrame: boolean): Promise<FrameSnapshot[]> {
  const own = await (deps.read ?? readFrame)(make.canvasId, make.frameId).catch((e) => { if (needsFrame && e instanceof CanvasPeerError) throw e; return null; });
  const rest = (MULTI_FRAME_MAKE_TYPES as readonly string[]).includes(make.makeType) ? await (deps.frames ?? readMakeFrames)(make.canvasId, make.id) : [];
  const byId = new Map<string, FrameSnapshot>();
  for (const s of own ? [own, ...rest] : rest) if (!byId.has(s.frame.id)) byId.set(s.frame.id, s);
  return [...byId.values()].sort((a, b) => a.frame.page - b.frame.page || (a.frame.id === make.frameId ? -1 : b.frame.id === make.frameId ? 1 : 0));
}

function frameColors(snap: FrameSnapshot | null): string[] {
  if (!snap) return [];
  const raw = [snap.frame.background, ...snap.children.map((n) => (n.type === "swatch" ? n.hex : n.type === "shape" ? n.fill : n.type === "text" ? n.color : null))];
  return [...new Set(raw.filter((c): c is string => !!c).map((c) => c.slice(0, 7).toLowerCase()))].slice(0, 8);
}

export const sourceRights = (madeFrom: readonly MadeFrom[], lookup: (id: string) => StashItem | null) =>
  [...new Set(madeFrom.map((m) => m.itemId))].map((itemId) => ({ itemId, rights: lookup(itemId)?.rights ?? UNRESOLVED_RIGHTS }));

async function imageOutput(storeScope: StoreScope, make: Make, origin: string, deps: SaveDeps, frameId?: string, expectFrame?: string) {
  try { return { output: (await exportMake(storeScope, make, { format: "png", scale: 1, frameId, expectFrame }, origin, deps)).output, fallback: false }; }
  catch (e) {
    const fallback = expectFrame ? make.outputs.findLast((o) => (o.kind === "png" || o.kind === "jpg") && o.frameFingerprint === expectFrame) : newest(make, ["png", "jpg"]);
    if ((e instanceof ExportUnavailableError || (e instanceof MakeExportError && e.status === 404)) && fallback) return { output: fallback, fallback: true };
    throw e;
  }
}

function checkBoards(store: Store, boardIds: readonly string[]): string[] {
  const ids = [...new Set(boardIds)];
  for (const id of ids) {
    if (id === MADE_BOARD_ID) throw new MakeSaveError("the Made board fills itself; pick a user board", 400);
    if (!store.getBoard(id)) throw new MakeSaveError(`unknown board ${id}`, 400);
  }
  return ids;
}

function checkMotionFresh(make: Make, video: MakeOutput, snap: FrameSnapshot | null): MotionSpec {
  const spec = motionSpec(make), path = video.media.root === "remote" ? null : video.media.path;
  if (!snap) throw new MakeSaveError("the motion frame is gone from the canvas; it cannot be checked against the video", 409);
  if (!spec || spec.path !== path || !motionFingerprintMatches(spec.fingerprint, snap.frame, snap.children)) throw new MakeSaveError("the frame changed since the motion graphic was rendered; render it again before saving", 409);
  return spec;
}

function checkSheetFresh(make: Make, sheet: MakeOutput, snaps: readonly FrameSnapshot[]): void {
  const what = make.makeType === "storyboard" ? "storyboard" : "app";
  if (!sheet.provenance) throw new MakeSaveError(`this ${what} sheet was exported before Stash House recorded what it shows; export the sheet again before saving`, 409);
  if (sheet.provenance.fingerprint !== framesFingerprint(snaps.filter((s) => s.frame.makeId === make.id))) throw new MakeSaveError(`the ${what} changed since its sheet was exported; export the sheet again before saving`, 409);
}

function motionPosterFresh(make: Make, still: MakeOutput, snap: FrameSnapshot | null): boolean {
  const poster = (make.spec as { motion?: { poster?: { path?: unknown; fingerprint?: unknown } } } | null)?.motion?.poster;
  return !!snap && !!poster && poster.path === (still.media.root === "remote" ? null : still.media.path) && typeof poster.fingerprint === "string" && motionFingerprintMatches(poster.fingerprint, snap.frame, snap.children);
}

export function dropOldPoster(scope: StoreScope, makeId: string, prior: string | null, item: StashItem | null): void {
  if (!prior || prior === posterPath(item) || !prior.startsWith(`makes/${makeId}/`) || !/-poster-[0-9a-f-]{36}\.jpg$/.test(prior)) return;
  try { rmSync(workspaceMediaPath(scope, prior), { force: true }); } catch { /* ignore */ }
}

export async function saveMake(storeScope: StoreScope, make: Make, input: SaveInput, origin: string, deps: SaveDeps = {}): Promise<{ make: Make; item: StashItem }> {
  const store = deps.store ?? getStore(storeScope), makes = deps.makes ?? new MakeStore(store), journal = new FileJournal(storeScope);
  try {
    const prior = make.itemId ? posterPath(store.getItem(make.itemId)) : null;
    const done = await saveMakeSteps(storeScope, make, input, origin, { ...deps, store, makes, journal }, journal);
    dropOldPoster(storeScope, make.id, prior, done.item);
    return done;
  } catch (e) { journal.undo(); throw e; }
}

async function saveMakeSteps(storeScope: StoreScope, make: Make, input: SaveInput, origin: string, deps: SaveDeps & { store: Store; makes: MakeStore }, journal: FileJournal): Promise<{ make: Make; item: StashItem }> {
  const { store, makes } = deps, lookup = deps.lookup ?? ((id: string) => findItem(id, store));
  const boardIds = checkBoards(store, input.boardIds ?? []);
  const snaps = await readSnaps(make, deps, make.makeType === "motion" || (IMAGE_TYPES.has(make.makeType) && !!input.expectFrame));
  const snap = snaps.find((s) => s.frame.id === make.frameId) ?? null, title = input.title ?? make.title;
  const read = async (_canvasId: string, frameId: string) => snaps.find((s) => s.frame.id === frameId) ?? null;
  let prepared: Pick<Parameters<typeof buildMadeItem>[0], "payload" | "cover" | "links" | "size">;
  let fallbackOutput: MakeOutput | null = null, checkedVideoPath: string | null = null, checkedMotion: MotionSpec | null = null, checkedImageFp: string | null = null;
  const sheet = SHEET_TYPES.has(make.makeType) ? [...make.outputs].reverse().find((o) => o.kind === "png" && isSheetOutput(o)) : undefined;
  if (sheet) checkSheetFresh(make, sheet, snaps);

  if (IMAGE_TYPES.has(make.makeType)) {
    const picked = sheet ? { output: sheet, fallback: false } : await imageOutput(storeScope, make, origin, { ...deps, makes, read }, SHEET_TYPES.has(make.makeType) ? snaps[0]?.frame.id : undefined, input.expectFrame);
    if (picked.fallback) fallbackOutput = picked.output;
    checkedImageFp = picked.output.provenance?.fingerprint ?? picked.output.frameFingerprint ?? null;
    const media = { media: picked.output.media, width: picked.output.width, height: picked.output.height };
    prepared = { payload: media, cover: media, size: { width: media.width, height: media.height } };
  } else if (make.makeType === "brand-kit" || make.makeType === "site") {
    let built;
    try {
      if (make.makeType === "site") built = await siteSave(make, origin, { render: deps.render, store, now: deps.now, journal });
      else {
        const shot = snap?.children.length ? await imageOutput(storeScope, make, origin, { ...deps, makes, read }).catch(() => null) : null;
        if (shot?.fallback) fallbackOutput = shot.output;
        built = brandKitSave(make, store, shot ? { media: shot.output.media, width: shot.output.width, height: shot.output.height } : null, snap, journal);
      }
    } catch (e) { if (e instanceof SavePayloadError) throw new MakeSaveError(e.message, 409); throw e; }
    prepared = { ...built, size: built.cover ? { width: built.cover.width, height: built.cover.height } : { width: null, height: null } };
  } else if (make.makeType === "clip" || make.makeType === "motion") {
    const what = make.makeType === "clip" ? "clip" : "motion graphic", video = newest(make, ["mp4"]);
    if (!video) throw new MakeSaveError(`render the ${what} before saving it`, 409);
    if (video.rev !== make.rev) throw new MakeSaveError(`the ${what} changed since it was last rendered; render it again before saving`, 409);
    if (make.makeType === "motion") checkedMotion = checkMotionFresh(make, video, snap);
    if (video.media.root === "remote") throw new MakeSaveError(`the ${what} is not a local file`, 409);
    checkedVideoPath = video.media.path;
    const newestStill = newest(make, ["png", "jpg"]);
    const freshStill = make.makeType === "motion" ? (newestStill && motionPosterFresh(make, newestStill, snap) ? newestStill : null) : newestStill;
    const at = make.makeType === "motion" && snap ? animSettleS(snap.children.map((c) => (c as { anim?: AnimStep[] }).anim)) : undefined;
    const grabbed = await (deps.poster ? deps.poster(video, at ? { at } : undefined) : clipPoster(video, { at, scope: storeScope, journal }));
    const still = (make.makeType === "motion" || (freshStill && !freshStill.provenance)) && grabbed.poster ? null : freshStill;
    if (make.makeType === "clip" && still) fallbackOutput = still;
    const cover = still ? { media: still.media, width: still.width, height: still.height } : grabbed.poster;
    if (still && grabbed.poster) dropOldPoster(storeScope, make.id, grabbed.poster.media.root === "store" ? grabbed.poster.media.path : null, null);
    prepared = { payload: { media: video.media, poster: still?.media ?? grabbed.poster?.media ?? null, width: video.width, height: video.height, durationS: grabbed.durationS, chapters: [] }, cover, size: { width: video.width, height: video.height } };
  } else throw new MakeSaveError(`no save for ${make.makeType} makes`, 409);

  const madeFrom = make.makeType === "clip"
    ? madeFromNodes([], [...make.madeFrom.filter((s) => s.role === "recipe"), ...clipMadeFrom(make), ...(fallbackOutput?.provenance?.madeFrom ?? [])])
    : madeFromNodes(snaps.flatMap((s) => s.children), [...make.madeFrom, ...(sheet?.provenance?.madeFrom ?? []), ...(fallbackOutput?.provenance?.madeFrom ?? [])]);
  const sources = sourceRights(madeFrom, lookup);
  if (fallbackOutput && !fallbackOutput.provenance) sources.push({ itemId: "earlier export (unknown sources)", rights: UNKNOWN_OUTPUT_RIGHTS });
  const common = { title, colors: frameColors(snap), sources, madeFrom: madeFrom.slice(0, MADE_FROM_MAX) };

  return store.transaction(() => {
    checkBoards(store, boardIds);
    const live = makes.get(make.id);
    if (!live) throw new MakeSaveError("unknown make", 404);
    const changed = (what: string) => new MakeSaveError(`This ${what} changed while it was saving. Save again.`, 409);
    if (live.rev !== make.rev && (make.makeType === "site" || make.makeType === "brand-kit" || make.makeType === "clip" || make.makeType === "motion")) throw changed(make.makeType === "brand-kit" ? "kit" : make.makeType === "motion" ? "motion graphic" : make.makeType);
    if (checkedVideoPath) {
      const liveVideo = newest(live, ["mp4"]);
      if ((liveVideo && liveVideo.media.root !== "remote" ? liveVideo.media.path : null) !== checkedVideoPath) throw changed(make.makeType === "motion" ? "motion graphic" : "clip");
    }
    if (checkedMotion) {
      const liveSpec = motionSpec(live);
      if (!liveSpec || liveSpec.path !== checkedMotion.path || liveSpec.fingerprint !== checkedMotion.fingerprint) throw changed("motion graphic");
    }
    if (IMAGE_TYPES.has(make.makeType)) {
      const liveImg = newest(live, ["png", "jpg"]);
      const liveFp = liveImg?.provenance?.fingerprint ?? liveImg?.frameFingerprint ?? null;
      const savedSince = live.updatedAt !== make.updatedAt || live.outputs.length !== make.outputs.length || live.itemId !== make.itemId;
      const mediaPath = (o: typeof liveImg) => (o && o.media.root !== "remote" ? o.media.path : null);
      if (savedSince && (checkedImageFp ? liveFp !== checkedImageFp : mediaPath(liveImg) !== mediaPath(fallbackOutput))) throw changed("frame");
    }
    const prior = live.itemId ? lookup(live.itemId) : null;
    if (prior && (prior.provenance.sourceMeta as { makeId?: unknown } | null | undefined)?.makeId !== make.id) throw new MakeSaveError("the item this make points at belongs to something else; it was not overwritten", 409);
    if (journal.outputs.length) {
      readyForOutput(makes, live);
      for (const { rev, createdAt: _c, ...file } of journal.outputs) makes.addOutput(make.id, file, { rev });
    }
    const saved = store.putItem(buildMadeItem({ make: { ...make, itemId: live.itemId, rev: journal.outputs.length ? Math.max(1, make.rev) : make.rev }, ...common, ...prepared }));
    const linked = makes.update(make.id, { status: "saved", itemId: saved.id, title, madeFrom: common.madeFrom });
    for (const boardId of boardIds) store.addSaves(boardId, [saved.id]);
    return { make: linked, item: saved };
  });
}
