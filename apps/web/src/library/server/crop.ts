import { execFile } from "node:child_process";
import { existsSync, rmSync, statSync } from "node:fs";
import { copyFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { z } from "zod";
import { MADE_BOARD_ID, StashItemSchema, UPLOAD_MAX_BYTES, type MediaRef, type StashItem } from "@stash/schema";
import { buildUserItem, dataHome, getLibrary, MediaPathError, resolveAuthorizedStoreMedia, resolveMediaPath, saveUpload, sniffUpload, UploadError, workspaceMediaPath, type Store } from "@stash/data";
import { CROP_MIN_SIDE } from "../crop";
import { findItem } from "./catalog";

const px = z.number().int().nonnegative().max(1_000_000);
export const CropInputSchema = z.strictObject({
  x: px, y: px, width: px.positive(), height: px.positive(), sourceWidth: px.positive(), sourceHeight: px.positive(),
  sourceUpdatedAt: z.string().max(64).nullable().optional(), boardId: z.string().min(1).max(200).optional(),
});
export type CropInput = z.infer<typeof CropInputSchema>;

export const CROP_MAX_SOURCE_BYTES = 100 * 1024 * 1024;
const CROP_MAX_SOURCE_PIXELS = 64_000_000, CROP_MAX_RUNNING = 2;
const MAGICK_CANDIDATES = ["/opt/homebrew/bin/magick", "/usr/local/bin/magick", "/usr/bin/magick"];
const CODERS: Record<string, "png" | "jpeg" | "webp" | "avif"> = { "image/png": "png", "image/jpeg": "jpeg", "image/webp": "webp", "image/avif": "avif" };
const SWAPS = new Set(["LeftTop", "RightTop", "RightBottom", "LeftBottom"]);
const LIMITS = ["-limit", "memory", "256MiB", "-limit", "map", "512MiB", "-limit", "disk", "1GiB", "-limit", "area", "128MP", "-limit", "width", "32KP", "-limit", "height", "32KP", "-limit", "time", "20", "-limit", "thread", "2"];

export class CropError extends Error { constructor(readonly status: number, message: string) { super(message); } }
export interface CropDecoder {
  probe(file: string, coder: string, signal?: AbortSignal): Promise<{ width: number; height: number }>;
  crop(file: string, coder: string, rect: { x: number; y: number; width: number; height: number }, out: string, signal?: AbortSignal): Promise<void>;
}
export const resolveMagick = (exists: (p: string) => boolean = existsSync): string | null => MAGICK_CANDIDATES.find((p) => exists(p)) ?? null;

const dirOf = (file: string) => file.slice(0, file.lastIndexOf("/"));
/** ImageMagick with bounded memory, pixels and time, in `tmp` only. */
const magickRunner = (bin: string | null) => (args: string[], tmp: string, signal?: AbortSignal) => new Promise<string>((resolve, reject) => {
    if (!bin) return reject(new CropError(503, "no image decoder on this server (ImageMagick 7 is not installed)"));
    execFile(bin, args, { timeout: 20_000, killSignal: "SIGKILL", signal, cwd: tmp, env: { PATH: "/usr/bin:/bin", MAGICK_TEMPORARY_PATH: tmp } as unknown as NodeJS.ProcessEnv, maxBuffer: 64 * 1024 }, (err, out) => (err ? reject(err) : resolve(String(out))));
});

export function magickDecoder(bin: string | null): CropDecoder {
  const run = magickRunner(bin);
  return {
    async probe(file, coder, signal) {
      const m = /^(\d+) (\d+) (\S*)/.exec((await run(["identify", ...LIMITS, "-ping", "-format", "%w %h %[orientation]\\n", `${coder}:${file}[0]`], dirOf(file), signal)).trim());
      if (!m) throw new CropError(422, "the source image could not be read");
      const [w, h] = [Number(m[1]), Number(m[2])];
      return SWAPS.has(m[3]!) ? { width: h, height: w } : { width: w, height: h };
    },
    async crop(file, coder, r, out, signal) {
      await run([...LIMITS, `${coder}:${file}[0]`, "-auto-orient", "+repage", "-crop", `${r.width}x${r.height}+${r.x}+${r.y}`, "+repage", "+profile", "!icc,*", "-define", "png:exclude-chunks=date,time", `png:${out}`], dirOf(file), signal);
    },
  };
}

let running = 0;
/** Whether a conversion would be refused right now, so a route can say so before it reads a large body. */
export const conversionBusy = (): boolean => running >= CROP_MAX_RUNNING;
const BUSY = "other pictures are being converted; try again in a moment";
export const busyError = () => new CropError(429, BUSY);

/** Picture formats a browser or image provider does not read, by their first bytes. */
export function foreignStill(b: Uint8Array): "heic" | "tiff" | "bmp" | null {
  const text = (from: number, to: number) => String.fromCharCode(...b.subarray(from, to));
  if (b.length < 16) return null;
  if (text(4, 8) === "ftyp" && /^(heic|heix|heim|heis|mif1|msf1)$/.test(text(8, 12))) return "heic";
  if (["II*\0", "MM\0*"].includes(text(0, 4))) return "tiff";
  return text(0, 2) === "BM" ? "bmp" : null;
}
/** The sRGB profile that sharp carries, for ImageMagick to convert to. */
const srgbProfile = async () => (await sharp(await sharp({ create: { width: 1, height: 1, channels: 3, background: "#000" } }).withIccProfile("srgb").png().toBuffer()).metadata()).icc!;
/**
 * A HEIC, TIFF or BMP picture (its first image) as a JPEG, or a PNG when it has transparency: upright, full size, with
 * its colour profile and without its other metadata (a phone photo holds its location). Nothing is stored.
 */
export async function convertStill(bytes: Uint8Array, signal?: AbortSignal, bin = resolveMagick()): Promise<{ bytes: Uint8Array; ext: "jpg" | "png"; mime: "image/jpeg" | "image/png" }> {
  const coder = foreignStill(bytes);
  if (!coder) throw new CropError(415, "only heic, tiff and bmp pictures are converted");
  if (bytes.length > CROP_MAX_SOURCE_BYTES) throw new CropError(413, "the picture is too large to convert");
  if (conversionBusy()) throw busyError();
  running++;
  let tmp: string | undefined;
  try {
    const dir = (tmp = await mkdtemp(join(tmpdir(), "stash-convert-"))), file = join(dir, "source"), run = magickRunner(bin);
    await writeFile(file, bytes);
    const size = await magickDecoder(bin).probe(file, coder, signal);
    if (size.width * size.height > CROP_MAX_SOURCE_PIXELS) throw new CropError(413, "the picture has too many pixels to convert");
    const [solid, space] = (await run(["identify", ...LIMITS, "-format", "%[opaque] %[colorspace]\\n", `${coder}:${file}[0]`], dir, signal)).trim().split(" "), opaque = solid!.toLowerCase() === "true";
    const grey = /^(Linear)?Gray$/i.test(space ?? ""), ext = opaque ? "jpg" : "png", out = join(dir, `out.${ext}`);
    // Print colours (a CMYK TIFF) become screen colours: a CMYK JPEG or PNG is not shown right everywhere.
    const colours = grey || /^s?RGB$/i.test(space ?? "") ? ["+profile", "!icc,*"] : ["-colorspace", "sRGB", "+profile", "*"];
    // The type is said: a TIFF that keeps its colours in separate planes is otherwise written as a grey JPEG.
    const convert = (through: string[]) => run([...LIMITS, `${coder}:${file}[0]`, "-auto-orient", "+repage", ...through, ...colours, ...(opaque ? [...(grey ? [] : ["-type", "TrueColor"]), "-quality", "93", `jpeg:${out}`] : [`png:${out}`])], dir, signal);
    // A print profile in the picture says how its inks look. Another kind there (some tools leave the RGB one on CMYK
    // pixels) would turn the colours round, and a damaged one is passed over.
    const held = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);
    if (/^CMYK/i.test(space ?? "") && (held.includes("CMYKLab ") || held.includes("CMYKXYZ "))) {
      const profile = join(dir, "srgb.icc");
      await writeFile(profile, await srgbProfile());
      await convert(["-profile", `icc:${profile}`]).catch((e) => { if (signal?.aborted) throw e; return convert([]); });
    } else await convert([]);
    return { bytes: new Uint8Array(await readFile(out)), ext, mime: opaque ? "image/jpeg" : "image/png" };
  } catch (e) { throw e instanceof CropError ? e : new CropError(422, "the picture could not be read"); }
  finally { running--; if (tmp) await rm(tmp, { recursive: true, force: true }).catch(() => undefined); }
}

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
    const coder = type?.kind === "image" ? (CODERS[type.mime] ?? (type.ext === "gif" ? type.ext : null)) : null;
    if (!coder) return null;
    const { width, height } = await magickDecoder(bin).probe(file, coder, signal);
    return width > 0 && height > 0 && width <= 100_000 && height <= 100_000 ? { width, height } : null;
  } catch { return null; } finally {
    running--;
    if (tmp) await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }
}

