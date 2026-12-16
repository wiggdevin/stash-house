/**
 * #13 frame review, renderer: one selected canvas frame to one preview-only JPEG for a reviewer, through the same
 * held-snapshot export path as view_frame (readFrame -> holdSnapshot -> /export/frame?snap= -> headless Chromium,
 * scripts off). No run, no chat, nothing written: the JPEG is returned and the held copy is dropped however it ends.
 *
 * Only what the reviewer would see is drawn: hidden nodes, fully transparent nodes and nodes wholly outside the frame
 * box are removed from the copy before it is held, so their text and media never reach the page. Every visible source
 * (layer item, its poster or file, a text node's font item and files) must be bound, local, on disk and cleared for
 * redistribution by a stamped rights record; anything that cannot be proved fails closed with a ConnectError.
 *
 * `revision` is a sha256 over the drawn copy, each source's rights and each loaded file's metadata and bytes.
 * `assertReviewCurrent` recomputes it from the live canvas and store without rendering; the render recomputes it after
 * the capture, so an edit during the render is refused rather than shared. Open mode, personal owner only (readFrame
 * reads through the open-mode personal peer grant).
 */
import { createHash } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { dataHome, ensurePersonalOwner, getIdentityStore, getStore, isStoreAccessError, resolveAuthorizedStoreMedia, resolveMediaPath, type Store } from "@stash/data";
import { isSitePageView, layerBindingProblem } from "@stash/doc";
import { ExportBusyError, ExportLimitError, ExportUnavailableError, renderPage } from "@stash/maker/export";
import type { FontFamilyItem, LayerNode, MediaRef, NativeNode, Rights, StashItem, StoreScope } from "@stash/schema";
import type { ReviewPreview } from "@/contracts/frame-review";
import { CanvasPeerError } from "@/agent-server/canvas-peer";
import { findItem } from "@/library/server/catalog";
import { readFrame, type FrameSnapshot } from "@/library/server/export/frame-source";
import { frameMotionPageUrl } from "@/library/server/export/frame-motion-html";
import { framePageUrl } from "@/library/server/export/make-export";
import { frameLocalBox } from "@/maker/node-css";
import { holdSnapshot, SnapshotLimitError, withHeld } from "@/maker/motion/server/snapshots";
import { IMAGE_MIN_SIDE, inspectImage } from "../providers/types";
import { VIEW_FRAME_LIMITS, VIEW_FRAME_MAX_CHILDREN, VIEW_FRAME_MAX_MEDIA_BYTES, VIEW_MAX_BYTES, VIEW_MAX_SIDE } from "../view";
import { ConnectError } from "./broker";

export interface ReviewFrameInput {
  canvasId: string;
  frameId: string;
  scope: StoreScope;
  origin: string;
  signal: AbortSignal;
}

export type FileEvidence = { absolutePath: string; size: number; mtimeMs: number };
/** `draw`: item fields the export page draws with besides the file (a font's axes and per-file label, style, format). */
type SourceEvidence = { itemId: string; rights: Rights; files: FileEvidence[]; draw?: unknown };
type Inspection = { revision: string; snap: FrameSnapshot };
/** Server-internal: where `inspect` reads the frame from. Owner review and Share use `readSnapshot`. */
export type SnapshotReader = (input: ReviewFrameInput) => Promise<FrameSnapshot>;

/** A visible source is not cleared for redistribution (403, same message as before). Lets callers map it by class. */
export class NotClearedError extends ConnectError {}
/** A media ref is remote, or its file is missing or not allowed (422, same messages as before). */
export class MediaUnavailableError extends ConnectError {}

const fail = (status: number, message: string): never => {
  throw new ConnectError(status, message);
};

function checkCancelled(signal: AbortSignal): void {
  if (signal.aborted) fail(409, "The review was cancelled.");
}

/** Open mode, the personal owner's own workspace, a canvas registered there. Checked before the canvas is read. */
export function assertOwnerCanvas(input: Pick<ReviewFrameInput, "canvasId" | "scope">): Store {
  if (process.env.STASH_AUTH_MODE !== "open") fail(403, "Frame review is available only in the personal open-mode app.");
  const owner = ensurePersonalOwner(getIdentityStore());
  if (input.scope.workspaceId !== owner.workspaceId || input.scope.userId !== owner.userId) fail(403, "Only the workspace owner can share a frame for review.");
  const store = getStore(owner);
  try {
    store.assertCanvasReference(input.canvasId);
  } catch (e) {
    if (isStoreAccessError(e)) fail(e.status, "That canvas was not found.");
    throw e;
  }
  return store;
}

