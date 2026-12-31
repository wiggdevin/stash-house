import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dataHome, getIdentityStore, getLibrary, getStore as scopedStore, liveAgentRun, MakeStore, resolveMediaPath, workspaceMediaPath, type Store } from "@stash/data";
import { isSitePageView } from "@stash/doc";
import { resolveFfmpeg } from "@stash/maker/clip";
import { ExportBusyError, ExportLimitError, ExportUnavailableError, renderPage } from "@stash/maker/export";
import { EXPORT_LIMITS, MOTION_DEFAULTS, SITE_REVIEW_VIEWS, SitePagePathSchema, UPLOAD_MAX_BYTES, type MediaRef, type MotionWindow, type SiteFrameView, type StashItem, type StoreScope } from "@stash/schema";
import { isRequestScopeError, RequestScopeError } from "@/lib/auth/errors";
import { findItem } from "@/library/server/catalog";
import { frameMotionPageUrl, sheetLayout } from "@/library/server/export/frame-motion-html";
import { posterLookup, readFrame, type FrameSnapshot } from "@/library/server/export/frame-source";
import { framePageUrl } from "@/library/server/export/make-export";
import { holdSnapshot, SnapshotLimitError, withHeld } from "@/maker/motion/server/snapshots";
import { positionSite, type SiteFacts } from "@/maker/site/position";
import { pageSheet, SHEET_SIDE, sheetScale, type PageSheet } from "@/maker/site/page-sheet";
import { siteReviews } from "@/maker/site/review";
import { EphemeralExpired, readRunAttachment } from "@/ephemeral/media";
import { AgentHttpError } from "./errors";
import { longPageOf, longPageSheet, type LongPage } from "./long-page";
import { sampleMotion, VIEW_VIDEO_FORMAT_WHITELIST, VIEW_VIDEO_MAX_PIXELS, type MotionEvidence } from "./motion-samples";
import { IMAGE_MIN_SIDE, inspectImage } from "./providers/types";
import { assetAt, recordingOf, resolveItemImage, resolveLocalRef, resolveVideoMedia, VIEW_IMAGE_MIMES } from "./sources";
import type { LiveRun } from "./state";

export { VIEW_VIDEO_FORMAT_WHITELIST, VIEW_VIDEO_MAX_PIXELS };
export const VIEW_MAX_ITEMS = 6, VIEW_MAX_SIDE = 1024, VIEW_MAX_BYTES = 1_500_000, VIEW_MAX_CALLS = 8, VIEW_MAX_FRAMES = 3;
/** Attachment views a run may make; separate from VIEW_MAX_CALLS so attached images never use up the item budget. */
export const VIEW_MAX_ATTACHMENT_CALLS = 8;
export const VIEW_FRAME_MAX_CHILDREN = 400, VIEW_FRAME_MAX_MEDIA_BYTES = 150 * 1024 * 1024;
/** Kept back from a render's time to lay a whole page's pictures on their sheet, and to look at the page with motion off. */
const SHEET_RESERVE_MS = 5000;
export const VIEW_FRAME_LIMITS = { ...EXPORT_LIMITS, timeoutMs: 20_000, loadTimeoutMs: 12_000, maxBytes: 8 * 1024 * 1024 };

const VIEW_MAX_INPUT_BYTES = 60 * 1024 * 1024, VIEW_FRAME_CALL_MS = 40_000, SIPS = "/usr/bin/sips", SIPS_TIMEOUT_MS = 15_000;
const NOT_SEEN = "you did not see it", SITE_PREVIEW = `a live preview this renderer cannot draw, so ${NOT_SEEN}.`;
const SITE_READ = "only if user selected the site frame or you built it; else ask him to select it";

interface ViewedImage { itemId: string; part: string | null; title: string; motion?: MotionEvidence; /** The part to ask for with a motion window, on a still of an item that also has a film of it. */ recording?: string; longPage?: LongPage & { shownStops?: number[] }; width: number; height: number; mimeType: "image/jpeg" | "image/png"; data: string; }
interface ViewResult { images: ViewedImage[]; skipped: { itemId: string; part: string | null; reason: string; again?: string }[]; }
interface ViewedFrame { site?: SiteFacts; frameTimesMs?: number[]; frameId: string; name: string; width: number; height: number; mimeType: "image/jpeg"; data: string; }
interface FrameViewResult { images: ViewedFrame[]; skipped: { frameId: string; reason: string; again?: string }[]; /** Rendering failed and the look showed nothing, so it was given back. */ notCounted?: true; }
/** Failed looks a run gets back. After these a page that never renders costs looks again, so a run cannot try it for ever. */
const VIEW_FREE_RETRIES = 2;
interface FrameViewDeps { read?: (canvasId: string, frameId: string) => Promise<FrameSnapshot | null>; render?: typeof renderPage; mediaBytes?: (run: LiveRun, snap: FrameSnapshot) => number; }

