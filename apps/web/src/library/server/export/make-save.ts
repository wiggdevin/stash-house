import type { StoreScope } from "@stash/schema";
/**
 * Save-back: a make becomes a library item (kind SAVED_KIND[makeType]) on the Made board, optionally on user boards
 * too. Ads and boards save a fresh PNG of their frame (the newest PNG/JPG output when Chromium is missing); storyboards
 * and app screens save the newest sheet PNG (a `sheet-` output), else a PNG of frame 0 (the lowest page); clips and
 * motion graphics save their newest MP4 (clip sources also from the timeline). A multi-frame make collects `madeFrom`
 * from every frame of the make, so third-party media on shot 2 or screen 2 makes the save reference-only. Brand kits save as design-kit items and sites as site-template items
 * (make-save-payloads.ts); each answers 409 until its kit or build exists.
 * Rights: own work only when every resolvable source allows it (makeRights in buildMadeItem). Server only.
 */
import { rmSync } from "node:fs";
import { join } from "node:path";
import { MakeStore, buildMadeItem, getStore, workspaceMediaPath, type Store } from "@stash/data";
import { ExportUnavailableError } from "@stash/maker/export";
import { MADE_BOARD_ID, MULTI_FRAME_MAKE_TYPES, animSettleS, isSheetOutput, type AnimStep, type MadeFrom, type Make, type MakeOutput, type Rights, type StashItem } from "@stash/schema";
import { findItem } from "../catalog";
import { clipPoster, type ClipPoster } from "./clip-poster";
import { FileJournal } from "./file-journal";
import { exportMake, MakeExportError, readyForOutput, type ExportDeps } from "./make-export";
import { framesFingerprint, readFrame, readMakeFrames, type FrameSnapshot } from "./frame-source";
import { CanvasPeerError } from "@/agent-server/canvas-peer";
import { motionFingerprintMatches, motionSpec, type MotionSpec } from "@/maker/motion/fingerprint";
import { SavePayloadError, brandKitSave, clipMadeFrom, siteSave } from "./make-save-payloads";
import { MADE_FROM_MAX, madeFromNodes } from "./sheet-provenance";

export { MADE_FROM_MAX, madeFromNodes };

export type SaveInput = { title?: string; boardIds?: string[]; expectFrame?: string };
export type SaveDeps = ExportDeps & {
  store?: Store;
  lookup?: (id: string) => StashItem | null;
  poster?: (video: MakeOutput, opts?: { at?: number }) => Promise<ClipPoster>;
  /** Every frame of a multi-frame make (default readMakeFrames). */
  frames?: (canvasId: string, makeId: string) => Promise<FrameSnapshot[]>;
};

/** Why a save cannot go ahead: 400 bad board, 409 nothing to save yet or no payload builder for the type. */
export class MakeSaveError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409,
  ) {
    super(message);
  }
}

const IMAGE_TYPES = new Set<Make["makeType"]>(["ad", "board", "storyboard", "app-screen"]);
/** Image makes whose cover is a sheet of all their frames when one exists. */
const SHEET_TYPES = new Set<Make["makeType"]>(["storyboard", "app-screen"]);

/**
 * The make's frames: its own frame (linked or not yet) plus every frame whose node `makeId` is this make, deduped, by
 * page. A single-frame make reads only its own frame. A multi-frame read that fails fails the save, so a source on a
 * frame that could not be read never drops out of the rights check.
 */
async function readSnaps(make: Make, deps: SaveDeps, needsFrame: boolean): Promise<FrameSnapshot[]> {
  // readFrame already answers null for a missing frame. A canvas outage is not "no frame" when the save must check
  // the frame itself: rethrow it so the route answers 503 canvas unavailable, not "still syncing" (audit 2026-12-15).
  const own = await (deps.read ?? readFrame)(make.canvasId, make.frameId).catch((e) => {
    if (needsFrame && e instanceof CanvasPeerError) throw e;
    return null;
  });
  const multi = (MULTI_FRAME_MAKE_TYPES as readonly string[]).includes(make.makeType);
  const rest = multi ? await (deps.frames ?? readMakeFrames)(make.canvasId, make.id) : [];
  const byId = new Map<string, FrameSnapshot>();
  for (const s of own ? [own, ...rest] : rest) if (!byId.has(s.frame.id)) byId.set(s.frame.id, s);
  return [...byId.values()].sort((a, b) => a.frame.page - b.frame.page || (a.frame.id === make.frameId ? -1 : b.frame.id === make.frameId ? 1 : 0));
}

