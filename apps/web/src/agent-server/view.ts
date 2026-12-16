import type { MediaRef, MotionWindow, StashItem, StoreScope } from "@stash/schema";
import { positionSite, type SiteFacts } from "@/maker/site/position";
import type { SiteFrameView } from "@stash/schema";
import {
  MakeStore,
  getLibrary,
  getStore as scopedStore,
  getIdentityStore,
  liveAgentRun,
  dataHome,
  resolveAuthorizedStoreMedia,
  resolveMediaPath,
  workspaceMediaPath,
  type Store,
} from "@stash/data";
/**
 * view_items on the server (owner: Agent-A): an item (or part) to a small JPEG the model can look at.
 * The file comes from resolveItemImage, the same rule as generation sources (library or store media only, no
 * traversal, remote refs refused). It is downscaled to VIEW_MAX_SIDE px with macOS `sips` (execFile, fixed argv, no
 * shell, temp folder, timeout). sharp is not a dependency of apps/web, so it is not used. Caps: VIEW_MAX_ITEMS per
 * call, VIEW_MAX_BYTES per call, VIEW_MAX_CALLS per run (view_items and view_frame together). AVIF is read here too
 * (sips writes a JPEG), not as a generation source.
 * view_frame: a frame of the run's own canvas rendered by the export path (export page + headless Chromium, scripts
 * off) as a JPEG of at most VIEW_MAX_SIDE px. For a site written this run the sandboxed preview runs its pinned
 * scripts and has SITE_REVIEW_VIEWS extra calls. No content or media is written (reading the frame mints the usual
 * short-lived canvas peer grant). Work is bounded before the render (children, local media bytes) and by a per-call
 * deadline and tighter render limits; a frame that cannot be rendered is skipped with a reason the model must repeat.
 */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveFfmpeg } from "@stash/maker/clip";
import { ExportBusyError, ExportLimitError, ExportUnavailableError, renderPage } from "@stash/maker/export";
import { findItem } from "@/library/server/catalog";
import { posterLookup, readFrame, type FrameSnapshot } from "@/library/server/export/frame-source";
import { frameMotionPageUrl, sheetLayout } from "@/library/server/export/frame-motion-html";
import { framePageUrl } from "@/library/server/export/make-export";
import { holdSnapshot, SnapshotLimitError, withHeld } from "@/maker/motion/server/snapshots";
import { isSitePageView } from "@stash/doc";
import { siteReviews } from "@/maker/site/review";
import { SITE_REVIEW_VIEWS, EXPORT_LIMITS, MOTION_DEFAULTS, UPLOAD_MAX_BYTES } from "@stash/schema";
import {isRequestScopeError, RequestScopeError} from "@/lib/auth/errors";
import { AgentHttpError } from "./errors";
import { IMAGE_MIN_SIDE, inspectImage } from "./providers/types";
import { VIEW_IMAGE_MIMES, resolveItemImage, resolveVideoMedia } from "./sources";
import type { LiveRun } from "./state";

export const VIEW_MAX_ITEMS = 6;
export const VIEW_MAX_SIDE = 1024;
export const VIEW_MAX_BYTES = 1_500_000;
export const VIEW_MAX_CALLS = 8;
export const VIEW_MAX_FRAMES = 3;
const SIPS = "/usr/bin/sips";
const SIPS_TIMEOUT_MS = 15_000;
/** Source files larger than this are skipped before sips decodes them. */
export const VIEW_MAX_INPUT_BYTES = 60 * 1024 * 1024;

export interface ViewedImage {
  itemId: string;
  part: string | null;
  title: string;
  motion?: MotionEvidence;
  width: number;
  height: number;
  mimeType: "image/jpeg";
  data: string;
}

export interface ViewResult {
  images: ViewedImage[];
  skipped: { itemId: string; part: string | null; reason: string }[];
}