const execTool = (bin: string, args: string[], signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  execFile(bin, args, { timeout: SIPS_TIMEOUT_MS, killSignal: "SIGKILL", signal, env: { PATH: "/usr/bin:/bin" } as unknown as NodeJS.ProcessEnv, maxBuffer: 64 * 1024 }, (err) => (err ? reject(err) : resolve()));
});
const rmDir = (dir: string) => rm(dir, { recursive: true, force: true }).catch(() => undefined);

/** No converter could re-encode the image (only thrown when `reencode` forbids passing the original through). */
export const NO_CONVERTER = "no image converter is available";

/**
 * A JPEG at most `side` px and `maxBytes`, made by sips or ffmpeg. Without either, a small enough jpeg/png is passed
 * through as-is, unless `reencode` is set (outside assistants): then it throws 422 NO_CONVERTER, so an original file
 * (with whatever metadata it carries) never leaves the server.
 */
export async function downscale(file: string, signal?: AbortSignal, size: { side?: number; maxBytes?: number; reencode?: boolean } = {}): Promise<Uint8Array> {
  const side = size.side ?? VIEW_MAX_SIDE, maxBytes = size.maxBytes ?? VIEW_MAX_BYTES;
  const fileStat = await stat(file);
  if (fileStat.size > VIEW_MAX_INPUT_BYTES) throw new AgentHttpError(413, "the image file is too large to view");
  signal?.throwIfAborted();
  const dir = await mkdtemp(join(tmpdir(), "stash-view-")), out = join(dir, "view.jpg");
  try {
    if (process.platform === "darwin" && existsSync(SIPS)) {
      await execTool(SIPS, ["-Z", String(side), "-s", "format", "jpeg", "-s", "formatOptions", "75", file, "--out", out], signal);
      if ((await stat(out)).size > maxBytes) throw new AgentHttpError(413, "the downscaled image is over the byte cap");
      return new Uint8Array(await readFile(out));
    }
    const tools = resolveFfmpeg();
    if (tools) {
      try {
        await execTool(tools.ffmpeg, [
          "-v", "error", "-protocol_whitelist", "file", "-i", `file:${file}`, "-frames:v", "1",
          "-vf", `scale=min(${side}\\,iw):min(${side}\\,ih):force_original_aspect_ratio=decrease`,
          "-q:v", "4", "-y", `file:${out}`,
        ], signal);
        const outStat = await stat(out);
        if (outStat.size > 0 && outStat.size <= maxBytes) return new Uint8Array(await readFile(out));
        if (outStat.size > maxBytes) throw new AgentHttpError(413, "the downscaled image is over the byte cap");
      } catch (e) {
        if (signal?.aborted || (e instanceof AgentHttpError && e.status === 413)) throw e;
      }
    }
    if (size.reencode) throw new AgentHttpError(422, NO_CONVERTER);
    if (fileStat.size <= maxBytes) {
      const raw = new Uint8Array(await readFile(file));
      const info = inspectImage(raw);
      if (info && (info.mime === "image/jpeg" || info.mime === "image/png") && Math.max(info.width, info.height) <= side) {
        return raw;
      }
    }
    throw new AgentHttpError(422, "no image downscaler available for this image size or format");
  } finally { await rmDir(dir); }
}

export const videoFrameArgs = (inputFile: string, outputFile: string): string[] => [
  "-v", "error", "-max_pixels", String(VIEW_VIDEO_MAX_PIXELS), "-protocol_whitelist", "file",
  "-format_whitelist", VIEW_VIDEO_FORMAT_WHITELIST, "-i", `file:${inputFile}`, "-frames:v", "1",
  "-vf", `scale=min(${VIEW_MAX_SIDE}\\,iw):min(${VIEW_MAX_SIDE}\\,ih):force_original_aspect_ratio=decrease`, "-q:v", "4", "-y", `file:${outputFile}`,
];