/** The saved item's colours: frame background, swatches, shape fills, text colours (#rrggbb, first 8). */
export function frameColors(snap: FrameSnapshot | null): string[] {
  if (!snap) return [];
  const raw = [
    snap.frame.background,
    ...snap.children.map((n) => (n.type === "swatch" ? n.hex : n.type === "shape" ? n.fill : n.type === "text" ? n.color : null)),
  ];
  const seen = new Set<string>();
  for (const c of raw) if (c) seen.add(c.slice(0, 7).toLowerCase());
  return [...seen].slice(0, 8);
}

/** What a source that no longer resolves counts as: reference only, never proof of ownership (audit 2026-12-09). */
const UNRESOLVED_RIGHTS: Rights = {
  use: "educational",
  educationalUse: true,
  commercialUse: false,
  redistribution: false,
  attribution: "Unknown: the source item is no longer in the library.",
  note: "Source item not found.",
  basis: "maker: unresolved source",
  setAt: "",
};

/** Fallback export whose sources were not recorded at export time: never claim commercial use (A-05). */
const UNKNOWN_OUTPUT_RIGHTS: Rights = {
  use: "educational",
  educationalUse: true,
  commercialUse: false,
  redistribution: false,
  attribution: "Unknown: this image was exported before Stash House recorded its sources.",
  note: "Export sources unknown.",
  basis: "maker: unknown export provenance",
  setAt: "",
};

/** Rights of each distinct source item; an unresolved source counts as reference only. */
export function sourceRights(madeFrom: readonly MadeFrom[], lookup: (id: string) => StashItem | null): { itemId: string; rights: Rights }[] {
  const ids = [...new Set(madeFrom.map((m) => m.itemId))];
  return ids.map((itemId) => ({ itemId, rights: lookup(itemId)?.rights ?? UNRESOLVED_RIGHTS }));
}

const newest = (make: Make, kinds: MakeOutput["kind"][]) => [...make.outputs].reverse().find((o) => kinds.includes(o.kind)) ?? null;

