import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dataHome, getIdentityStore, getLibrary, getStore as scopedStore, liveAgentRun, MakeStore, resolveAuthorizedStoreMedia, resolveMediaPath, workspaceMediaPath, type Store } from "@stash/data";
import { isSitePageView } from "@stash/doc";
import { resolveFfmpeg } from "@stash/maker/clip";
import { ExportBusyError, ExportLimitError, ExportUnavailableError, renderPage } from "@stash/maker/export";
import { EXPORT_LIMITS, MOTION_DEFAULTS, SITE_REVIEW_VIEWS, UPLOAD_MAX_BYTES, type MediaRef, type MotionWindow, type SiteFrameView, type StashItem, type StoreScope } from "@stash/schema";
import { isRequestScopeError, RequestScopeError } from "@/lib/auth/errors";
import { findItem } from "@/library/server/catalog";
import { frameMotionPageUrl, sheetLayout } from "@/library/server/export/frame-motion-html";
import { posterLookup, readFrame, type FrameSnapshot } from "@/library/server/export/frame-source";
import { framePageUrl } from "@/library/server/export/make-export";
import { holdSnapshot, SnapshotLimitError, withHeld } from "@/maker/motion/server/snapshots";
import { positionSite, type SiteFacts } from "@/maker/site/position";
import { siteReviews } from "@/maker/site/review";
import { AgentHttpError } from "./errors";
import { sampleMotion, VIEW_VIDEO_FORMAT_WHITELIST, VIEW_VIDEO_MAX_PIXELS, type MotionEvidence } from "./motion-samples";
import { IMAGE_MIN_SIDE, inspectImage } from "./providers/types";
import { resolveItemImage, resolveVideoMedia, VIEW_IMAGE_MIMES } from "./sources";
import type { LiveRun } from "./state";

export { VIEW_VIDEO_FORMAT_WHITELIST, VIEW_VIDEO_MAX_PIXELS };

export const VIEW_MAX_ITEMS = 6;
export const VIEW_MAX_SIDE = 1024;
export const VIEW_MAX_BYTES = 1_500_000;
export const VIEW_MAX_CALLS = 8;
export const VIEW_MAX_FRAMES = 3;
export const VIEW_MAX_INPUT_BYTES = 60 * 1024 * 1024;
export const VIEW_FRAME_MAX_CHILDREN = 200;
export const VIEW_FRAME_MAX_MEDIA_BYTES = 150 * 1024 * 1024;
export const VIEW_FRAME_CALL_MS = 40_000;
export const VIEW_FRAME_LIMITS = { ...EXPORT_LIMITS, timeoutMs: 20_000, loadTimeoutMs: 12_000, maxBytes: 8 * 1024 * 1024 };

const SIPS = "/usr/bin/sips";
const SIPS_TIMEOUT_MS = 15_000;
const NOT_SEEN = "you did not see it";
const SITE_PREVIEW = `a live preview this renderer cannot draw, so ${NOT_SEEN}.`;
const SITE_READ = "only if user selected the site frame or you built it; else ask him to select it";

export interface ViewedImage {
  itemId: string; part: string | null; title: string; motion?: MotionEvidence;
  width: number; height: number; mimeType: "image/jpeg"; data: string;
}
export interface ViewResult { images: ViewedImage[]; skipped: { itemId: string; part: string | null; reason: string }[]; }
export interface ViewedFrame {
  site?: SiteFacts; frameTimesMs?: number[]; frameId: string; name: string;
  width: number; height: number; mimeType: "image/jpeg"; data: string;
}
export interface FrameViewResult { images: ViewedFrame[]; skipped: { frameId: string; reason: string }[]; }
export interface FrameViewDeps {
  read?: (canvasId: string, frameId: string) => Promise<FrameSnapshot | null>;
  render?: typeof renderPage;
  mediaBytes?: (run: LiveRun, snap: FrameSnapshot) => number;
}

const execTool = (bin: string, args: string[], signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  execFile(bin, args, { timeout: SIPS_TIMEOUT_MS, killSignal: "SIGKILL", signal, env: { PATH: "/usr/bin:/bin" } as unknown as NodeJS.ProcessEnv, maxBuffer: 64 * 1024 }, (err) => (err ? reject(err) : resolve()));
});

