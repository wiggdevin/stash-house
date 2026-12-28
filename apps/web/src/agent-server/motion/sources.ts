/** Where a project's video and pictures come from, besides a file: an item of the library or a board, or a link. Always a copy of the file. */
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dataHome, getStore, MediaPathError, resolveAuthorizedStoreMedia, resolveMediaPath, workspaceMediaPath, type MotionStore } from "@stash/data";
import sharp from "sharp";
import { UPLOAD_MAX_BYTES, type MediaRef, type StoreScope } from "@stash/schema";
import { OWNER_UI_SLOT } from "@/app/api/uploads/from-url/handler";
import { checkImageBytes, FetchRefused, fetchPublicVideo, takeFetchSlot, type FetchDeps } from "@/assistant-server/fetch-image";
import { findItem } from "@/library/server/catalog";
import { SHEET_MAX_BYTES, SHEET_SIDE } from "./frames";

export interface MotionVideo { bytes: Uint8Array; name: string }
/** A video or a picture that is not taken, with the sentence the person sees. */
export class MotionVideoError extends Error { constructor(readonly code: string, message: string) { super(message); this.name = "MotionVideoError"; } }

const SAVE_IT = "Download the video, then add the file.";
/** The library's own switch for fetching by address counts here too. */
export const linksOn = (): boolean => process.env.STASH_ASSISTANT_SAVE_URL === "1";
export async function videoFromLink(address: string, signal: AbortSignal, onProgress: (ratio: number | null) => void, deps: FetchDeps = {}): Promise<MotionVideo> {
  if (!linksOn()) throw new MotionVideoError("links_off", `Fetching from a link is switched off here. ${SAVE_IT}`);
  const give = takeFetchSlot(OWNER_UI_SLOT);
  if (!give) throw new MotionVideoError("busy", "Two links are already being fetched. Wait for one to finish, then try again.");
  try { return await fetchPublicVideo(address, { ...deps, signal, onProgress }); }
  catch (e) {
    if (!(e instanceof FetchRefused)) throw e;
    if (e.reason === "sign_in") throw new MotionVideoError("sign_in", `This link needs a sign-in, or its site does not let other programs open it. ${SAVE_IT}`);
    if (e.reason === "page") throw new MotionVideoError("not_video", `This link opens a web page, not a video file. ${SAVE_IT}`);
    throw new MotionVideoError("link", `This link could not be fetched: ${e.message}.`);
  } finally { give(); }
}

export async function videoFromItem(scope: StoreScope, id: string, signal: AbortSignal, onProgress: (ratio: number | null) => void): Promise<MotionVideo> {
  const store = getStore(scope), item = findItem(id, store);
  if (!item) throw new MotionVideoError("missing", "This item is not in your library any more.");
  const media: MediaRef | null = item.kind === "video" || item.kind === "motion" ? item.payload.media : null;
  if (!media) throw new MotionVideoError("not_video", "This item has no video. Choose another one.");
  if (media.root === "remote") return { ...(await videoFromLink(media.url, signal, onProgress)), name: item.title };
  try {
    const file = media.root === "library" ? resolveMediaPath(dataHome(), media.path) : resolveAuthorizedStoreMedia(store, media.path);
    if (file.size > UPLOAD_MAX_BYTES) throw new MotionVideoError("too_large", "This video is over 200 MB. Use a smaller one.");
    return { bytes: new Uint8Array(await readFile(file.path, { signal })), name: item.title };
  } catch (e) { throw e instanceof MediaPathError || (e as NodeJS.ErrnoException).code === "ENOENT" ? new MotionVideoError("missing", "The video file of this item was not found.") : e; }
}

/** A still picture that shows how the piece should look. */
export async function checkLook(bytes: Uint8Array): Promise<void> {
  try { checkImageBytes(bytes); await lookJpeg(bytes); } catch (e) {
    if (!(e instanceof FetchRefused)) throw new MotionVideoError("not_picture", "This picture could not be read. It may be damaged.");
    throw new MotionVideoError("not_picture", e.message.startsWith("not an image") ? "Use a PNG, JPEG, WebP, GIF or AVIF picture for the look." : "This picture is too large. Use one under 100 megapixels.");
  }
}
/** The pictures for the look that a project has now, as a model gets them. The files are read in this very step, so one that is taken away later is still in what a run began with. */
export async function looksNow(scope: StoreScope, store: MotionStore, projectId: string): Promise<Buffer[]> {
  const files = store.looks(projectId).map((l) => readFileSync(workspaceMediaPath(scope, l.file)));
  return Promise.all(files.map(lookJpeg));
}
/** The picture as a model gets it: no larger than it can use, in the one format every provider takes. */
export async function lookJpeg(bytes: Uint8Array): Promise<Buffer> {
  const small = sharp(bytes, { limitInputPixels: 100_000_000 }).rotate().resize(SHEET_SIDE, SHEET_SIDE, { fit: "inside", withoutEnlargement: true }).flatten({ background: "#ffffff" });
  for (const quality of [84, 70, 50]) { const jpeg = await small.clone().jpeg({ quality }).toBuffer(); if (jpeg.length <= SHEET_MAX_BYTES) return jpeg; }
  return small.clone().resize(900, 900, { fit: "inside" }).jpeg({ quality: 60 }).toBuffer();
}
