/**
 * Linked crops (team request #5): a box of a saved still becomes its own derived user item.
 *
 * The source is the item's own local still (`payload.media` of an image item, library or authorized store media). A
 * remote ref, a cover fallback, raw SVG, GIF and any type other than png, jpeg or webp are refused. The file is copied
 * into a private temp folder under a fixed name, its type is read from its bytes, and ImageMagick reads it through an
 * explicit coder prefix (execFile, absolute binary, fixed argv, no shell, resource limits, timeout, minimal env).
 * Coordinates are natural pixels after EXIF orientation. The crop is stored as a new PNG upload; the original bytes
 * and records are never written. Rights, source and links are copied verbatim from the parent, so a crop of a crop
 * keeps them. Derived items cannot be PATCHed (applyItemPatch accepts origin "user" only), so they stay restricted.
 * After the last await the source item, its file and the board are checked again; the write is one transaction and
 * a failure removes the new file.
 */
import { execFile } from "node:child_process";
import { existsSync, rmSync, statSync } from "node:fs";
import { copyFile, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { MADE_BOARD_ID, StashItemSchema, UPLOAD_MAX_BYTES, type MediaRef, type StashItem } from "@stash/schema";
import {
  buildUserItem,
  dataHome,
  getLibrary,
  MediaPathError,
  resolveAuthorizedStoreMedia,
  resolveMediaPath,
  saveUpload,
  sniffUpload,
  UploadError,
  workspaceMediaPath,
  type Store,
} from "@stash/data";
import { CROP_MIN_SIDE } from "../crop";
import { findItem } from "./catalog";

const px = z.number().int().nonnegative().max(1_000_000);
export const CropInputSchema = z.strictObject({
  x: px,
  y: px,
  width: px.positive(),
  height: px.positive(),
  sourceWidth: px.positive(),
  sourceHeight: px.positive(),
  sourceUpdatedAt: z.string().max(64).nullable().optional(),
  boardId: z.string().min(1).max(200).optional(),
});
export type CropInput = z.infer<typeof CropInputSchema>;

/** Largest source still that is decoded (pixels after ping, before any full decode). */
export const CROP_MAX_SOURCE_PIXELS = 64_000_000;
/** Largest source file that is copied and decoded. */
export const CROP_MAX_SOURCE_BYTES = 100 * 1024 * 1024;
/** Crops that may decode at the same time on this server; more answer 429. */
export const CROP_MAX_RUNNING = 2;
const MAGICK_TIMEOUT_MS = 20_000;
const MAGICK_CANDIDATES = ["/opt/homebrew/bin/magick", "/usr/local/bin/magick", "/usr/bin/magick"];
const CODERS: Record<string, "png" | "jpeg" | "webp"> = { "image/png": "png", "image/jpeg": "jpeg", "image/webp": "webp" };

export class CropError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface CropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}
/** The image work, injectable for tests. Paths are the private temp copies; `coder` is the sniffed type. */
export interface CropDecoder {
  /** Width and height after EXIF orientation, without a full decode. */
  probe(file: string, coder: string, signal?: AbortSignal): Promise<{ width: number; height: number }>;
  /** Write the oriented crop as PNG to `out`. */
  crop(file: string, coder: string, rect: CropRect, out: string, signal?: AbortSignal): Promise<void>;
}

/** The installed ImageMagick 7 binary (fixed locations only), or null. */
export function resolveMagick(exists: (p: string) => boolean = existsSync): string | null {
  return MAGICK_CANDIDATES.find((p) => exists(p)) ?? null;
}

const SWAPS = new Set(["LeftTop", "RightTop", "RightBottom", "LeftBottom"]);
const LIMITS = ["-limit", "memory", "256MiB", "-limit", "map", "512MiB", "-limit", "disk", "1GiB", "-limit", "area", "128MP",
  "-limit", "width", "32KP", "-limit", "height", "32KP", "-limit", "time", "20", "-limit", "thread", "2"];

/** ImageMagick decoder. A null binary answers 503 on use. */
export function magickDecoder(bin: string | null): CropDecoder {
  const run = (args: string[], tmp: string, signal?: AbortSignal) =>
    new Promise<string>((resolve, reject) => {
      if (!bin) return reject(new CropError(503, "no image decoder on this server (ImageMagick 7 is not installed)"));
      execFile(
        bin,
        args,
        {
          timeout: MAGICK_TIMEOUT_MS,
          killSignal: "SIGKILL",
          signal,
          cwd: tmp,
          env: { PATH: "/usr/bin:/bin", MAGICK_TEMPORARY_PATH: tmp } as unknown as NodeJS.ProcessEnv,
          maxBuffer: 64 * 1024,
        },
        (err, stdout) => (err ? reject(err) : resolve(String(stdout))),
      );
    });
  const dirOf = (file: string) => file.slice(0, file.lastIndexOf("/"));
  return {
    async probe(file, coder, signal) {
      const out = await run(["identify", ...LIMITS, "-ping", "-format", "%w %h %[orientation]\\n", `${coder}:${file}[0]`], dirOf(file), signal);
      const m = /^(\d+) (\d+) (\S*)/.exec(out.trim());
      if (!m) throw new CropError(422, "the source image could not be read");
      const w = Number(m[1]);
      const h = Number(m[2]);
      return SWAPS.has(m[3]!) ? { width: h, height: w } : { width: w, height: h };
    },
    async crop(file, coder, r, out, signal) {
      await run(
        // Browser coordinates start at the first visible pixel, ignoring virtual page offsets.
        [...LIMITS, `${coder}:${file}[0]`, "-auto-orient", "+repage", "-crop", `${r.width}x${r.height}+${r.x}+${r.y}`, "+repage",
          "+profile", "!icc,*", "-define", "png:exclude-chunks=date,time", `png:${out}`],
        dirOf(file),
        signal,
      );
    },
  };
}