async function readSnapshot(input: ReviewFrameInput): Promise<FrameSnapshot> {
  let snap: FrameSnapshot | null;
  try {
    snap = await readFrame(input.canvasId, input.frameId);
  } catch (e) {
    if (e instanceof CanvasPeerError) fail(503, "The canvas could not be read right now; try again.");
    throw e;
  }
  return snap ?? fail(404, "That frame is not on the canvas any more.");
}

/** Rectangles intersect only if their projections overlap on both frame axes and both layer axes. */
function insideFrame(snap: FrameSnapshot, n: NativeNode): boolean {
  const box = frameLocalBox(snap.frame, n);
  const angle = ((n.angle ?? 0) * Math.PI) / 180;
  const c = Math.cos(angle), s = Math.sin(angle);
  const w = box.width / 2, h = box.height / 2;
  const fw = snap.frame.width / 2, fh = snap.frame.height / 2;
  const dx = box.left + w - fw, dy = box.top + h - fh;
  return Math.abs(dx) < fw + w * Math.abs(c) + h * Math.abs(s)
    && Math.abs(dy) < fh + w * Math.abs(s) + h * Math.abs(c)
    && Math.abs(dx * c + dy * s) < w + fw * Math.abs(c) + fh * Math.abs(s)
    && Math.abs(dy * c - dx * s) < h + fw * Math.abs(s) + fh * Math.abs(c);
}

/** The copy the page draws: the frame and only the children a viewer of the frame can see. */
export function visibleSnapshot(snap: FrameSnapshot): FrameSnapshot {
  const children = snap.children.filter((n) => n.visible !== false && (n.opacity ?? 1) > 0 && insideFrame(snap, n));
  return { frame: snap.frame, children };
}

const MOVES = new Set(["x", "y", "scale", "rotate"]);
/**
 * The frame and every child a viewer can see at some time of its animation: one in the box at rest, or one that moves,
 * wherever it rests. Hidden and fully transparent children stay out: a pose sits on the node's wrapper and cannot show
 * a node whose own `visible` or `opacity` hides it.
 */
export function intervalSnapshot(snap: FrameSnapshot): FrameSnapshot {
  const moves = (n: NativeNode) => Array.isArray(n.anim) && n.anim.some((s) => !!s && typeof s === "object" && MOVES.has(s.prop));
  const children = snap.children.filter((n) => n.visible !== false && (n.opacity ?? 1) > 0 && (insideFrame(snap, n) || moves(n)));
  return { frame: snap.frame, children };
}

export function assertDrawable(snap: FrameSnapshot): void {
  const { frame, children } = snap;
  if (frame.visible === false) fail(422, "That frame is hidden; show it before sharing it.");
  if (frame.makeType !== "site") return;
  if (isSitePageView(frame)) fail(422, "A site page view cannot be shared as a picture.");
  if (frame.makeId) fail(422, "A built site cannot be shared as a picture; its pages are not drawn by this preview.");
  if (!children.length) fail(422, "That site frame has nothing visible in it yet.");
}

export function assertCleared(item: StashItem): void {
  const r = item.rights as Rights | undefined;
  const cleared = !!r && r.redistribution === true && r.basis !== "unreviewed" && !!r.setAt;
  if (!cleared) throw new NotClearedError(403, `"${item.title}" is not cleared for sharing outside the app, so the frame cannot be shared.`);
}

/** The file on disk for a local media ref, with the size and mtime that go into the revision, and its sniffed type. */
export function resolveLocalMedia(ref: MediaRef, store: Store, what: string): { file: FileEvidence; mime: string } {
  if (ref.root === "remote") throw new MediaUnavailableError(422, `${what} is remote media, which a review cannot include.`);
  try {
    const resolved = ref.root === "library" ? resolveMediaPath(dataHome(), ref.path) : resolveAuthorizedStoreMedia(store, ref.path);
    return { file: { absolutePath: resolved.path, size: resolved.size, mtimeMs: statSync(resolved.path).mtimeMs }, mime: resolved.mime };
  } catch {
    throw new MediaUnavailableError(422, `${what} has a media file that is missing or not allowed.`);
  }
}

function localFile(ref: MediaRef, store: Store, what: string): FileEvidence {
  return resolveLocalMedia(ref, store, what).file;
}

/** The still a video layer draws (the export page's posterLookup rule), else the layer's own media. */
function drawnMedia(layer: LayerNode, item: StashItem): MediaRef {
  if (layer.mediaKind !== "video" || layer.part) return layer.media;
  const poster = (item.payload as { poster?: MediaRef | null }).poster;
  return poster && poster.root !== "remote" ? poster : layer.media;
}