function resolveLocalViewRef(ref: MediaRef | null | undefined, store: Store): string | null {
  if (!ref || ref.root === "remote") return null;
  try { const r = resolveLocalRef(ref, store); return VIEW_IMAGE_MIMES.has(r.mime) ? r.path : null; } catch { return null; }
}

function viewFallbackImage(item: StashItem, part: string | null, store: Store): string | null {
  if (part) {
    const m = /^assets\[(\d+)\]$/.exec(part), a = m ? item.assets[Number(m[1])] : undefined;
    return !a ? null : a.kind === "gif" ? (resolveLocalViewRef(a.poster, store) ?? resolveLocalViewRef(a.media, store)) : a.kind === "image" && a.media.root === "remote" ? resolveLocalViewRef(a.poster, store) : null;
  }
  if (item.provenance.origin === "library") {
    try { const poster = getLibrary().row(item.id)?.poster, hit = poster ? resolveLocalViewRef({ root: "library", path: poster }, store) : null; if (hit) return hit; } catch {}
  }
  const payload = item.payload as { media?: MediaRef | null; poster?: MediaRef | null };
  return item.kind === "gif" ? (resolveLocalViewRef(payload.poster, store) ?? resolveLocalViewRef(payload.media, store))
    : item.kind === "video" || item.kind === "motion" ? resolveLocalViewRef(payload.poster, store) : null;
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
    if (sz <= 0 || sz > VIEW_MAX_BYTES) { await rmDir(dir); return null; }
    return { dir, framePath };
  } catch (e) { await rmDir(dir); if (signal?.aborted) throw e; return null; }
}

/**
 * A still preview of one item for an outside assistant: the item's own image (or its stored poster), downscaled to at
 * most `side` pixels as JPEG. Never raw SVG, never remote media, never a sampled or extracted video frame.
 */
export async function itemPreview(item: StashItem, store: Store, size: { side: number; maxBytes: number }, signal?: AbortSignal):
  Promise<{ width: number; height: number; mimeType: "image/jpeg" | "image/png"; data: string; bytes: number } | { skip: string }> {
  let file: string | null = null;
  try { file = resolveItemImage(item, null, store, VIEW_IMAGE_MIMES).file; } catch (e) {
    if (!(e instanceof AgentHttpError && (e.code === "source_not_image" || e.code === "source_not_found"))) throw e;
    file = viewFallbackImage(item, null, store);
  }
  if (!file) return { skip: "this item has no local image to preview" };
  let img: Uint8Array;
  try { img = await downscale(file, signal, { side: size.side, maxBytes: size.maxBytes, reencode: true }); } catch (e) {
    if (signal?.aborted) throw e;
    if (e instanceof AgentHttpError && e.message === NO_CONVERTER) return { skip: "this server has no image converter, so it cannot make a safe preview" };
    return { skip: e instanceof AgentHttpError && e.status === 413 ? "the image is too large to preview" : "the image could not be previewed" };
  }
  const info = inspectImage(img);
  if (!info || (info.mime !== "image/jpeg" && info.mime !== "image/png") || Math.max(info.width, info.height) > size.side || img.byteLength > size.maxBytes)
    return { skip: "the image could not be previewed" };
  return { width: info.width, height: info.height, mimeType: info.mime, data: Buffer.from(img).toString("base64"), bytes: img.byteLength };
}

const countView = (run: LiveRun) => {
  if ((run.views ?? 0) >= VIEW_MAX_CALLS) throw new AgentHttpError(429, `this run may view images at most ${VIEW_MAX_CALLS} times`);
  run.views = (run.views ?? 0) + 1;
};
const stopSignal = (deadline: AbortSignal, run: LiveRun, signal?: AbortSignal) =>
  AbortSignal.any([deadline, ...(signal ? [signal] : []), ...(run.ended ? [run.ended.signal] : [])]);
const assertActive = (run: LiveRun, signal?: AbortSignal) => { if (signal?.aborted || run.closed) throw new AgentHttpError(409, "the run has ended"); };

function acceptJpeg(
  img: Uint8Array,
  bytes: number,
  maxSide: number,
  allowPng = false,
): { width: number; height: number; mimeType: "image/jpeg" | "image/png"; data: string; bytes: number } | "invalid" | "cap" {
  const info = inspectImage(img);
  const okMime = info && (info.mime === "image/jpeg" || (allowPng && info.mime === "image/png"));
  if (!okMime || Math.max(info.width, info.height) > maxSide) return "invalid";
  if (bytes + img.byteLength > VIEW_MAX_BYTES) return "cap";
  return { width: info.width, height: info.height, mimeType: info.mime as "image/jpeg" | "image/png", data: Buffer.from(img).toString("base64"), bytes: bytes + img.byteLength };
}