let running = 0;

/** Best effort for uploads. Like crop, probe only a private copy with a byte-verified coder. */
export async function uploadDimensions(store: Store, path: string, signal: AbortSignal) {
  const bin = resolveMagick();
  if (!bin || running >= CROP_MAX_RUNNING) return null;
  running++;
  let tmp: string | undefined;
  try {
    const source = resolveAuthorizedStoreMedia(store, path);
    if (source.size > CROP_MAX_SOURCE_BYTES) return null;
    tmp = await mkdtemp(join(tmpdir(), "stash-probe-"));
    const file = join(tmp, "source");
    await copyFile(source.path, file);
    const type = sniffUpload(await readFile(file));
    if (!type || type.kind !== "image") return null;
    const coder = CODERS[type.mime] ?? (type.ext === "gif" || type.ext === "avif" ? type.ext : null);
    if (!coder) return null;
    const { width, height } = await magickDecoder(bin).probe(file, coder, signal);
    return width > 0 && height > 0 && width <= 100_000 && height <= 100_000 ? { width, height } : null;
  } catch {
    // Older callers can still create the item when the optional decoder cannot read it.
    return null;
  } finally {
    running--;
    if (tmp) await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }
}

export interface CropResult {
  item: StashItem;
}

type LocalRef = Exclude<MediaRef, { root: "remote" }>;

/** The local still behind an image item's own media. Never a cover fallback, never remote. */
function sourceRef(item: StashItem): LocalRef {
  if (item.kind !== "image") throw new CropError(422, "only still images can be cropped");
  const ref = (item.payload as { media: MediaRef }).media;
  if (ref.root === "remote") throw new CropError(422, "the original is remote; only a local still can be cropped");
  return ref;
}

function resolveRef(ref: LocalRef, store: Store): { path: string; mime: string; size: number } {
  try {
    return ref.root === "library" ? resolveMediaPath(dataHome(), ref.path) : resolveAuthorizedStoreMedia(store, ref.path);
  } catch (e) {
    if (e instanceof MediaPathError && e.status === 415) throw new CropError(422, "the original is not a png, jpeg or webp still");
    throw new CropError(404, "the original file was not found");
  }
}

function checkBoard(store: Store, boardId: string | undefined): void {
  if (boardId === undefined) return;
  if (boardId === MADE_BOARD_ID) throw new CropError(409, "the Made board fills itself: save the crop to another board");
  if (!store.getBoard(boardId)) {
    if (getLibrary().board(boardId)) throw new CropError(403, `board ${boardId} is a read-only library board; save to a user board`);
    throw new CropError(404, "unknown user board");
  }
}

const sameRef = (a: MediaRef, b: MediaRef) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Crop `itemId` and save the result as a derived user item (and to `boardId` when given). Throws CropError for every
 * refusal; anything else is a 500 for the route.
 */