/** Downscale one local image to a JPEG of at most VIEW_MAX_SIDE px on the long side. */
export async function downscale(file: string, signal?: AbortSignal): Promise<Uint8Array> {
  if (process.platform !== "darwin") throw new AgentHttpError(501, "no image downscaler on this machine (sips is macOS only)");
  if ((await stat(file)).size > VIEW_MAX_INPUT_BYTES) throw new AgentHttpError(413, "the image file is too large to view");
  signal?.throwIfAborted();
  const dir = await mkdtemp(join(tmpdir(), "stash-view-"));
  const out = join(dir, "view.jpg");
  try {
    await new Promise<void>((resolve, reject) => {
      execFile(
        SIPS,
        ["-Z", String(VIEW_MAX_SIDE), "-s", "format", "jpeg", "-s", "formatOptions", "75", file, "--out", out],
        { timeout: SIPS_TIMEOUT_MS, killSignal: "SIGKILL", signal, env: { PATH: "/usr/bin:/bin" } as unknown as NodeJS.ProcessEnv, maxBuffer: 64 * 1024 },
        (err) => (err ? reject(err) : resolve()),
      );
    });
    // Checked before it is read into memory: a result past the per-call cap is never buffered.
    if ((await stat(out)).size > VIEW_MAX_BYTES) throw new AgentHttpError(413, "the downscaled image is over the byte cap");
    return new Uint8Array(await readFile(out));
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

const reasonOf = (e: unknown) => (e instanceof AgentHttpError ? e.message : "the image could not be read");

export { VIEW_VIDEO_MAX_PIXELS, VIEW_VIDEO_FORMAT_WHITELIST } from "./motion-samples";
import { sampleMotion, VIEW_VIDEO_MAX_PIXELS, VIEW_VIDEO_FORMAT_WHITELIST, type MotionEvidence } from "./motion-samples";

/** Fixed ffmpeg argv for extracting one scaled still JPEG frame from a verified local video. */
export function videoFrameArgs(inputFile: string, outputFile: string): string[] {
  return [
    "-v",
    "error",
    "-max_pixels",
    String(VIEW_VIDEO_MAX_PIXELS),
    "-protocol_whitelist",
    "file",
    "-format_whitelist",
    VIEW_VIDEO_FORMAT_WHITELIST,
    "-i",
    `file:${inputFile}`,
    "-frames:v",
    "1",
    "-vf",
    `scale=min(${VIEW_MAX_SIDE}\\,iw):min(${VIEW_MAX_SIDE}\\,ih):force_original_aspect_ratio=decrease`,
    "-q:v",
    "4",
    "-y",
    `file:${outputFile}`,
  ];
}

function resolveLocalViewRef(ref: MediaRef | null | undefined, store: Store): string | null {
  if (!ref || ref.root === "remote") return null;
  try {
    const resolved = ref.root === "library" ? resolveMediaPath(dataHome(), ref.path) : resolveAuthorizedStoreMedia(store, ref.path);
    return VIEW_IMAGE_MIMES.has(resolved.mime) ? resolved.path : null;
  } catch {
    return null;
  }
}

/**
 * Private view_items-only image fallbacks that do not alter generation/remix sources or library covers:
 * - remote-only library rows with a local `poster` on disk in library.json (e.g. rebrand-* motion stills)
 * - gif items with local poster/media, video/motion items with local payload.poster, or gif/remote assets[n] parts.
 */
function viewFallbackImage(item: StashItem, part: string | null, store: Store): string | null {
  if (part) {
    const m = /^assets\[(\d+)\]$/.exec(part);
    if (!m) return null;
    const a = item.assets[Number(m[1])];
    if (!a) return null;
    if (a.kind === "gif") return resolveLocalViewRef(a.poster, store) ?? resolveLocalViewRef(a.media, store);
    if (a.kind === "image" && a.media.root === "remote") return resolveLocalViewRef(a.poster, store);
    return null;
  }
  if (item.provenance.origin === "library") {
    try {
      const poster = getLibrary().row(item.id)?.poster;
      if (poster) {
        const hit = resolveLocalViewRef({ root: "library", path: poster }, store);
        if (hit) return hit;
      }
    } catch {
      // Data home unavailable or row missing: fall through.
    }
  }
  const payload = item.payload as { media?: MediaRef | null; poster?: MediaRef | null };
  if (item.kind === "gif") {
    return resolveLocalViewRef(payload.poster, store) ?? resolveLocalViewRef(payload.media, store);
  }
  if (item.kind === "video" || item.kind === "motion") {
    return resolveLocalViewRef(payload.poster, store);
  }
  return null;
}

/** Grab one scaled still JPEG frame from a local video using ffmpeg when no usable poster exists. Null when unavailable or undecodable. */
async function grabVideoFrame(file: string, signal?: AbortSignal): Promise<{ dir: string; framePath: string } | null> {
  const tools = resolveFfmpeg();
  if (!tools) return null;
  if ((await stat(file)).size > UPLOAD_MAX_BYTES) throw new AgentHttpError(413, "the video file is too large to extract a frame");
  signal?.throwIfAborted();
  const dir = await mkdtemp(join(tmpdir(), "stash-view-video-"));
  const framePath = join(dir, "frame.jpg");
  try {
    await new Promise<void>((resolve, reject) => {
      execFile(
        tools.ffmpeg,
        videoFrameArgs(file, framePath),
        { timeout: SIPS_TIMEOUT_MS, killSignal: "SIGKILL", signal, env: { PATH: "/usr/bin:/bin" } as unknown as NodeJS.ProcessEnv, maxBuffer: 64 * 1024 },
        (err) => (err ? reject(err) : resolve()),
      );
    });
    const sz = (await stat(framePath)).size;
    if (sz <= 0 || sz > VIEW_MAX_BYTES) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      return null;
    }
    return { dir, framePath };
  } catch (e) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    if (signal?.aborted) throw e;
    return null;
  }
}