/** Room one long page may always use, so a full call skips it to the next call rather than showing it unreadably small. */
const LONG_PAGE_MIN_BYTES = 180_000;
const CLIP_KINDS: ReadonlySet<string> = new Set(["video", "motion", "gif"]);
/** A reason with the words that send the agent back for another look. Only the agent package says them, and only while such a look is left. */
type Hinted = readonly [reason: string, again?: string];
const AGAIN = "View it in another call", LATE: Hinted = ["this view ran out of time", "Retry in another call"], FULL = "the byte cap for one call is reached";
const NOT_LONG: Hinted = ["stops works only on a long picture, which this is not", `${AGAIN} without stops`];
const marked = (reason: string, again?: string) => ({ reason, ...(again ? { again } : {}) });

/** `shrink` is for tests: a caller that brings its own gets exactly that for every still, long pages included. */
export async function viewItems(
  storeScope: StoreScope, run: LiveRun, items: readonly { itemId: string; part?: string | null; motion?: MotionWindow; stops?: number[] }[],
  shrink?: (file: string, signal?: AbortSignal) => Promise<Uint8Array>, signal?: AbortSignal,
): Promise<ViewResult> {
  const authority = () => process.env.STASH_AUTH_MODE !== "google" || !!liveAgentRun(getIdentityStore(), run.runId);
  if (!authority()) throw new RequestScopeError(403);
  if (run.tools && !run.tools.has("view_items")) throw new AgentHttpError(403, "this run has no view_items tool");
  countView(run);
  const out: ViewResult = { images: [], skipped: [] }, store = scopedStore(storeScope), deadline = AbortSignal.timeout(40_000), stop = stopSignal(deadline, run, signal);
  let bytes = 0;
  for (const [n, it] of items.slice(0, VIEW_MAX_ITEMS).entries()) {
    if (!authority()) throw new RequestScopeError(403);
    assertActive(run, signal);
    let part = it.part ?? null;
    const skip = (...why: Hinted) => out.skipped.push({ itemId: it.itemId, part, ...marked(...why) });
    if (deadline.aborted) { skip(...LATE); continue; }
    const item = findItem(it.itemId, store);
    if (!item) { skip("item not found"); continue; }
    let tempDir: string | null = null;
    try {
      // A site template is a picture and a film of the site moving. Asked how it moves, it answers with the film.
      const recording = part && part !== "cover" ? null : recordingOf(item, store);
      if (it.motion && recording) part = recording;
      const video = resolveVideoMedia(item, part, store);
      // The declared kind counts too, so a clip whose file is missing is still a clip. A clip's cover is its poster, never a page.
      const clip = !!video || CLIP_KINDS.has((part ? assetAt(item, part)?.kind : item.kind) ?? ""), poster = clip || (part === "cover" && CLIP_KINDS.has(item.kind));
      if (poster && it.stops) { skip(...NOT_LONG); continue; }
      const sampled = video?.kind === "local" ? await sampleMotion(video.file, it.motion, stop).catch(() => null) : null;
      assertActive(run, stop);
      let jpeg: Uint8Array | undefined, motion: MotionEvidence | undefined, longPage: ViewedImage["longPage"];
      if (sampled) ({ jpeg, motion } = sampled);
      else if (it.motion) {
        if (video?.kind === "local") skip("sampling this window failed or returned no frames", "Retry a shorter window inside the clip");
        else skip("this window has no accessible local source. Motion was not inspected");
        continue;
      } else {
        if (clip) {
          motion = {
            kind: "still",
            ...(video?.kind === "local" ? marked("motion sampling failed or found only one frame (size, time or decode limit). Only a still was returned", "Try a shorter motion window")
              : marked(video?.kind === "remote" ? "remote motion was not fetched. Only the local still was returned" : "the local motion source could not be resolved. Only a still was returned")),
          };
        }
        let imageFile: string;
        try { imageFile = resolveItemImage(item, part, store, VIEW_IMAGE_MIMES).file; } catch (e) {
          if (!(e instanceof AgentHttpError && (e.code === "source_not_image" || e.code === "source_not_found"))) throw e;
          const fallback = viewFallbackImage(item, part, store);
          if (fallback) imageFile = fallback;
          else if (!video) throw e;
          else if (video.kind === "remote") { skip(`video ${item.id} has no local poster and remote videos cannot be fetched`); continue; }
          else {
            const grabbed = await grabVideoFrame(video.file, stop);
            if (!grabbed) { skip(`video ${item.id} has no stored poster and a still frame could not be extracted`); continue; }
            tempDir = grabbed.dir; imageFile = grabbed.framePath;
          }
        }
        const page = shrink || poster ? null : await longPageOf(imageFile, VIEW_MAX_SIDE, VIEW_MAX_INPUT_BYTES);
        assertActive(run, stop);
        if (it.stops && !page) { skip(...NOT_LONG); continue; }
        if (page) {
          const shownStops = it.stops && [...new Set(it.stops)].sort((a, b) => a - b);
          if (shownStops && shownStops.at(-1)! > page.stops) { skip(`this page has ${page.stops} stops`, `Ask for 1 to ${page.stops} in another call`); continue; }
          // An even share of what is left, so one page never takes the room of the others in the call.
          const share = Math.floor((VIEW_MAX_BYTES - bytes) / (Math.min(items.length, VIEW_MAX_ITEMS) - n));
          try {
            const sheet = await longPageSheet(imageFile, page, { side: VIEW_MAX_SIDE, maxBytes: Math.max(LONG_PAGE_MIN_BYTES, share) }, shownStops, stop);
            jpeg = sheet.jpeg;
            longPage = { ...page, columns: sheet.columns, ...(shownStops ? { shownStops } : {}) };
          } catch (e) {
            if (stop.aborted) throw e;
            if (shownStops) { skip("this part of the page could not be read"); continue; }
            console.warn("[agent] a long page could not be put on a sheet; showing it whole and small");
          }
        }
        jpeg ??= await (shrink ?? downscale)(imageFile, stop);
      }
      assertActive(run, stop);
      if (!authority()) throw new RequestScopeError(403);
      const accepted = acceptJpeg(jpeg, bytes, VIEW_MAX_SIDE, true);
      if (accepted === "invalid") { skip("the downscaled image is not valid"); continue; }
      if (accepted === "cap") { skip(FULL, AGAIN); continue; }
      bytes = accepted.bytes;
      out.images.push({ itemId: item.id, part, title: item.title, ...(motion ? { motion } : {}), ...(recording && !it.motion ? { recording } : {}), ...(longPage ? { longPage } : {}), width: accepted.width, height: accepted.height, mimeType: accepted.mimeType, data: accepted.data });
    } catch (e) {
      if (isRequestScopeError(e) || (e instanceof AgentHttpError && e.status === 501)) throw e;
      if (signal?.aborted || run.ended?.signal.aborted || run.closed) throw new AgentHttpError(409, "the run has ended");
      if (!authority()) throw new RequestScopeError(403);
      if (deadline.aborted) skip(...LATE); else skip(e instanceof AgentHttpError ? e.message : "the image could not be read");
    } finally { if (tempDir) await rmDir(tempDir); }
  }
  return out;
}