export async function cropItem(store: Store, itemId: string, input: CropInput, decoder: CropDecoder, signal?: AbortSignal): Promise<CropResult> {
  const original = findItem(itemId, store);
  if (!original) throw new CropError(404, "not found");
  const ref = sourceRef(original);
  const library = original.provenance.origin === "library";
  if (original.updatedAt !== input.sourceUpdatedAt && !(library && input.sourceUpdatedAt === undefined)) {
    throw new CropError(409, library
      ? "library item: omit sourceUpdatedAt or send sourceUpdatedAt: null"
      : "the original changed; reload it and send its updatedAt as sourceUpdatedAt");
  }
  checkBoard(store, input.boardId);
  const { x, y, width, height, sourceWidth, sourceHeight } = input;
  if (width < CROP_MIN_SIDE || height < CROP_MIN_SIDE) throw new CropError(400, `a crop is at least ${CROP_MIN_SIDE} px on each side`);
  if (x + width > sourceWidth || y + height > sourceHeight) throw new CropError(400, "the crop is outside the image");
  const resolved = resolveRef(ref, store);
  if (!CODERS[resolved.mime]) throw new CropError(422, "the original is not a png, jpeg or webp still");
  if (resolved.size > CROP_MAX_SOURCE_BYTES) throw new CropError(413, "the original is too large to crop");

  if (running >= CROP_MAX_RUNNING) throw new CropError(429, "other crops are running; try again in a moment");
  running++;
  const tmp = await mkdtemp(join(tmpdir(), "stash-crop-")).catch((e) => {
    running--;
    throw e;
  });
  let bytes: Uint8Array;
  let before: { size: number; mtimeMs: number; ino: number };
  try {
    const st = await stat(resolved.path);
    before = { size: st.size, mtimeMs: st.mtimeMs, ino: st.ino };
    const file = join(tmp, "source");
    await copyFile(resolved.path, file);
    if ((await stat(file)).size > CROP_MAX_SOURCE_BYTES) throw new CropError(413, "the original is too large to crop");
    // The coder comes from the bytes, never from the name: magick then cannot pick SVG, MVG or a delegate by content.
    const sniffed = sniffUpload(new Uint8Array(await readFile(file)));
    const coder = sniffed ? CODERS[sniffed.mime] : undefined;
    if (!coder) throw new CropError(422, "the original is not a png, jpeg or webp still");
    let dims: { width: number; height: number };
    try {
      dims = await decoder.probe(file, coder, signal);
    } catch (e) {
      throw e instanceof CropError ? e : new CropError(422, "the source image could not be read");
    }
    if (dims.width * dims.height > CROP_MAX_SOURCE_PIXELS) throw new CropError(413, "the original has too many pixels to crop");
    if (dims.width !== sourceWidth || dims.height !== sourceHeight) {
      throw new CropError(409, `the original is ${dims.width} x ${dims.height} px after orientation; crop again on the current image`);
    }
    const out = join(tmp, "crop.png");
    try {
      await decoder.crop(file, coder, { x, y, width, height }, out, signal);
    } catch (e) {
      throw e instanceof CropError ? e : new CropError(422, "the crop could not be made");
    }
    if ((await stat(out)).size > UPLOAD_MAX_BYTES) throw new CropError(413, "the crop is too large to store");
    bytes = new Uint8Array(await readFile(out));
    const made = await decoder.probe(out, "png", signal);
    if (made.width !== width || made.height !== height) throw new CropError(422, "the crop could not be made at the requested size");
  } finally {
    running--;
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }

  // No await from here to the commit: the checks below see the state the write lands on.
  const now = findItem(itemId, store);
  if (!now || now.updatedAt !== original.updatedAt || !sameRef(sourceRef(now), ref)) {
    throw new CropError(409, "the original changed while it was cropped; crop again");
  }
  const again = resolveRef(ref, store);
  const st = statNow(again.path);
  if (!st || st.size !== before.size || st.mtimeMs !== before.mtimeMs || st.ino !== before.ino) {
    throw new CropError(409, "the original file changed while it was cropped; crop again");
  }
  checkBoard(store, input.boardId);

  let path: string | null = null;
  try {
    return store.transaction(() => {
      path = saveUpload(bytes, store).path;
      const item = derivedItem(original, path, input);
      store.putItem(item);
      if (input.boardId) store.addSaves(input.boardId, [item.id]);
      return { item };
    });
  } catch (e) {
    if (path) removeStoreFile(store, path);
    if (e instanceof UploadError) throw new CropError(e.status, e.status === 413 ? "the crop is too large to store" : e.message);
    throw e;
  }
}

function statNow(p: string): { size: number; mtimeMs: number; ino: number } | null {
  try {
    const s = statSync(p);
    return { size: s.size, mtimeMs: s.mtimeMs, ino: s.ino };
  } catch {
    return null;
  }
}
function removeStoreFile(store: Store, path: string): void {
  try {
    rmSync(workspaceMediaPath(store.scope, path), { force: true });
  } catch (e) {
    console.warn(`stash: could not remove crop upload ${path}:`, e);
  }
}

/** The crop as an item: derived from the parent, with the parent's rights, source and links. */
function derivedItem(parent: StashItem, path: string, input: CropInput): StashItem {
  const built = buildUserItem({
    kind: "image",
    title: `${parent.title || "Untitled"} (crop)`.slice(0, 300),
    tags: parent.tags,
    ...(parent.referenceType ? { referenceType: parent.referenceType } : {}),
    payload: { media: { root: "store", path }, width: input.width, height: input.height },
  } as Parameters<typeof buildUserItem>[0]);
  const rootItemId = typeof parent.provenance.sourceMeta.cropOfItemId === "string" ? parent.provenance.sourceMeta.cropOfItemId : parent.id;
  return StashItemSchema.parse({
    ...built,
    links: parent.links,
    rights: parent.rights,
    provenance: {
      origin: "derived",
      source: parent.provenance.source,
      sourceUrl: parent.provenance.sourceUrl,
      packetPath: null,
      packetType: null,
      run: parent.provenance.run,
      derivedFrom: { itemId: parent.id, part: null },
      // The library items a make used stay credited on its crops. Parent sourceMeta is not copied: it holds Saver
      // token and replay ids (ext-server/saves.ts) that must match only the original save.
      ...(parent.provenance.madeFrom ? { madeFrom: parent.provenance.madeFrom } : {}),
      sourceMeta: {
        crop: { x: input.x, y: input.y, width: input.width, height: input.height, sourceWidth: input.sourceWidth, sourceHeight: input.sourceHeight },
        cropOfItemId: rootItemId,
      },
    },
  });
}