function layerEvidence(layer: LayerNode, store: Store): SourceEvidence {
  // The schema types layer media as local, but the canvas document is not re-validated on read.
  if ((layer.media as MediaRef).root === "remote") fail(422, "A visible layer uses remote media, which a review cannot include.");
  const item = findItem(layer.itemId, store) ?? fail(422, "A visible layer names an item that is no longer in the library.");
  const problem = layerBindingProblem(layer, item as never);
  if (problem) fail(422, `A visible layer's media does not match its item "${item.title}".`);
  assertCleared(item);
  return { itemId: item.id, rights: item.rights, files: [localFile(drawnMedia(layer, item), store, `"${item.title}"`)] };
}

function fontEvidence(fontItemId: string, store: Store): SourceEvidence {
  const item = findItem(fontItemId, store);
  if (!item || item.kind !== "font-family") return fail(422, "A visible text layer uses a font that is no longer in the library.");
  assertCleared(item);
  const payload = item.payload as FontFamilyItem["payload"];
  const files = payload.files.map((f) => localFile(f.media, store, `The font "${item.title}"`));
  if (!files.length) fail(422, `The font "${item.title}" has no font file.`);
  const draw = { axes: payload.axes, files: payload.files.map(({ label, style, format, variable }) => ({ label, style, format, variable })) };
  return { itemId: item.id, rights: item.rights, files, draw };
}

/** Every source the page loads for the visible children, proved bound, local, present and cleared. */
function sourceEvidence(snap: FrameSnapshot, store: Store): SourceEvidence[] {
  const out = new Map<string, SourceEvidence>();
  for (const n of snap.children) {
    if (n.type === "layer") out.set(`layer:${n.id}`, layerEvidence(n, store));
    else if (n.type === "text" && n.fontItemId && !out.has(`font:${n.fontItemId}`)) out.set(`font:${n.fontItemId}`, fontEvidence(n.fontItemId, store));
  }
  return [...out.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, v]) => v);
}

/** Apply size limits first. Hash a file only once, even if the frame uses it in multiple places. */
async function fileDigests(snap: FrameSnapshot, sources: SourceEvidence[], signal: AbortSignal) {
  if (snap.children.length > VIEW_FRAME_MAX_CHILDREN) fail(413, `The frame has more than ${VIEW_FRAME_MAX_CHILDREN} visible layers, too many to preview.`);
  const files = new Map(sources.flatMap(s => s.files).map(f => [f.absolutePath, f.size]));
  const total = [...files.values()].reduce((a, b) => a + b, 0);
  if (total > VIEW_FRAME_MAX_MEDIA_BYTES) fail(413, "The frame's media is too large to preview.");
  const hashes: string[] = [];
  for (const [path, size] of files) hashes.push(await digestBounded(path, size, signal));
  return hashes;
}

/** sha256 of a file that must still be exactly `size` bytes: 422 when it cannot be read, 409 when its size changed. */
export async function digestBounded(path: string, size: number, signal: AbortSignal): Promise<string> {
  checkCancelled(signal);
  const hash = createHash("sha256");
  let bytes = 0;
  try {
    // end is inclusive. Read at most one extra byte to detect growth during inspection.
    for await (const chunk of createReadStream(path, { end: size, signal })) {
      bytes += chunk.length;
      hash.update(chunk);
    }
  } catch {
    checkCancelled(signal);
    fail(422, "A required file could not be read.");
  }
  if (bytes !== size) fail(409, "A required file changed. Preview the frame again.");
  return hash.digest("hex");
}

/** JSON with object keys sorted, so the same content always hashes the same. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    const entries = Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined);
    return `{${entries.sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`).join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

/** Read, filter, prove and digest the frame as the reviewer would see it. Never renders. */
async function inspect(input: ReviewFrameInput, read: SnapshotReader = readSnapshot, shown = visibleSnapshot): Promise<Inspection> {
  checkCancelled(input.signal);
  const store = assertOwnerCanvas(input);
  const raw = await read(input);
  checkCancelled(input.signal);
  const snap = shown(raw);
  assertDrawable(snap);
  const sources = sourceEvidence(snap, store);
  const hashes = await fileDigests(snap, sources, input.signal);
  // The store can change during the file reads (rights, binding) with no canvas edit, so prove the sources again.
  if (canonical(sourceEvidence(snap, store)) !== canonical(sources)) fail(409, "A source in the frame changed. Preview the frame again.");
  const revision = createHash("sha256").update(canonical({ frame: snap.frame, children: snap.children, sources, hashes })).digest("hex");
  return { revision, snap };
}

function renderFailure(e: unknown, signal: AbortSignal): ConnectError {
  if (e instanceof ConnectError) return e;
  if (signal.aborted) return new ConnectError(409, "The review was cancelled.");
  if (e instanceof ExportLimitError && /required frame asset/.test(e.message)) return new ConnectError(422, "A required image, font or video could not be drawn.");
  if (e instanceof ExportUnavailableError) return new ConnectError(503, "No headless browser is available to draw the frame.");
  if (e instanceof ExportBusyError || e instanceof SnapshotLimitError) return new ConnectError(429, "The renderer is busy; try again in a moment.");
  // The preview edge is at most VIEW_MAX_SIDE, under the renderer's edge cap, so a limit here is time or a bad origin.
  if (e instanceof ExportLimitError && /took longer|timed out/.test(e.message)) return new ConnectError(504, "The frame took too long to draw.");
  return new ConnectError(502, "The frame could not be drawn.");
}