interface ViewedAttachment { attachment: number; width: number; height: number; mimeType: "image/jpeg" | "image/png"; data: string; }
/** `looksLeft` is this run's own allowance for attachments, which only the server counts. */
interface AttachmentViewResult { images: ViewedAttachment[]; skipped: { attachment: number; reason: string; again?: string }[]; delivery: string; looksLeft: number; }

/**
 * The images the user attached to this run's message, by position (1-based), downscaled like items. Only the run they
 * are bound to can read them, and only with view_items. Each call that returns stores one delivery record on the run
 * under a fresh one-use token, and the token rides back in the result: the runner counts a position only from the
 * record of the very call whose result came back ok, so a call whose result was lost never counts. No item is read here.
 */
export async function viewAttachments(
  run: LiveRun, positions: readonly number[],
  shrink: (file: string, signal?: AbortSignal) => Promise<Uint8Array> = downscale, signal?: AbortSignal,
): Promise<AttachmentViewResult> {
  const authority = () => process.env.STASH_AUTH_MODE !== "google" || !!liveAgentRun(getIdentityStore(), run.runId);
  if (!authority()) throw new RequestScopeError(403);
  if (run.tools && !run.tools.has("view_items")) throw new AgentHttpError(403, "this run has no view_items tool");
  const held = run.attachments;
  if (!held?.handles.length) throw new AgentHttpError(404, "no images are attached to this message");
  if (held.views >= VIEW_MAX_ATTACHMENT_CALLS) throw new AgentHttpError(429, `this run may view its attached images at most ${VIEW_MAX_ATTACHMENT_CALLS} times`);
  held.views++;
  const out: AttachmentViewResult = { images: [], skipped: [], delivery: "", looksLeft: 0 }, deadline = AbortSignal.timeout(40_000), stop = stopSignal(deadline, run, signal);
  const scope = { workspaceId: run.storeScope.workspaceId, userId: run.storeScope.userId };
  let bytes = 0;
  for (const n of [...new Set(positions)]) {
    if (!authority()) throw new RequestScopeError(403);
    assertActive(run, signal);
    const skip = (...why: Hinted) => out.skipped.push({ attachment: n, ...marked(...why) });
    const handle = held.handles[n - 1];
    if (!handle) { skip(`there is no attachment ${n}; this message has ${held.handles.length}`); continue; }
    if (deadline.aborted) { skip(...LATE); continue; }
    try {
      const { file } = readRunAttachment(scope, handle, run.runId);
      const jpeg = await shrink(file, stop);
      assertActive(run, stop);
      if (!authority()) throw new RequestScopeError(403);
      const accepted = acceptJpeg(jpeg, bytes, VIEW_MAX_SIDE, true);
      if (accepted === "invalid") { skip("the downscaled image is not valid"); continue; }
      if (accepted === "cap") { skip(FULL, `Call view_items with attachments: [${n}]`); continue; }
      bytes = accepted.bytes;
      out.images.push({ attachment: n, width: accepted.width, height: accepted.height, mimeType: accepted.mimeType, data: accepted.data });
    } catch (e) {
      if (isRequestScopeError(e)) throw e;
      if (signal?.aborted || run.ended?.signal.aborted || run.closed) throw new AgentHttpError(409, "the run has ended");
      if (deadline.aborted && !(e instanceof EphemeralExpired)) skip(...LATE);
      else skip(e instanceof EphemeralExpired ? "this image has expired; ask the user to attach it again" : e instanceof AgentHttpError ? e.message : "the image could not be read");
    }
  }
  // Recorded only after the whole call, so a call that fails half way records nothing it did not return.
  out.delivery = `dv_${randomBytes(16).toString("hex")}`;
  out.looksLeft = VIEW_MAX_ATTACHMENT_CALLS - held.views;
  held.deliveries.set(out.delivery, {
    positions: out.images.map((i) => i.attachment),
    hashes: out.images.map((i) => createHash("sha256").update(Buffer.from(i.data, "base64")).digest("hex")),
  });
  return out;
}

