import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import sharp from "sharp";
import { dataHome, getStore as scopedStore, MediaPathError, resolveAuthorizedStoreMedia, resolveMediaPath, type Store } from "@stash/data";
import type { GenSource, MediaRef, Rights, StashItem, StoreScope } from "@stash/schema";
import { findItem } from "@/library/server/catalog";
import { sniffStill } from "@/library/server/media-preview";
import { AgentHttpError } from "./errors";

const IMAGE_MIMES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/webp", "image/avif", "image/gif"]);
/** Stored formats image providers do not take: sent as a PNG copy (of the first frame, for a GIF). */
const CONVERTED: Readonly<Record<string, "avif" | "gif">> = { "image/avif": "avif", "image/gif": "gif" };
export const VIEW_IMAGE_MIMES = IMAGE_MIMES;
export const VIDEO_MIMES: ReadonlySet<string> = new Set(["image/gif", "video/mp4", "video/webm", "video/quicktime"]);
export interface ResolvedSource { itemId: string; part: string | null; title: string; rights: Rights; file: string; mime: string; }

export const resolveLocalRef = (ref: Exclude<MediaRef, { root: "remote" }>, store: Store) =>
  ref.root === "library" ? resolveMediaPath(dataHome(), ref.path) : resolveAuthorizedStoreMedia(store, ref.path);

export const assetAt = (item: StashItem, part: string) => { const m = /^assets\[(\d+)\]$/.exec(part); return m ? item.assets[Number(m[1])] : undefined; };

function refFor(item: StashItem, part: string | null): MediaRef | null {
  if (part) { const a = assetAt(item, part); return a ? (a.kind === "image" ? a.media : (a.kind === "gif" && (!a.poster || a.poster.root === "remote") ? a.media : (a.poster ?? null))) : part === "cover" ? (item.cover?.media ?? null) : null; }
  const payload = item.payload as Record<string, unknown>;
  if (item.kind === "gif" && (!item.cover || item.cover.media.root === "remote")) return item.payload.media;
  return item.kind === "image" && payload.media && typeof payload.media === "object" ? (payload.media as MediaRef) : (item.cover?.media ?? null);
}

export function resolveVideoMedia(item: StashItem, part: string | null, store: Store): { kind: "local"; file: string; mime: string } | { kind: "remote" } | null {
  const a = part ? assetAt(item, part) : undefined;
  const kind = part ? a?.kind : item.kind;
  const ref = part ? (a && ["video", "gif", "image"].includes(a.kind) ? a.media : null) : (["video", "motion", "gif", "image"].includes(item.kind) ? ((item.payload as { media?: MediaRef | null }).media ?? null) : null);
  if (!ref) return null;
  if (ref.root === "remote") return kind === "image" ? null : { kind: "remote" };
  try { const r = resolveLocalRef(ref, store); return VIDEO_MIMES.has(r.mime) ? { kind: "local", file: r.path, mime: r.mime } : null; } catch { return null; }
}

/** The part that holds an item's own recording, such as the film of a saved site template scrolling. Null for a clip, whose recording is the item itself, and for an item with none on this machine. */
export function recordingOf(item: StashItem, store: Store): string | null {
  if (resolveVideoMedia(item, null, store)) return null;
  const n = item.assets.findIndex((a, i) => (a.kind === "video" || a.kind === "gif") && resolveVideoMedia(item, `assets[${i}]`, store)?.kind === "local");
  return n < 0 ? null : `assets[${n}]`;
}

export function resolveSource(storeScope: StoreScope, src: GenSource): ResolvedSource {
  const store = scopedStore(storeScope), item = findItem(src.itemId, store);
  if (!item) throw new AgentHttpError(404, `source ${src.itemId} not found`, "source_not_found");
  return resolveItemImage(item, src.part ?? null, store);
}

export function resolveItemImage(item: StashItem, part: string | null, store: Store, mimes: ReadonlySet<string> = IMAGE_MIMES): ResolvedSource {
  const ref = refFor(item, part);
  if (!ref) throw new AgentHttpError(422, `source ${item.id}${part ? ` part ${part}` : ""} has no image`, "source_not_image");
  if (ref.root === "remote") throw new AgentHttpError(422, `source ${item.id} is remote media; only library or store files can be sent`, "source_not_image");
  let resolved: { path: string; mime: string };
  try { resolved = resolveLocalRef(ref, store); } catch (e) {
    if (e instanceof MediaPathError && e.status === 415) throw new AgentHttpError(422, `source ${item.id} is not an image`, "source_not_image");
    throw new AgentHttpError(404, `source ${item.id} file not found`, "source_not_found");
  }
  if (!mimes.has(resolved.mime)) {
    const kinds = mimes === IMAGE_MIMES ? "png, jpeg, webp, avif or gif" : [...mimes].map((m) => m.slice("image/".length)).join(", ");
    throw new AgentHttpError(422, `source ${item.id} is not a ${kinds} image`, "source_not_image");
  }
  return { itemId: item.id, part, title: item.title, rights: item.rights, file: resolved.path, mime: resolved.mime };
}