/** The capture must be one complete JPEG of the asked size, within the byte cap, with nothing blocked on the page. */
function checkedImage(result: { bytes: Uint8Array; blocked: string[] }, width: number, height: number, scale: number): ReviewPreview["image"] {
  if (result.blocked.length) fail(422, "The frame page tried to load something outside the app, so the preview was refused.");
  if (result.bytes.byteLength > VIEW_MAX_BYTES) fail(413, "The preview came out larger than allowed.");
  const info = inspectImage(result.bytes);
  const near = (a: number, b: number) => Math.abs(a - b) <= 1;
  if (!info || info.mime !== "image/jpeg" || Math.max(info.width, info.height) > VIEW_MAX_SIDE + 1 || !near(info.width, Math.round(width * scale)) || !near(info.height, Math.round(height * scale))) {
    fail(502, "The renderer returned an invalid image.");
  }
  return { mimeType: "image/jpeg", width: info!.width, height: info!.height, data: Buffer.from(result.bytes).toString("base64") };
}

/** What to load and the pixels to ask for: `url` takes the held snapshot's token. */
type Shot = { url: (token: string) => string; width: number; height: number; scale: number; settleVideo?: boolean };

function stillShot(input: ReviewFrameInput, snap: FrameSnapshot): Shot {
  const width = Math.round(snap.frame.width);
  const height = Math.round(snap.frame.height);
  const scale = Math.min(1, VIEW_MAX_SIDE / Math.max(width, height));
  if (Math.round(Math.min(width, height) * scale) < IMAGE_MIN_SIDE) {
    fail(422, "That frame is too narrow to render a review image.");
  }
  return { url: (token) => framePageUrl(input.origin, input.canvasId, input.frameId, undefined, token), width, height, scale };
}

async function capture(input: ReviewFrameInput, snap: FrameSnapshot, { url, width, height, scale, settleVideo }: Shot): Promise<ReviewPreview["image"]> {
  try {
    const token = holdSnapshot(input.canvasId, input.frameId, snap);
    const result = await withHeld(token, () =>
      renderPage(
        { url: url(token), width, height, format: "jpg", scale, quality: 70, javaScript: false, requireLoadedAssets: true, settleVideo },
        { signal: input.signal, limits: VIEW_FRAME_LIMITS },
      ),
    );
    checkCancelled(input.signal);
    return checkedImage({ bytes: new Uint8Array(result.bytes), blocked: result.blocked }, width, height, scale);
  } catch (e) {
    throw renderFailure(e, input.signal);
  }
}

/** One preview JPEG of the frame as its viewer sees it, and the revision it was drawn from. */
export async function renderReviewFrame(input: ReviewFrameInput, read: SnapshotReader = readSnapshot): Promise<{ revision: string; image: ReviewPreview["image"] }> {
  const before = await inspect(input, read);
  const image = await capture(input, before.snap, stillShot(input, before.snap));
  const after = await inspect(input, read);
  if (after.revision !== before.revision) fail(409, "The frame changed while it was being drawn; preview it again.");
  return { revision: before.revision, image };
}

/**
 * One JPEG of the frame at each of `timesMs` (the /export/frame-motion page, `size` CSS px, scale 1), with the same
 * proofs as a still before and after the capture, over every child that can be seen during the animation.
 */
export async function renderFrameMotion(input: ReviewFrameInput, read: SnapshotReader, timesMs: readonly number[], size: { width: number; height: number }): Promise<{ revision: string; image: ReviewPreview["image"] }> {
  const before = await inspect(input, read, intervalSnapshot);
  const url = (token: string) => frameMotionPageUrl(input.origin, input.canvasId, input.frameId, timesMs, token);
  const settleVideo = before.snap.children.some((n) => n.type === "layer" && n.mediaKind === "video");
  const image = await capture(input, before.snap, { url, ...size, scale: 1, settleVideo });
  const after = await inspect(input, read, intervalSnapshot);
  if (after.revision !== before.revision) fail(409, "The frame changed while it was being drawn; preview it again.");
  return { revision: before.revision, image };
}

/** Refuse (409) unless the frame, its sources and their rights are still what `revision` was drawn from. No render. */
export async function assertReviewCurrent(input: ReviewFrameInput, revision: string): Promise<void> {
  const now = await inspect(input);
  if (now.revision !== revision) fail(409, "The frame has changed since it was previewed; preview it again before sharing.");
}