export async function downscale(file: string, signal?: AbortSignal): Promise<Uint8Array> {
  if (process.platform !== "darwin") throw new AgentHttpError(501, "no image downscaler on this machine (sips is macOS only)");
  if ((await stat(file)).size > VIEW_MAX_INPUT_BYTES) throw new AgentHttpError(413, "the image file is too large to view");
  signal?.throwIfAborted();
  const dir = await mkdtemp(join(tmpdir(), "stash-view-")), out = join(dir, "view.jpg");
  try {
    await execTool(SIPS, ["-Z", String(VIEW_MAX_SIDE), "-s", "format", "jpeg", "-s", "formatOptions", "75", file, "--out", out], signal);
    if ((await stat(out)).size > VIEW_MAX_BYTES) throw new AgentHttpError(413, "the downscaled image is over the byte cap");
    return new Uint8Array(await readFile(out));
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export const videoFrameArgs = (inputFile: string, outputFile: string): string[] => [
  "-v", "error", "-max_pixels", String(VIEW_VIDEO_MAX_PIXELS), "-protocol_whitelist", "file",
  "-format_whitelist", VIEW_VIDEO_FORMAT_WHITELIST, "-i", `file:${inputFile}`, "-frames:v", "1",
  "-vf", `scale=min(${VIEW_MAX_SIDE}\\,iw):min(${VIEW_MAX_SIDE}\\,ih):force_original_aspect_ratio=decrease`,
  "-q:v", "4", "-y", `file:${outputFile}`,
];

function resolveLocalViewRef(ref: MediaRef | null | undefined, store: Store): string | null {
  if (!ref || ref.root === "remote") return null;
  try {
    const resolved = ref.root === "library" ? resolveMediaPath(dataHome(), ref.path) : resolveAuthorizedStoreMedia(store, ref.path);
    return VIEW_IMAGE_MIMES.has(resolved.mime) ? resolved.path : null;
  } catch { return null; }
}

function viewFallbackImage(item: StashItem, part: string | null, store: Store): string | null {
  if (part) {
    const m = /^assets\[(\d+)\]$/.exec(part), a = m ? item.assets[Number(m[1])] : undefined;
    if (!a) return null;
    if (a.kind === "gif") return resolveLocalViewRef(a.poster, store) ?? resolveLocalViewRef(a.media, store);
    return a.kind === "image" && a.media.root === "remote" ? resolveLocalViewRef(a.poster, store) : null;
  }
  if (item.provenance.origin === "library") {
    try {
      const poster = getLibrary().row(item.id)?.poster;
      const hit = poster ? resolveLocalViewRef({ root: "library", path: poster }, store) : null;
      if (hit) return hit;
    } catch { /* data home unavailable */ }
  }
  const payload = item.payload as { media?: MediaRef | null; poster?: MediaRef | null };
  if (item.kind === "gif") return resolveLocalViewRef(payload.poster, store) ?? resolveLocalViewRef(payload.media, store);
  return item.kind === "video" || item.kind === "motion" ? resolveLocalViewRef(payload.poster, store) : null;
}

async function grabVideoFrame(file: string, signal?: AbortSignal): Promise<{ dir: string; framePath: string } | null> {
  const tools = resolveFfmpeg();
  if (!tools) return null;
  if ((await stat(file)).size > UPLOAD_MAX_BYTES) throw new AgentHttpError(413, "the video file is too large to extract a frame");
  signal?.throwIfAborted();
  const dir = await mkdtemp(join(tmpdir(), "stash-view-video-")), framePath = join(dir, "frame.jpg");
  try {
    await execTool(tools.ffmpeg, videoFrameArgs(file, framePath), signal);
    const sz = (await stat(framePath)).size;
    if (sz <= 0 || sz > VIEW_MAX_BYTES) { await rm(dir, { recursive: true, force: true }).catch(() => undefined); return null; }
    return { dir, framePath };
  } catch (e) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    if (signal?.aborted) throw e;
    return null;
  }
}

function countView(run: LiveRun) {
  if ((run.views ?? 0) >= VIEW_MAX_CALLS) throw new AgentHttpError(429, `this run may view images at most ${VIEW_MAX_CALLS} times`);
  run.views = (run.views ?? 0) + 1;
}

export async function viewItems(
  storeScope: StoreScope, run: LiveRun,
  items: readonly { itemId: string; part?: string | null; motion?: MotionWindow }[],
  shrink: (file: string, signal?: AbortSignal) => Promise<Uint8Array> = downscale,
  signal?: AbortSignal,
): Promise<ViewResult> {
  const authority = () => process.env.STASH_AUTH_MODE !== "google" || !!liveAgentRun(getIdentityStore(), run.runId);
  if (!authority()) throw new RequestScopeError(403);
  if (run.tools && !run.tools.has("view_items")) throw new AgentHttpError(403, "this run has no view_items tool");
  countView(run);
  const out: ViewResult = { images: [], skipped: [] };
  let bytes = 0;
  const store = scopedStore(storeScope), deadline = AbortSignal.timeout(40_000);
  const stop = AbortSignal.any([deadline, ...(signal ? [signal] : []), ...(run.ended ? [run.ended.signal] : [])]);
  for (const it of items.slice(0, VIEW_MAX_ITEMS)) {
    if (!authority()) throw new RequestScopeError(403);
    if (signal?.aborted || run.closed) throw new AgentHttpError(409, "the run has ended");
    const part = it.part ?? null, skip = (reason: string) => out.skipped.push({ itemId: it.itemId, part, reason });
    if (deadline.aborted) { skip("this view ran out of time. Retry in another call"); continue; }
    const item = findItem(it.itemId, store);
    if (!item) { skip("item not found"); continue; }
    let tempDir: string | null = null;
    try {
      const video = resolveVideoMedia(item, part, store);
      const sampled = video?.kind === "local" ? await sampleMotion(video.file, it.motion, stop).catch(() => null) : null;
      if (stop.aborted || run.closed) throw new AgentHttpError(409, "the run has ended");
      let jpeg: Uint8Array, motion: MotionEvidence | undefined;
      if (sampled) {
        ({ jpeg, motion } = sampled);
      } else if (it.motion) {
        skip(video?.kind === "local" ? "sampling this window failed or returned no frames. Retry a shorter window inside the clip" : "this window has no accessible local source. Motion was not inspected");
        continue;
      } else {
        if (video || (!part && ["video", "motion", "gif"].includes(item.kind))) {
          motion = {
            kind: "still",
            reason: video?.kind === "local" ? "motion sampling failed or found only one frame (size, time or decode limit). Only a still was returned. Try a shorter motion window"
              : video?.kind === "remote" ? "remote motion was not fetched. Only the local still was returned"
              : "the local motion source could not be resolved. Only a still was returned",
          };
        }
        let imageFile: string;
        try {
          imageFile = resolveItemImage(item, part, store, VIEW_IMAGE_MIMES).file;
        } catch (e) {
          if (!(e instanceof AgentHttpError && (e.code === "source_not_image" || e.code === "source_not_found"))) throw e;
          const fallback = viewFallbackImage(item, part, store);
          if (fallback) imageFile = fallback;
          else {
            if (!video) throw e;
            if (video.kind === "remote") { skip(`video ${item.id} has no local poster and remote videos cannot be fetched`); continue; }
            const grabbed = await grabVideoFrame(video.file, stop);
            if (!grabbed) { skip(`video ${item.id} has no stored poster and a still frame could not be extracted`); continue; }
            tempDir = grabbed.dir;
            imageFile = grabbed.framePath;
          }
        }
        jpeg = await shrink(imageFile, stop);
      }
      if (stop.aborted || run.closed) throw new AgentHttpError(409, "the run has ended");
      if (!authority()) throw new RequestScopeError(403);
      const info = inspectImage(jpeg);
      if (!info || info.mime !== "image/jpeg" || Math.max(info.width, info.height) > VIEW_MAX_SIDE) { skip("the downscaled image is not valid"); continue; }
      if (bytes + jpeg.byteLength > VIEW_MAX_BYTES) { skip("the byte cap for one call is reached; view it in another call"); continue; }
      bytes += jpeg.byteLength;
      out.images.push({ itemId: item.id, part, title: item.title, ...(motion ? { motion } : {}), width: info.width, height: info.height, mimeType: "image/jpeg", data: Buffer.from(jpeg).toString("base64") });
    } catch (e) {
      if (isRequestScopeError(e) || (e instanceof AgentHttpError && e.status === 501)) throw e;
      if (signal?.aborted || run.ended?.signal.aborted || run.closed) throw new AgentHttpError(409, "the run has ended");
      if (!authority()) throw new RequestScopeError(403);
      skip(deadline.aborted ? "this view ran out of time. Retry in another call" : e instanceof AgentHttpError ? e.message : "the image could not be read");
    } finally {
      if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  return out;
}

export function frameMediaBytes(run: LiveRun, snap: FrameSnapshot, posterOf = posterLookup(run.storeScope)): number {
  const files = new Set<string>();
  let total = 0;
  for (const n of snap.children) {
    if (n.type !== "layer") continue;
    let media: MediaRef = n.media;
    if (n.mediaKind === "video") { try { media = posterOf(n) ?? n.media; } catch { /* load video */ } }
    if (media.root === "remote") continue;
    const key = `${media.root}:${media.path}`;
    if (files.has(key)) continue;
    files.add(key);
    try { total += resolveMediaPath(media.root === "library" ? dataHome() : workspaceMediaPath(run.storeScope), media.path).size; } catch { /* missing file */ }
  }
  return total;
}

function siteSkip(snap: FrameSnapshot): string | null {
  if (snap.frame.makeType !== "site") return null;
  if (isSitePageView(snap.frame)) return `a site page view: ${SITE_PREVIEW} read_site gives text, not a picture, ${SITE_READ}`;
  if (snap.frame.makeId) return `a built site: ${SITE_PREVIEW} read_site gives text, not a picture, ${SITE_READ}`;
  return snap.children.length ? null : "an empty site frame: nothing is built or placed in it yet";
}

function canvasSiteRead(run: LiveRun, snap: FrameSnapshot, canvasId: string): { makeId: string; rev: number } | undefined {
  const f = snap.frame;
  if (f.makeType !== "site" || isSitePageView(f) || typeof f.makeId !== "string" || !f.makeId) return undefined;
  const make = new MakeStore(scopedStore(run.storeScope)).get(f.makeId);
  return make && make.canvasId === canvasId && make.frameId === f.id && make.makeType === "site" && make.rev >= 1 ? { makeId: make.id, rev: make.rev } : undefined;
}

function siteBindingMatches(run: LiveRun, snap: FrameSnapshot, canvasId: string, frameId: string, b: { makeId: string; rev: number }): boolean {
  const make = new MakeStore(scopedStore(run.storeScope)).get(b.makeId);
  return snap.frame.id === frameId && snap.frame.makeType === "site" && !isSitePageView(snap.frame) &&
    snap.frame.makeId === b.makeId && make?.canvasId === canvasId && make.frameId === frameId && make.makeType === "site" && make.rev === b.rev;
}

export async function viewFrames(
  run: LiveRun, frameIds: readonly string[], origin: string, deps: FrameViewDeps = {},
  signal?: AbortSignal, timesMs?: number[], siteView?: SiteFrameView,
): Promise<FrameViewResult> {
  if (process.env.STASH_AUTH_MODE === "google") throw new RequestScopeError(403);
  if (!run.tools?.has("view_frame")) throw new AgentHttpError(403, "this run has no view_frame tool");
  const canvasId = run.scope.startsWith("canvas:") ? run.scope.slice("canvas:".length) : null;
  if (!canvasId) throw new AgentHttpError(403, "view_frame works only in a canvas chat");
  if (timesMs && frameIds.length !== 1) throw new AgentHttpError(400, "give exactly one frameId when sampling motion");
  const reviews = siteReviews(run);
  const review = !timesMs && frameIds.length === 1 ? reviews.frames.get(frameIds[0]!) : undefined;
  if (siteView && !review) throw new AgentHttpError(400, "site requires one built site written this run without timesMs");
  if (review && (run.views ?? 0) >= VIEW_MAX_CALLS && reviews.used < SITE_REVIEW_VIEWS) reviews.used++;
  else countView(run);
  const deadline = AbortSignal.timeout(VIEW_FRAME_CALL_MS);
  const stop = AbortSignal.any([deadline, ...(signal ? [signal] : []), ...(run.ended ? [run.ended.signal] : [])]);
  const ended = () => { if (signal?.aborted || run.closed) throw new AgentHttpError(409, "the run has ended"); };
  const out: FrameViewResult = { images: [], skipped: [] };
  let bytes = 0;
  for (const frameId of [...new Set(frameIds)].slice(0, VIEW_MAX_FRAMES)) {
    ended();
    const skip = (reason: string) => out.skipped.push({ frameId, reason });
    if (deadline.aborted) { skip(`this call ran out of time before this frame, so ${NOT_SEEN}; view it in another call`); continue; }
    let snap: FrameSnapshot | null;
    try { snap = await (deps.read ?? readFrame)(canvasId, frameId); }
    catch { ended(); skip(`the canvas could not be read for this frame, so ${NOT_SEEN}`); continue; }
    ended();
    if (!snap) { skip("frame not found on this canvas"); continue; }
    const binding = review ?? (!timesMs ? (run.siteReads?.get(frameId) ?? (run.canvasSiteReads ? canvasSiteRead(run, snap, canvasId) : undefined)) : undefined);
    let preview: string | undefined;
    if (binding) {
      if (!siteBindingMatches(run, snap, canvasId, frameId, binding)) {
        skip(`the site changed since this ${review ? "run wrote it" : "turn started"}, so ${NOT_SEEN}`);
        continue;
      }
      preview = `${origin}/makes/site/${binding.makeId}/${binding.rev}/index.html`;
    }
    const site = preview ? null : siteSkip(snap);
    if (site) { skip(site); continue; }
    if (!preview && snap.children.length > VIEW_FRAME_MAX_CHILDREN) { skip(`it has ${snap.children.length} layers, more than ${VIEW_FRAME_MAX_CHILDREN} this view renders, so ${NOT_SEEN}`); continue; }
    if (!preview && (deps.mediaBytes ?? frameMediaBytes)(run, snap) > VIEW_FRAME_MAX_MEDIA_BYTES) { skip(`its media files are larger than this view loads (${VIEW_FRAME_MAX_MEDIA_BYTES / 1024 / 1024} MB), so ${NOT_SEEN}`); continue; }
    if (timesMs) {
      if (snap.frame.makeType !== "motion") { skip("timesMs needs a motion frame"); continue; }
      const end = snap.frame.durationS ?? MOTION_DEFAULTS.durationS;
      if (timesMs.some((ms) => ms / 1000 >= end)) { skip(`timesMs must be before the frame ends at ${end} s`); continue; }
    }
    const sheet = timesMs ? sheetLayout(snap.frame, timesMs.length) : null;
    if (sheet && Math.min(sheet.tile.width, sheet.tile.height) < IMAGE_MIN_SIDE) { skip("motion tiles would be too small to see"); continue; }
    const width = siteView?.width ?? sheet?.width ?? Math.round(snap.frame.width);
    const height = sheet?.height ?? Math.round(snap.frame.height);
    const scale = Math.min(1, VIEW_MAX_SIDE / Math.max(width, height));
    let facts: SiteFacts | undefined, jpeg: Uint8Array;
    try {
      const render = (url: string) => (deps.render ?? renderPage)({
        url, width, height, format: "jpg", scale, quality: 70, javaScript: !!preview,
        ...(preview && siteView ? { positionSite: async (page: import("@stash/maker/export").PageLike) => { facts = await positionSite(page, siteView); } } : {}),
        settleVideo: !!sheet && snap.children.some((n) => n.type === "layer" && n.mediaKind === "video"),
      }, { signal: stop, limits: VIEW_FRAME_LIMITS });
      if (preview) jpeg = new Uint8Array((await render(preview)).bytes);
      else {
        const token = holdSnapshot(canvasId, frameId, snap);
        jpeg = new Uint8Array((await withHeld(token, () => render(timesMs ? frameMotionPageUrl(origin, canvasId, frameId, timesMs, token) : framePageUrl(origin, canvasId, frameId, undefined, token)))).bytes);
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
    if (!info || info.mime !== "image/jpeg" || Math.max(info.width, info.height) > VIEW_MAX_SIDE + 1) { skip(`the render came back empty or invalid, so ${NOT_SEEN}`); continue; }
    if (bytes + jpeg.byteLength > VIEW_MAX_BYTES) { skip(`the byte cap for one call is reached, so ${NOT_SEEN}; view it in another call`); continue; }
    bytes += jpeg.byteLength;
    out.images.push({ frameId, ...(facts ? { site: facts } : {}), ...(timesMs ? { frameTimesMs: timesMs } : {}), name: snap.frame.name, width: info.width, height: info.height, mimeType: "image/jpeg", data: Buffer.from(jpeg).toString("base64") });
  }
  return out;
}