const CONVERT_MAX_PIXELS = 64_000_000, CONVERT_SECONDS = 20, CONVERT_MAX_SIDE = 3072, HEAD_BYTES = 4096;
async function headOf(file: string): Promise<Uint8Array> {
  const f = await open(file, "r");
  try { const { buffer, bytesRead } = await f.read(Buffer.alloc(HEAD_BYTES), 0, HEAD_BYTES, 0); return buffer.subarray(0, bytesRead); } finally { await f.close(); }
}

/**
 * Width and height as displayed, or null when they cannot be read. An AVIF or GIF has to be converted before it is sent,
 * so one that cannot be (corrupt, animated, too large, another format under that name) is refused here, before a price.
 */
export async function sourceShape(source: ResolvedSource): Promise<{ width: number; height: number } | null> {
  const format = CONVERTED[source.mime], refuse = (why: string) => new AgentHttpError(422, `source ${source.itemId} ${why}`, "source_not_image");
  let size: { width?: number; height?: number } = {}, animated = false;
  try {
    const found = format && sniffStill(await headOf(source.file));
    // The file's own brands say it: sharp opens an animated AVIF as one page, or not at all. More than one page is no
    // sign of it, since older encoders count the tiles of a single large picture.
    if (format === "avif" && found === "animated") animated = true;
    else if (found !== format) throw new Error(`not a readable ${format}`);
    else size = (await sharp(source.file, { limitInputPixels: false }).metadata()).autoOrient;
  } catch { if (format) throw refuse(`is ${format === "avif" ? "an avif" : "a gif"} image that could not be read`); return null; }
  if (animated) throw refuse("is an animated avif image; use a still one");
  if (!size.width || !size.height) return null;
  if (format && size.width * size.height > CONVERT_MAX_PIXELS) throw refuse(`is ${format === "avif" ? "an avif" : "a gif"} image over ${CONVERT_MAX_PIXELS / 1e6} megapixels`);
  return { width: size.width, height: size.height };
}

export const sourceApproval = (sources: readonly ResolvedSource[], digests: readonly string[]) => JSON.stringify(sources.map((s, i) => [s.file, digests[i], s.rights]));
export const sourceDigests = (sources: readonly ResolvedSource[]): Promise<string[]> =>
  Promise.all(sources.map(async (s) => { const h = createHash("sha256"); for await (const chunk of createReadStream(s.file)) h.update(chunk); return h.digest("hex"); }));

/**
 * Image providers do not take AVIF or GIF, so the private copy of one is sent as a PNG, at most CONVERT_MAX_SIDE on its long side
 * to stay under their upload limits. Call it on a snapshot whose digests have been checked against the approval.
 */
export async function providerCopies(sources: readonly ResolvedSource[]): Promise<ResolvedSource[]> {
  const ready: ResolvedSource[] = [];
  for (const source of sources) {
    const format = CONVERTED[source.mime];
    if (!format) { ready.push(source); continue; }
    const file = `${source.file}.png`;
    try {
      await sharp(source.file, { limitInputPixels: CONVERT_MAX_PIXELS, failOn: "error" }).timeout({ seconds: CONVERT_SECONDS }).autoOrient()
        .resize({ width: CONVERT_MAX_SIDE, height: CONVERT_MAX_SIDE, fit: "inside", withoutEnlargement: true }).toColourspace("srgb").png().toFile(file);
    } catch { throw new AgentHttpError(422, `source ${source.itemId} is ${format === "avif" ? "an avif" : "a gif"} image that could not be read`, "source_not_image"); }
    ready.push({ ...source, file, mime: "image/png" });
  }
  return ready;
}

export async function snapshotSources(sources: readonly ResolvedSource[]) {
  const dir = await mkdtemp(join(tmpdir(), "stash-gen-sources-"));
  const cleanup = () => rm(dir, { recursive: true, force: true }).catch(() => console.warn("[generate] could not remove source snapshot"));
  try {
    const copied: ResolvedSource[] = [];
    for (const [i, source] of sources.entries()) {
      const folder = join(dir, String(i)), file = join(folder, basename(source.file));
      await mkdir(folder); await copyFile(source.file, file);
      copied.push({ ...source, file });
    }
    return { sources: copied, digests: await sourceDigests(copied), cleanup };
  } catch (error) { await cleanup(); throw error; }
}