async function imageOutput(storeScope: StoreScope, make: Make, origin: string, deps: SaveDeps, frameId?: string, expectFrame?: string): Promise<{ output: MakeOutput; fallback: boolean }> {
  try {
    return { output: (await exportMake(storeScope, make, { format: "png", scale: 1, frameId, expectFrame }, origin, deps)).output, fallback: false };
  } catch (e) {
    const fallback = expectFrame
      ? make.outputs.findLast(o => (o.kind === "png" || o.kind === "jpg") && o.frameFingerprint === expectFrame)
      : newest(make, ["png", "jpg"]);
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

/**
 * A motion MP4 is current only when the render route stored a fingerprint for exactly that file and the frame still
 * hashes to it (audit W3 k). An MP4 with no stored fingerprint cannot be shown to match, so it is refused too.
 */
function checkMotionFresh(make: Make, video: MakeOutput, snap: FrameSnapshot | null): MotionSpec {
  const spec = motionSpec(make);
  const path = video.media.root === "remote" ? null : video.media.path;
  if (!snap) throw new MakeSaveError("the motion frame is gone from the canvas; it cannot be checked against the video", 409);
  if (!spec || spec.path !== path || !motionFingerprintMatches(spec.fingerprint, snap.frame, snap.children)) {
    throw new MakeSaveError("the frame changed since the motion graphic was rendered; render it again before saving", 409);
  }
  return spec;
}

/**
 * A sheet is the cover only when it shows the frames as they are now (3z B1): its recorded fingerprint must match the
 * make's frames, so the saved PNG and the sources it is labelled with agree. A sheet with no record is refused.
 */
function checkSheetFresh(make: Make, sheet: MakeOutput, snaps: readonly FrameSnapshot[]): void {
  const what = make.makeType === "storyboard" ? "storyboard" : "app";
  if (!sheet.provenance) throw new MakeSaveError(`this ${what} sheet was exported before Stash House recorded what it shows; export the sheet again before saving`, 409);
  if (sheet.provenance.fingerprint !== framesFingerprint(snaps.filter((s) => s.frame.makeId === make.id))) {
    throw new MakeSaveError(`the ${what} changed since its sheet was exported; export the sheet again before saving`, 409);
  }
}

/** A motion poster counts only when the export recorded it (spec.motion.poster) for a frame state that is still current. */
function motionPosterFresh(make: Make, still: MakeOutput, snap: FrameSnapshot | null): boolean {
  const poster = (make.spec as { motion?: { poster?: { path?: unknown; fingerprint?: unknown } } } | null)?.motion?.poster;
  const path = still.media.root === "remote" ? null : still.media.path;
  return !!snap && !!poster && poster.path === path && typeof poster.fingerprint === "string" && motionFingerprintMatches(poster.fingerprint, snap.frame, snap.children);
}

/**
 * Saves a make back to the library, all or nothing (audit 2026-12-09 #80). The slow part (export, screenshots,
 * poster) runs first and writes files owned by this save. Output rows, the item and board saves commit together.
 * On failure, the journal cleans up the files and SQLite rolls back the transaction.
 */
export async function saveMake(storeScope: StoreScope, make: Make, input: SaveInput, origin: string, deps: SaveDeps = {}): Promise<{ make: Make; item: StashItem }> {
  const store = deps.store ?? getStore(storeScope);
  const makes = deps.makes ?? new MakeStore(store);
  const journal = new FileJournal(storeScope);
  try {
    const prior = make.itemId ? priorPoster(store, make.itemId) : null;
    const done = await saveMakeSteps(storeScope, make, input, origin, { ...deps, store, makes, journal }, journal);
    dropOldPoster(storeScope, make.id, prior, done.item);
    return done;
  } catch (e) {
    journal.undo();
    throw e;
  }
}

type PosterPayload = { poster?: { root?: unknown; path?: unknown } | null } | null | undefined;
const posterPath = (item: StashItem | null): string | null => {
  const poster = (item?.payload as PosterPayload)?.poster;
  return poster?.root === "store" && typeof poster.path === "string" ? poster.path : null;
};
const priorPoster = (store: Store, itemId: string): string | null => posterPath(store.getItem(itemId));

/**
 * Each save grabs its poster under its own name, so a re-save would leave the old JPG behind (review M1 W2). Once the
 * new item is committed, remove the poster the item used before: only a per-save poster in this make's folder.
 */
export function dropOldPoster(scope: StoreScope, makeId: string, prior: string | null, item: StashItem | null): void {
  if (!prior || prior === posterPath(item)) return;
  if (!prior.startsWith(`makes/${makeId}/`) || !/-poster-[0-9a-f-]{36}\.jpg$/.test(prior)) return;
  try {
    rmSync(workspaceMediaPath(scope, prior), { force: true });
  } catch {
    /* the save succeeded; a leftover poster is only disk */
  }
}

async function saveMakeSteps(storeScope: StoreScope, make: Make, input: SaveInput, origin: string, deps: SaveDeps & { store: Store; makes: MakeStore }, journal: FileJournal): Promise<{ make: Make; item: StashItem }> {
  const { store, makes } = deps;
  const lookup = deps.lookup ?? ((id: string) => findItem(id,store));
  const boardIds = checkBoards(store, input.boardIds ?? []);
  // A frame save with expectFrame and a motion save check the live frame; others may fall back to an earlier export.
  const snaps = await readSnaps(make, deps, make.makeType === "motion" || (IMAGE_TYPES.has(make.makeType) && !!input.expectFrame));
  const snap = snaps.find((s) => s.frame.id === make.frameId) ?? null;
  // Exports below read from these snapshots, by the frame id they ask for.
  const read = async (_canvasId: string, frameId: string) => snaps.find((s) => s.frame.id === frameId) ?? null;
  const title = input.title ?? make.title;
  let prepared: Pick<Parameters<typeof buildMadeItem>[0], "payload" | "cover" | "links" | "size">;
  let fallbackOutput: MakeOutput | null = null;
  let checkedVideoPath: string | null = null;
  let checkedMotion: MotionSpec | null = null;
  const sheet = SHEET_TYPES.has(make.makeType) ? [...make.outputs].reverse().find((o) => o.kind === "png" && isSheetOutput(o)) : undefined;
  if (sheet) checkSheetFresh(make, sheet, snaps);

  if (IMAGE_TYPES.has(make.makeType)) {
    // Frame 0 is the lowest page (not always make.frameId: shots can be reordered).
    const picked = sheet
      ? { output: sheet, fallback: false }
      : await imageOutput(storeScope, make, origin, { ...deps, makes, read }, SHEET_TYPES.has(make.makeType) ? snaps[0]?.frame.id : undefined, input.expectFrame);
    if (picked.fallback) fallbackOutput = picked.output;
    const media = { media: picked.output.media, width: picked.output.width, height: picked.output.height };
    prepared = { payload: media, cover: media, size: { width: media.width, height: media.height } };
  } else if (make.makeType === "brand-kit" || make.makeType === "site") {
    let built;
    try {
      if (make.makeType === "site") built = await siteSave(make, origin, { render: deps.render, store, now: deps.now, journal });
      else {
        const shot = snap?.children.length ? await imageOutput(storeScope, make, origin, { ...deps, makes, read }).catch(() => null) : null;
        if (shot?.fallback) fallbackOutput = shot.output;
        const cover = shot ? { media: shot.output.media, width: shot.output.width, height: shot.output.height } : null;
        built = brandKitSave(make, store, cover, snap, journal);
      }
    } catch (e) {
      if (e instanceof SavePayloadError) throw new MakeSaveError(e.message, 409);
      throw e;
    }
    const size = built.cover ? { width: built.cover.width, height: built.cover.height } : { width: null, height: null };
    prepared = { ...built, size };
  } else if (make.makeType === "clip" || make.makeType === "motion") {
    const what = make.makeType === "clip" ? "clip" : "motion graphic";
    const video = newest(make, ["mp4"]);
    if (!video) throw new MakeSaveError(`render the ${what} before saving it`, 409);
    // The film must be of the timeline the references come from (audit #81). A motion make keeps its steps in Yjs, so
    // its rev only moves when a render bumps it (readyForOutput), so checkMotionFresh compares the frame with the
    // fingerprint the render stored in `spec.motion`.
    if (video.rev !== make.rev) throw new MakeSaveError(`the ${what} changed since it was last rendered; render it again before saving`, 409);
    if (make.makeType === "motion") checkedMotion = checkMotionFresh(make, video, snap);
    // A still is the cover only when it is provably of this frame state (3z B1). A motion graphic's cover is the frame
    // grabbed from the MP4 just checked (verify R1); a separate poster export is the fallback only when that grab fails,
    // and only while its recorded fingerprint is still the frame's.
    const newestStill = newest(make, ["png", "jpg"]);
    const freshStill = make.makeType === "motion" ? (newestStill && motionPosterFresh(make, newestStill, snap) ? newestStill : null) : newestStill;
    if (video.media.root === "remote") throw new MakeSaveError(`the ${what} is not a local file`, 409);
    checkedVideoPath = video.media.path;
    // A motion graphic's grabbed thumbnail is taken once its entrances have ended (3z BLOCK 1), not near the start.
    const at = make.makeType === "motion" && snap ? animSettleS(snap.children.map((c) => (c as { anim?: AnimStep[] }).anim)) : undefined;
    const grabbed = await (deps.poster ? deps.poster(video, at ? { at } : undefined) : clipPoster(video, { at, scope: storeScope, journal }));
    const still = (make.makeType === "motion" || (freshStill && !freshStill.provenance)) && grabbed.poster ? null : freshStill;
    if (make.makeType === "clip" && still) fallbackOutput = still;
    const cover = still ? { media: still.media, width: still.width, height: still.height } : grabbed.poster;
    // The per-save JPEG is only used when it is the poster; otherwise it would stay behind on every save.
    if (still && grabbed.poster) dropOldPoster(storeScope, make.id, grabbed.poster.media.root === "store" ? grabbed.poster.media.path : null, null);
    prepared = {
      payload: { media: video.media, poster: still?.media ?? grabbed.poster?.media ?? null, width: video.width, height: video.height, durationS: grabbed.durationS, chapters: [] },
      cover,
      size: { width: video.width, height: video.height },
    };
  } else {
    throw new MakeSaveError(`no save for ${make.makeType} makes`, 409);
  }

  const madeFrom = make.makeType === "clip"
    ? madeFromNodes([], [
        ...make.madeFrom.filter((source) => source.role === "recipe"),
        ...clipMadeFrom(make),
        ...(fallbackOutput?.provenance?.madeFrom ?? []),
      ])
    : madeFromNodes(snaps.flatMap((s) => s.children), [
        ...make.madeFrom,
        ...(sheet?.provenance?.madeFrom ?? []),
        ...(fallbackOutput?.provenance?.madeFrom ?? []),
      ]);
  const sources = sourceRights(madeFrom, lookup);
  if (fallbackOutput && !fallbackOutput.provenance) {
    sources.push({ itemId: "earlier export (unknown sources)", rights: UNKNOWN_OUTPUT_RIGHTS });
  }
  const common = { title, colors: frameColors(snap), sources, madeFrom: madeFrom.slice(0, MADE_FROM_MAX) };

  // Resolve the current link after rendering, under the same write lock as the item and board updates.
  return store.transaction(() => {
    // A board can be deleted while the make renders: check again under the write lock (400, not a store error's 500).
    checkBoards(store, boardIds);
    const live = makes.get(make.id);
    if (!live) throw new MakeSaveError("unknown make", 404);
    if (live.rev !== make.rev && (make.makeType === "site" || make.makeType === "brand-kit" || make.makeType === "clip" || make.makeType === "motion")) {
      const what = make.makeType === "brand-kit" ? "kit" : make.makeType === "motion" ? "motion graphic" : make.makeType;
      throw new MakeSaveError(`This ${what} changed while it was saving. Save again.`, 409);
    }
    if (checkedVideoPath) {
      const liveVideo = newest(live, ["mp4"]);
      const liveVideoPath = liveVideo && liveVideo.media.root !== "remote" ? liveVideo.media.path : null;
      if (liveVideoPath !== checkedVideoPath) {
        const what = make.makeType === "motion" ? "motion graphic" : "clip";
        throw new MakeSaveError(`This ${what} changed while it was saving. Save again.`, 409);
      }
    }
    if (checkedMotion) {
      const liveSpec = motionSpec(live);
      if (!liveSpec || liveSpec.path !== checkedMotion.path || liveSpec.fingerprint !== checkedMotion.fingerprint) {
        throw new MakeSaveError("This motion graphic changed while it was saving. Save again.", 409);
      }
    }
    const prior = live.itemId ? lookup(live.itemId) : null;
    if (prior && (prior.provenance.sourceMeta as { makeId?: unknown } | null | undefined)?.makeId !== make.id) {
      throw new MakeSaveError("the item this make points at belongs to something else; it was not overwritten", 409);
    }
    if (journal.outputs.length) {
      readyForOutput(makes, live);
      for (const { rev, createdAt: _createdAt, ...file } of journal.outputs) makes.addOutput(make.id, file, { rev });
    }
    const rev = journal.outputs.length ? Math.max(1, make.rev) : make.rev;
    const item = buildMadeItem({ make: { ...make, itemId: live.itemId, rev }, ...common, ...prepared });
    const saved = store.putItem(item);
    const linked = makes.update(make.id, { status: "saved", itemId: saved.id, title, madeFrom: common.madeFrom });
    for (const boardId of boardIds) store.addSaves(boardId, [saved.id]);
    return { make: linked, item: saved };
  });
}