/** Count the call against the run, then resolve and downscale each item in order, inside the byte cap. */
export async function viewItems(storeScope: StoreScope,
  run: LiveRun,
  items: readonly { itemId: string; part?: string | null; motion?: MotionWindow }[],
  shrink: (file: string, signal?: AbortSignal) => Promise<Uint8Array> = downscale,
  signal?: AbortSignal,
): Promise<ViewResult> {
  const authority=()=>process.env.STASH_AUTH_MODE!=="google"||!!liveAgentRun(getIdentityStore(),run.runId);
  if(!authority())throw new RequestScopeError(403);
  // A run whose model has no vision never gets view_items; this is checked here too, not only by the CLI.
  if (run.tools && !run.tools.has("view_items")) throw new AgentHttpError(403, "this run has no view_items tool");
  countView(run);
  const out: ViewResult = { images: [], skipped: [] };
  let bytes = 0;
  const store = scopedStore(storeScope);
  const deadline = AbortSignal.timeout(40_000);
  const stop = AbortSignal.any([deadline, ...(signal ? [signal] : []), ...(run.ended ? [run.ended.signal] : [])]);
  for (const it of items.slice(0, VIEW_MAX_ITEMS)) {
    if(!authority())throw new RequestScopeError(403);
    if (signal?.aborted || run.closed) throw new AgentHttpError(409, "the run has ended");
    const part = it.part ?? null;
    const skip = (reason: string) => out.skipped.push({ itemId: it.itemId, part, reason });
    if (deadline.aborted) {
      skip("this view ran out of time. Retry in another call");
      continue;
    }
    const item = findItem(it.itemId, store);
    if (!item) {
      skip("item not found");
      continue;
    }
    let tempDir: string | null = null;
    try {
      const video = resolveVideoMedia(item, part, store);
      const sampled = video?.kind === "local" ? await sampleMotion(video.file, it.motion, stop).catch(() => null) : null;
      if (stop.aborted || run.closed) throw new AgentHttpError(409, "the run has ended");
      let jpeg: Uint8Array;
      let motion: MotionEvidence | undefined;
      if (sampled) {
        ({ jpeg, motion } = sampled);
      } else if (it.motion) {
        skip(video?.kind === "local"
          ? "sampling this window failed or returned no frames. Retry a shorter window inside the clip"
          : "this window has no accessible local source. Motion was not inspected");
        continue;
      } else {
        if (video || (!part && ["video", "motion", "gif"].includes(item.kind)))
          motion = {
            kind: "still",
            reason: video?.kind === "local"
              ? "motion sampling failed or found only one frame (size, time or decode limit). Only a still was returned. Try a shorter motion window"
              : video?.kind === "remote"
                ? "remote motion was not fetched. Only the local still was returned"
                : "the local motion source could not be resolved. Only a still was returned",
          };
        let imageFile: string;
        try {
          imageFile = resolveItemImage(item, part, store, VIEW_IMAGE_MIMES).file;
        } catch (e) {
          if (!(e instanceof AgentHttpError && (e.code === "source_not_image" || e.code === "source_not_found"))) throw e;
          const fallback = viewFallbackImage(item, part, store);
          if (fallback) {
            imageFile = fallback;
          } else {
            if (!video) throw e;
            if (video.kind === "remote") {
              skip(`video ${item.id} has no local poster and remote videos cannot be fetched`);
              continue;
            }
            const grabbed = await grabVideoFrame(video.file, stop);
            if (!grabbed) {
              skip(`video ${item.id} has no stored poster and a still frame could not be extracted`);
              continue;
            }
            tempDir = grabbed.dir;
            imageFile = grabbed.framePath;
          }
        }
        jpeg = await shrink(imageFile, stop);
      }
      if (stop.aborted || run.closed) throw new AgentHttpError(409, "the run has ended");
      if(!authority())throw new RequestScopeError(403);
      const info = inspectImage(jpeg);
      // The label says JPEG, so it must be one, inside the side cap.
      if (!info || info.mime !== "image/jpeg" || Math.max(info.width, info.height) > VIEW_MAX_SIDE) {
        skip("the downscaled image is not valid");
        continue;
      }
      if (bytes + jpeg.byteLength > VIEW_MAX_BYTES) {
        skip("the byte cap for one call is reached; view it in another call");
        continue;
      }
      bytes += jpeg.byteLength;
      out.images.push({ itemId: item.id, part, title: item.title, ...(motion ? { motion } : {}), width: info.width, height: info.height, mimeType: "image/jpeg", data: Buffer.from(jpeg).toString("base64") });
    } catch (e) {
      if (isRequestScopeError(e) || e instanceof AgentHttpError && e.status === 501) throw e;
      if (signal?.aborted || run.ended?.signal.aborted || run.closed) throw new AgentHttpError(409, "the run has ended");
      if (!authority()) throw new RequestScopeError(403);
      skip(deadline.aborted ? "this view ran out of time. Retry in another call" : reasonOf(e));
    } finally {
      if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  return out;
}

function countView(run: LiveRun) {
  if ((run.views ?? 0) >= VIEW_MAX_CALLS) throw new AgentHttpError(429, `this run may view images at most ${VIEW_MAX_CALLS} times`);
  run.views = (run.views ?? 0) + 1;
}

export interface ViewedFrame {
  site?: SiteFacts;
  frameTimesMs?: number[];
  frameId: string;
  name: string;
  width: number;
  height: number;
  mimeType: "image/jpeg";
  data: string;
}

export interface FrameViewResult {
  images: ViewedFrame[];
  skipped: { frameId: string; reason: string }[];
}

export interface FrameViewDeps {
  read?: (canvasId: string, frameId: string) => Promise<FrameSnapshot | null>;
  render?: typeof renderPage;
  /** Bytes of the local media files a frame's layers load (distinct files; a missing file counts 0). */
  mediaBytes?: (run: LiveRun, snap: FrameSnapshot) => number;
}

/** Children a frame may have for view_frame (the schema allows 400). */
export const VIEW_FRAME_MAX_CHILDREN = 200;
/** Local media one frame render may load, summed over distinct files (a video with a poster counts its poster, as the page loads it). */
export const VIEW_FRAME_MAX_MEDIA_BYTES = 150 * 1024 * 1024;
/** Whole view_frame call, all frames. */
export const VIEW_FRAME_CALL_MS = 40_000;
/** Render limits for a chat read: shorter than a user export, and a small output (the JPEG is at most 1024 px). */
export const VIEW_FRAME_LIMITS = { ...EXPORT_LIMITS, timeoutMs: 20_000, loadTimeoutMs: 12_000, maxBytes: 8 * 1024 * 1024 };

const NOT_SEEN = "you did not see it";
/** Site reasons stay within the 200 characters view_frame passes on (SKIP_REASON_MAX). */
const SITE_PREVIEW = `a live preview this renderer cannot draw, so ${NOT_SEEN}.`;
const SITE_READ = "only if Devin selected the site frame or you built it; else ask him to select it";

/** Sum the sizes of the distinct local files the frame page loads for its layers (frame-html.ts: a video with a poster shows the poster). */
export function frameMediaBytes(run: LiveRun, snap: FrameSnapshot, posterOf = posterLookup(run.storeScope)): number {
  const files = new Set<string>();
  let total = 0;
  for (const n of snap.children) {
    if (n.type !== "layer") continue;
    let media: MediaRef = n.media;
    if (n.mediaKind === "video") {
      try {
        media = posterOf(n) ?? n.media;
      } catch {
        // No readable item: the page loads the video itself.
      }
    }
    if (media.root === "remote") continue;
    const key = `${media.root}:${media.path}`;
    if (files.has(key)) continue;
    files.add(key);
    try {
      const root = media.root === "library" ? dataHome() : workspaceMediaPath(run.storeScope);
      total += resolveMediaPath(root, media.path).size;
    } catch {
      // A missing or refused file loads nothing.
    }
  }
  return total;
}

/** Why a site frame cannot be drawn by the frame export page, or null when its layers can be (make-export.ts rule). */
function siteSkip(snap: FrameSnapshot): string | null {
  if (snap.frame.makeType !== "site") return null;
  if (isSitePageView(snap.frame)) return `a site page view: ${SITE_PREVIEW} read_site gives text, not a picture, ${SITE_READ}`;
  // A built site shows its live pages, which this renderer does not draw; its source layers are not the site (Sol verify W-new).
  if (snap.frame.makeId) return `a built site: ${SITE_PREVIEW} read_site gives text, not a picture, ${SITE_READ}`;
  if (snap.children.length) return null;
  return "an empty site frame: nothing is built or placed in it yet";
}

/**
 * Spec 2A/2B: a built site of this canvas, whoever made it, at its current rev, for a run that may read peers' sites
 * (a design loop seat, a Connect pairing with Images on). Read only: the same exact binding the grant branch checks.
 */
function canvasSiteRead(run: LiveRun, snap: FrameSnapshot, canvasId: string): { makeId: string; rev: number } | undefined {
  const f = snap.frame;
  if (f.makeType !== "site" || isSitePageView(f) || typeof f.makeId !== "string" || !f.makeId) return undefined;
  const make = new MakeStore(scopedStore(run.storeScope)).get(f.makeId);
  if (!make || make.canvasId !== canvasId || make.frameId !== f.id || make.makeType !== "site" || make.rev < 1) return undefined;
  return { makeId: make.id, rev: make.rev };
}

/** Render frames of the run's canvas (never a canvas named by the caller) to JPEGs, inside the view caps. */
export async function viewFrames(
  run: LiveRun,
  frameIds: readonly string[],
  origin: string,
  deps: FrameViewDeps = {},
  signal?: AbortSignal,
  timesMs?: number[],
  siteView?: SiteFrameView,
): Promise<FrameViewResult> {
  if (process.env.STASH_AUTH_MODE === "google") throw new RequestScopeError(403);
  if (!run.tools?.has("view_frame")) throw new AgentHttpError(403, "this run has no view_frame tool");
  const canvasId = run.scope.startsWith("canvas:") ? run.scope.slice("canvas:".length) : null;
  if (!canvasId) throw new AgentHttpError(403, "view_frame works only in a canvas chat");
  if (timesMs && frameIds.length !== 1) throw new AgentHttpError(400, "give exactly one frameId when sampling motion");
  const reviews = siteReviews(run);
  const review = !timesMs && frameIds.length === 1 ? reviews.frames.get(frameIds[0]!) : undefined;
  if (siteView && !review) throw new AgentHttpError(400, "site requires one built site written this run without timesMs");
  // Reserve before the first await. Never fall back to rendering layers on a site grant.
  if (review && (run.views ?? 0) >= VIEW_MAX_CALLS && reviews.used < SITE_REVIEW_VIEWS) reviews.used++;
  else countView(run);
  const deadline = AbortSignal.timeout(VIEW_FRAME_CALL_MS);
  const stop = AbortSignal.any([deadline, ...(signal ? [signal] : []), ...(run.ended ? [run.ended.signal] : [])]);
  const ended = () => {
    if (signal?.aborted || run.closed) throw new AgentHttpError(409, "the run has ended");
  };
  const out: FrameViewResult = { images: [], skipped: [] };
  let bytes = 0;
  for (const frameId of [...new Set(frameIds)].slice(0, VIEW_MAX_FRAMES)) {
    ended();
    const skip = (reason: string) => out.skipped.push({ frameId, reason });
    if (deadline.aborted) {
      skip(`this call ran out of time before this frame, so ${NOT_SEEN}; view it in another call`);
      continue;
    }
    let snap: FrameSnapshot | null;
    try {
      snap = await (deps.read ?? readFrame)(canvasId, frameId);
    } catch {
      ended();
      skip(`the canvas could not be read for this frame, so ${NOT_SEEN}`);
      continue;
    }
    ended();
    if (!snap) {
      skip("frame not found on this canvas");
      continue;
    }
    let preview: string | undefined;
    const read = review ? undefined : run.siteReads?.get(frameId) ?? (run.canvasSiteReads ? canvasSiteRead(run, snap, canvasId) : undefined);
    if (read && !timesMs) {
      // A site the user selected or this chat built earlier (Spec 1D): the same exact binding, at the rev of run start.
      const make = new MakeStore(scopedStore(run.storeScope)).get(read.makeId);
      if (snap.frame.id !== frameId || snap.frame.makeType !== "site" || isSitePageView(snap.frame) ||
          snap.frame.makeId !== read.makeId || make?.canvasId !== canvasId || make.frameId !== frameId ||
          make.makeType !== "site" || make.rev !== read.rev) {
        skip("the site changed since this turn started, so " + NOT_SEEN);
        continue;
      }
      preview = `${origin}/makes/site/${read.makeId}/${read.rev}/index.html`;
    }
    if (review) {
      const make = new MakeStore(scopedStore(run.storeScope)).get(review.makeId);
      if (snap.frame.id !== frameId || snap.frame.makeType !== "site" || isSitePageView(snap.frame) ||
          snap.frame.makeId !== review.makeId || make?.canvasId !== canvasId || make.frameId !== frameId ||
          make.makeType !== "site" || make.rev !== review.rev) {
        skip("the site changed since this run wrote it, so " + NOT_SEEN);
        continue;
      }
      preview = `${origin}/makes/site/${review.makeId}/${review.rev}/index.html`;
    }
    const site = preview ? null : siteSkip(snap);
    if (site) {
      skip(site);
      continue;
    }
    if (!preview && snap.children.length > VIEW_FRAME_MAX_CHILDREN) {
      skip(`it has ${snap.children.length} layers, more than ${VIEW_FRAME_MAX_CHILDREN} this view renders, so ${NOT_SEEN}`);
      continue;
    }
    if (!preview && (deps.mediaBytes ?? frameMediaBytes)(run, snap) > VIEW_FRAME_MAX_MEDIA_BYTES) {
      skip(`its media files are larger than this view loads (${VIEW_FRAME_MAX_MEDIA_BYTES / 1024 / 1024} MB), so ${NOT_SEEN}`);
      continue;
    }
    if (timesMs) {
      if (snap.frame.makeType !== "motion") {
        skip("timesMs needs a motion frame");
        continue;
      }
      const end = snap.frame.durationS ?? MOTION_DEFAULTS.durationS;
      if (timesMs.some((ms) => ms / 1000 >= end)) {
        skip(`timesMs must be before the frame ends at ${end} s`);
        continue;
      }
    }
    const sheet = timesMs ? sheetLayout(snap.frame, timesMs.length) : null;
    if (sheet && Math.min(sheet.tile.width, sheet.tile.height) < IMAGE_MIN_SIDE) {
      skip("motion tiles would be too small to see");
      continue;
    }
    const width = siteView?.width ?? sheet?.width ?? Math.round(snap.frame.width);
    const height = sheet?.height ?? Math.round(snap.frame.height);
    const scale = Math.min(1, VIEW_MAX_SIDE / Math.max(width, height));
    let facts: SiteFacts | undefined;
    let jpeg: Uint8Array;
    try {
      const render = (url: string) => (deps.render ?? renderPage)(
        {
          url, width, height, format: "jpg", scale, quality: 70,
          // Only the sandboxed, hash-pinned preview needs scripts to show its initial scroll state.
          javaScript: !!preview,
          ...(preview && siteView ? { positionSite: async (page: import("@stash/maker/export").PageLike) => {
            facts = await positionSite(page, siteView);
          }} : {}),
          settleVideo: !!sheet && snap.children.some((n) => n.type === "layer" && n.mediaKind === "video"),
        },
        { signal: stop, limits: VIEW_FRAME_LIMITS },
      );
      if (preview) {
        jpeg = new Uint8Array((await render(preview)).bytes);
      } else {
        const token = holdSnapshot(canvasId, frameId, snap);
        const result = await withHeld(token, () =>
          render(timesMs ? frameMotionPageUrl(origin, canvasId, frameId, timesMs, token) : framePageUrl(origin, canvasId, frameId, undefined, token)),
        );
        jpeg = new Uint8Array(result.bytes);
      }
    } catch (e) {
      ended();
      if (e instanceof ExportUnavailableError) throw new AgentHttpError(503, "no headless browser on this machine to render frames");
      if (e instanceof ExportBusyError || e instanceof SnapshotLimitError) skip(`the renderer is busy, so ${NOT_SEEN}; try again in a moment`);
      else if (deadline.aborted) skip(`the render ran out of time, so ${NOT_SEEN}`);
      else if (e instanceof ExportLimitError) skip(`it could not be rendered (${e.message.slice(0, 120)}), so ${NOT_SEEN}`);
      else skip(`it could not be rendered, so ${NOT_SEEN}`);
      continue;
    }
    ended();
    const info = inspectImage(jpeg);
    if (!info || info.mime !== "image/jpeg" || Math.max(info.width, info.height) > VIEW_MAX_SIDE + 1) {
      skip(`the render came back empty or invalid, so ${NOT_SEEN}`);
      continue;
    }
    if (bytes + jpeg.byteLength > VIEW_MAX_BYTES) {
      skip(`the byte cap for one call is reached, so ${NOT_SEEN}; view it in another call`);
      continue;
    }
    bytes += jpeg.byteLength;
    out.images.push({ frameId, ...(facts ? { site: facts } : {}), ...(timesMs ? { frameTimesMs: timesMs } : {}), name: snap.frame.name, width: info.width, height: info.height, mimeType: "image/jpeg", data: Buffer.from(jpeg).toString("base64") });
  }
  return out;
}