export function frameMediaBytes(run: LiveRun, snap: FrameSnapshot, posterOf = posterLookup(run.storeScope)): number {
  const files = new Set<string>();
  let total = 0;
  for (const n of snap.children) {
    if (n.type !== "layer") continue;
    let media: MediaRef = n.media;
    if (n.mediaKind === "video") try { media = posterOf(n) ?? n.media; } catch {}
    if (media.root === "remote") continue;
    const key = `${media.root}:${media.path}`;
    if (files.has(key)) continue;
    files.add(key);
    try { total += resolveMediaPath(media.root === "library" ? dataHome() : workspaceMediaPath(run.storeScope), media.path).size; } catch {}
  }
  return total;
}

function siteMakeOf(run: LiveRun, snap: FrameSnapshot, canvasId: string, expected?: { makeId: string; rev: number }) {
  const f = snap.frame;
  if (f.makeType !== "site" || isSitePageView(f) || typeof f.makeId !== "string" || !f.makeId || (expected && f.makeId !== expected.makeId)) return undefined;
  const make = new MakeStore(scopedStore(run.storeScope)).get(f.makeId);
  if (!make || make.canvasId !== canvasId || make.frameId !== f.id || make.makeType !== "site") return undefined;
  return expected ? (make.rev === expected.rev ? expected : undefined) : make.rev >= 1 ? { makeId: make.id, rev: make.rev } : undefined;
}