type LocalRef = Exclude<MediaRef, { root: "remote" }>;
function sourceRef(item: StashItem): LocalRef {
  if (item.kind !== "image") throw new CropError(422, "only still images can be cropped");
  const ref = (item.payload as { media: MediaRef }).media;
  if (ref.root === "remote") throw new CropError(422, "the original is remote; only a local still can be cropped");
  return ref;
}

function resolveRef(ref: LocalRef, store: Store): { path: string; mime: string; size: number } {
  try { return ref.root === "library" ? resolveMediaPath(dataHome(), ref.path) : resolveAuthorizedStoreMedia(store, ref.path); }
  catch (e) { throw e instanceof MediaPathError && e.status === 415 ? new CropError(422, "the original is not a png, jpeg, webp or avif still") : new CropError(404, "the original file was not found"); }
}

function checkBoard(store: Store, boardId: string | undefined): void {
  if (boardId === undefined) return;
  if (boardId === MADE_BOARD_ID) throw new CropError(409, "the Made board fills itself: save the crop to another board");
  if (!store.getBoard(boardId)) throw getLibrary().board(boardId) ? new CropError(403, `board ${boardId} is a read-only library board; save to a user board`) : new CropError(404, "unknown user board");
}

export async function cropItem(store: Store, itemId: string, input: CropInput, decoder: CropDecoder, signal?: AbortSignal): Promise<{ item: StashItem }> {
  const original = findItem(itemId, store);
  if (!original) throw new CropError(404, "not found");
  const ref = sourceRef(original), library = original.provenance.origin === "library";
  if (original.updatedAt !== input.sourceUpdatedAt && !(library && input.sourceUpdatedAt === undefined)) {
    throw new CropError(409, library ? "library item: omit sourceUpdatedAt or send sourceUpdatedAt: null" : "the original changed; reload it and send its updatedAt as sourceUpdatedAt");
  }
  checkBoard(store, input.boardId);
  const { x, y, width, height, sourceWidth, sourceHeight } = input;
  if (width < CROP_MIN_SIDE || height < CROP_MIN_SIDE) throw new CropError(400, `a crop is at least ${CROP_MIN_SIDE} px on each side`);
  if (x + width > sourceWidth || y + height > sourceHeight) throw new CropError(400, "the crop is outside the image");
  const resolved = resolveRef(ref, store);
  if (!CODERS[resolved.mime]) throw new CropError(422, "the original is not a png, jpeg, webp or avif still");
  if (resolved.size > CROP_MAX_SOURCE_BYTES) throw new CropError(413, "the original is too large to crop");
  if (running >= CROP_MAX_RUNNING) throw new CropError(429, "other crops are running; try again in a moment");
  running++;
  const tmp = await mkdtemp(join(tmpdir(), "stash-crop-")).catch((e) => { running--; throw e; });
  let bytes: Uint8Array, before: { size: number; mtimeMs: number; ino: number };
  try {
    const st = await stat(resolved.path), file = join(tmp, "source"), out = join(tmp, "crop.png");
    before = { size: st.size, mtimeMs: st.mtimeMs, ino: st.ino };
    await copyFile(resolved.path, file);
    if ((await stat(file)).size > CROP_MAX_SOURCE_BYTES) throw new CropError(413, "the original is too large to crop");
    const coder = CODERS[sniffUpload(new Uint8Array(await readFile(file)))?.mime ?? ""];
    if (!coder) throw new CropError(422, "the original is not a png, jpeg, webp or avif still");
    const dims = await decoder.probe(file, coder, signal).catch((e) => { throw e instanceof CropError ? e : new CropError(422, "the source image could not be read"); });
    if (dims.width * dims.height > CROP_MAX_SOURCE_PIXELS) throw new CropError(413, "the original has too many pixels to crop");
    if (dims.width !== sourceWidth || dims.height !== sourceHeight) throw new CropError(409, `the original is ${dims.width} x ${dims.height} px after orientation; crop again on the current image`);
    await decoder.crop(file, coder, { x, y, width, height }, out, signal).catch((e) => { throw e instanceof CropError ? e : new CropError(422, "the crop could not be made"); });
    if ((await stat(out)).size > UPLOAD_MAX_BYTES) throw new CropError(413, "the crop is too large to store");
    bytes = new Uint8Array(await readFile(out));
    const made = await decoder.probe(out, "png", signal);
    if (made.width !== width || made.height !== height) throw new CropError(422, "the crop could not be made at the requested size");
  } finally { running--; await rm(tmp, { recursive: true, force: true }).catch(() => undefined); }

  const now = findItem(itemId, store);
  if (!now || now.updatedAt !== original.updatedAt || JSON.stringify(sourceRef(now)) !== JSON.stringify(ref)) throw new CropError(409, "the original changed while it was cropped; crop again");
  let st: { size: number; mtimeMs: number; ino: number } | null = null;
  try { const s = statSync(resolveRef(ref, store).path); st = { size: s.size, mtimeMs: s.mtimeMs, ino: s.ino }; } catch { st = null; }
  if (!st || st.size !== before.size || st.mtimeMs !== before.mtimeMs || st.ino !== before.ino) throw new CropError(409, "the original file changed while it was cropped; crop again");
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
    if (path) try { rmSync(workspaceMediaPath(store.scope, path), { force: true }); } catch (err) { console.warn(`stash: could not remove crop upload ${path}:`, err); }
    if (e instanceof UploadError) throw new CropError(e.status, e.status === 413 ? "the crop is too large to store" : e.message);
    throw e;
  }
}

function derivedItem(parent: StashItem, path: string, input: CropInput): StashItem {
  const built = buildUserItem({ kind: "image", title: `${parent.title || "Untitled"} (crop)`.slice(0, 300), tags: parent.tags, ...(parent.referenceType ? { referenceType: parent.referenceType } : {}), payload: { media: { root: "store", path }, width: input.width, height: input.height } } as Parameters<typeof buildUserItem>[0]);
  const rootItemId = typeof parent.provenance.sourceMeta.cropOfItemId === "string" ? parent.provenance.sourceMeta.cropOfItemId : parent.id;
  return StashItemSchema.parse({
    ...built, links: parent.links, rights: parent.rights,
    provenance: {
      origin: "derived", source: parent.provenance.source, sourceUrl: parent.provenance.sourceUrl, packetPath: null, packetType: null,
      run: parent.provenance.run, derivedFrom: { itemId: parent.id, part: null }, ...(parent.provenance.madeFrom ? { madeFrom: parent.provenance.madeFrom } : {}),
      sourceMeta: { crop: { x: input.x, y: input.y, width: input.width, height: input.height, sourceWidth: input.sourceWidth, sourceHeight: input.sourceHeight }, cropOfItemId: rootItemId },
    },
  });
}