/** A screen of a phone app: a page view of an app this run wrote or may read, at the version it wrote or read. */
function appScreenOf(run: LiveRun, snap: FrameSnapshot, canvasId: string, reviews: ReadonlyMap<string, { makeId: string; rev: number }>) {
  const f = snap.frame;
  if (f.makeType !== "site" || !isSitePageView(f) || f.device !== "iphone" || !f.makeId || !SitePagePathSchema.safeParse(f.sitePage).success) return undefined;
  const make = new MakeStore(scopedStore(run.storeScope)).get(f.makeId);
  if (!make || make.canvasId !== canvasId || make.makeType !== "site" || !make.frameId || make.rev < 1) return undefined;
  const grant = reviews.get(make.frameId) ?? run.siteReads?.get(make.frameId);
  if (grant ? grant.makeId !== make.id || grant.rev !== make.rev : !run.canvasSiteReads) return undefined;
  return { ownerId: make.frameId, makeId: make.id, rev: make.rev, file: `${f.sitePage}.html` };
}

/** Reserved views are for the run's own work: every frame is a site it wrote, or a screen of an app it wrote. */
async function builtThisRun(run: LiveRun, frameIds: readonly string[], canvasId: string, wrote: ReadonlyMap<string, { makeId: string; rev: number }>, read: typeof readFrame): Promise<boolean> {
  for (const id of new Set(frameIds)) {
    if (wrote.has(id)) continue;
    const snap = await read(canvasId, id).catch(() => null), screen = snap?.frame.id === id ? appScreenOf(run, snap, canvasId, wrote) : undefined;
    if (!screen || !wrote.has(screen.ownerId)) return false;
  }
  return true;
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
  const reviews = siteReviews(run), review = !timesMs && frameIds.length === 1 ? reviews.frames.get(frameIds[0]!) : undefined;
  // A closer look goes wherever the first screen may: a site this run wrote, or one it was given to read.
  if (siteView && !review && (timesMs || frameIds.length !== 1 || !(run.siteReads?.has(frameIds[0]!) || run.canvasSiteReads))) throw new AgentHttpError(400, "site requires one site without timesMs: a selected one, or one built or changed in this chat");
  let reserved = false, failed = false;
  if (!timesMs && (run.views ?? 0) >= VIEW_MAX_CALLS && reviews.used < SITE_REVIEW_VIEWS && reviews.frames.size) {
    reviews.used++; reserved = true;
    if (!await builtThisRun(run, frameIds, canvasId, reviews.frames, deps.read ?? readFrame)) { reviews.used--; reserved = false; countView(run); }
    assertActive(run, signal);
  } else countView(run);
  const deadline = AbortSignal.timeout(VIEW_FRAME_CALL_MS), stop = stopSignal(deadline, run, signal);
  const out: FrameViewResult = { images: [], skipped: [] };
  let bytes = 0;
  for (const frameId of [...new Set(frameIds)].slice(0, VIEW_MAX_FRAMES)) {
    assertActive(run, signal);
    const skip = (...why: Hinted) => out.skipped.push({ frameId, ...marked(...why) });
    if (deadline.aborted) { skip(`this call ran out of time before this frame, so ${NOT_SEEN}`, AGAIN); continue; }
    let snap: FrameSnapshot | null;
    try { snap = await (deps.read ?? readFrame)(canvasId, frameId); }
    catch { assertActive(run, signal); skip(`the canvas could not be read for this frame, so ${NOT_SEEN}`); continue; }
    assertActive(run, signal);
    if (!snap) { skip("frame not found on this canvas"); continue; }
    const binding = review ?? (!timesMs ? (reviews.frames.get(frameId) ?? run.siteReads?.get(frameId) ?? (run.canvasSiteReads ? siteMakeOf(run, snap, canvasId) : undefined)) : undefined);
    let preview: string | undefined;
    if (binding) {
      if (snap.frame.id !== frameId || !siteMakeOf(run, snap, canvasId, binding)) { skip(`the site changed since this ${review ? "run wrote it" : "turn started"}, so ${NOT_SEEN}`); continue; }
      preview = `${origin}/makes/site/${binding.makeId}/${binding.rev}/index.html`;
    }
    if (!preview && !timesMs && snap.frame.id === frameId) {
      const screen = appScreenOf(run, snap, canvasId, reviews.frames);
      // The app's own frame must still be on the canvas and hold this app, as it must for a person to see the screen.
      const owner = screen && await (deps.read ?? readFrame)(canvasId, screen.ownerId).catch(() => null);
      assertActive(run, signal);
      if (screen && owner && siteMakeOf(run, owner, canvasId, screen)) preview = `${origin}/makes/site/${screen.makeId}/${screen.rev}/${screen.file}`;
    }
    if (siteView && !binding) { skip(`site looks only at a built site's own frame, so ${NOT_SEEN}`); continue; }
    if (!preview && snap.frame.makeType === "site") {
      if (isSitePageView(snap.frame)) { skip(`a site page view: ${SITE_PREVIEW} read_site gives text, not a picture, ${SITE_READ}`); continue; }
      if (snap.frame.makeId) { skip(`a built site: ${SITE_PREVIEW} read_site gives text, not a picture, ${SITE_READ}`); continue; }
      if (!snap.children.length) { skip("an empty site frame: nothing is built or placed in it yet"); continue; }
    }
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
    const height = sheet?.height ?? (siteView?.whole ? (width === 390 ? 844 : 900) : Math.round(snap.frame.height)), scale = siteView?.whole ? sheetScale(width, siteView.stops) : Math.min(1, VIEW_MAX_SIDE / Math.max(width, height));
    let facts: SiteFacts | undefined, jpeg: Uint8Array, whole: PageSheet | undefined;
    try {
      const started = performance.now();
      const render = (url: string) => (deps.render ?? renderPage)({
        url, width, height, format: "jpg", scale, quality: 70, javaScript: !!preview,
        // Every picture of a site is taken once the page has come to rest, also when no site options were given.
        ...(preview ? { positionSite: async (page: import("@stash/maker/export").PageLike) => {
          if (siteView?.whole) facts = (whole = await pageSheet(page, { width, height }, siteView.stops, started + VIEW_FRAME_LIMITS.timeoutMs - SHEET_RESERVE_MS)).facts;
          else { const seen = await positionSite(page, siteView ?? {}); if (siteView) facts = seen; }
        } } : {}),
        settleVideo: !!sheet && snap.children.some((n) => n.type === "layer" && n.mediaKind === "video"),
      }, { signal: stop, limits: VIEW_FRAME_LIMITS });
      if (preview) {
        // A finished sheet needs nothing more from the page, so a page that dies or hangs after it does not cost the sheet.
        const shot = await render(preview).catch((e: unknown) => { if (!whole || stop.aborted) throw e; return whole; });
        jpeg = new Uint8Array((whole as PageSheet | undefined)?.bytes ?? shot.bytes);
      } else {
        const token = holdSnapshot(canvasId, frameId, snap);
        jpeg = new Uint8Array((await withHeld(token, () => render(timesMs ? frameMotionPageUrl(origin, canvasId, frameId, timesMs, token) : framePageUrl(origin, canvasId, frameId, undefined, token)))).bytes);
      }
    } catch (e) {
      assertActive(run, signal);
      if (e instanceof ExportUnavailableError) throw new AgentHttpError(503, "no headless browser on this machine to render frames");
      failed = true;
      if (e instanceof ExportBusyError || e instanceof SnapshotLimitError) skip(`the renderer is busy, so ${NOT_SEEN}`, "Try again in a moment");
      else skip(deadline.aborted ? `the render ran out of time, so ${NOT_SEEN}`
        : e instanceof ExportLimitError ? `it could not be rendered (${e.message.slice(0, 120)}), so ${NOT_SEEN}` : `it could not be rendered, so ${NOT_SEEN}`);
      continue;
    }
    assertActive(run, signal);
    const accepted = acceptJpeg(jpeg, bytes, (whole ? SHEET_SIDE : VIEW_MAX_SIDE) + 1);
    if (accepted === "invalid") { failed = true; skip(`the render came back empty or invalid, so ${NOT_SEEN}`); continue; }
    if (accepted === "cap") { skip(`${FULL}, so ${NOT_SEEN}`, AGAIN); continue; }
    bytes = accepted.bytes;
    out.images.push({ frameId, ...(facts ? { site: facts } : {}), ...(timesMs ? { frameTimesMs: timesMs } : {}), name: snap.frame.name, width: accepted.width, height: accepted.height, mimeType: "image/jpeg", data: accepted.data });
  }
  if (failed && !out.images.length && (run.freeLooks ?? 0) < VIEW_FREE_RETRIES) {
    run.freeLooks = (run.freeLooks ?? 0) + 1;
    if (reserved) reviews.used--; else run.views = Math.max(0, (run.views ?? 1) - 1);
    out.notCounted = true;
  }
  return out;
}
