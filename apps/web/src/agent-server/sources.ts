import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { dataHome, getStore as scopedStore, MediaPathError, resolveAuthorizedStoreMedia, resolveMediaPath, type Store } from "@stash/data";
import { resolveFfmpeg } from "@stash/maker/clip";
import type { GenSource, MediaRef, Rights, StashItem, StoreScope } from "@stash/schema";
import { findItem } from "@/library/server/catalog";
import { BadMediaError, convertStill, DecoderUnavailableError } from "@/insights-server/pixels";
import { AgentHttpError } from "./errors";

const IMAGE_MIMES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/webp"]);
export const VIEW_IMAGE_MIMES: ReadonlySet<string> = new Set([...IMAGE_MIMES, "image/avif", "image/gif"]);
/** What a picture can be made from. An image provider is never sent AVIF: snapshotSources makes a PNG or JPEG of it. */
const GEN_IMAGE_MIMES: ReadonlySet<string> = new Set([...IMAGE_MIMES, "image/avif"]);
export const VIDEO_MIMES: ReadonlySet<string> = new Set(["image/gif", "video/mp4", "video/webm", "video/quicktime"]);
export interface ResolvedSource { itemId: string; part: string | null; title: string; rights: Rights; file: string; mime: string; }

export const resolveLocalRef = (ref: Exclude<MediaRef, { root: "remote" }>, store: Store) =>
  ref.root === "library" ? resolveMediaPath(dataHome(), ref.path) : resolveAuthorizedStoreMedia(store, ref.path);

const assetAt = (item: StashItem, part: string) => { const m = /^assets\[(\d+)\]$/.exec(part); return m ? item.assets[Number(m[1])] : undefined; };

function refFor(item: StashItem, part: string | null): MediaRef | null {
  if (part) { const a = assetAt(item, part); return a ? (a.kind === "image" ? a.media : (a.poster ?? null)) : part === "cover" ? (item.cover?.media ?? null) : null; }
  const payload = item.payload as Record<string, unknown>;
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

export function resolveSource(storeScope: StoreScope, src: GenSource): ResolvedSource {
  const store = scopedStore(storeScope), item = findItem(src.itemId, store);
  if (!item) throw new AgentHttpError(404, `source ${src.itemId} not found`, "source_not_found");
  return resolveItemImage(item, src.part ?? null, store, GEN_IMAGE_MIMES);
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
    const kinds = mimes === IMAGE_MIMES ? "png, jpeg or webp" : mimes === GEN_IMAGE_MIMES ? "png, jpeg, webp or avif" : [...mimes].map((m) => m.slice("image/".length)).join(", ");
    throw new AgentHttpError(422, `source ${item.id} is not a ${kinds} image`, "source_not_image");
  }
  return { itemId: item.id, part, title: item.title, rights: item.rights, file: resolved.path, mime: resolved.mime };
}

export const sourceApproval = (sources: readonly ResolvedSource[], digests: readonly string[]) => JSON.stringify(sources.map((s, i) => [s.file, digests[i], s.rights]));
export const sourceDigests = (sources: readonly ResolvedSource[]): Promise<string[]> =>
  Promise.all(sources.map(async (s) => { const h = createHash("sha256"); for await (const chunk of createReadStream(s.file)) h.update(chunk); return h.digest("hex"); }));

/** Says before any money is asked for that a source cannot be converted on this machine. */
export function requireConverter(sources: readonly ResolvedSource[]): void {
  if (sources.some((s) => s.mime === "image/avif") && !resolveFfmpeg()) throw noConverter();
}
const noConverter = () => new AgentHttpError(503, "An AVIF source has to be converted before it can be sent, and that needs ffmpeg, which is not installed on this machine. Nothing was spent.", "internal");

async function sendable(source: ResolvedSource, dir: string): Promise<ResolvedSource> {
  if (source.mime !== "image/avif") return source;
  try { return { ...source, ...(await convertStill(source.file, dir)) }; } catch (e) {
    if (e instanceof DecoderUnavailableError) throw noConverter();
    if (e instanceof BadMediaError) throw new AgentHttpError(422, `source ${source.itemId} is an AVIF that could not be converted. Nothing was spent.`, "source_not_image");
    throw e;
  }
}

/** Copies the sources aside. The digests are of the files as saved, which is what was approved; only then is an AVIF converted. */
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
    const digests = await sourceDigests(copied), ready: ResolvedSource[] = [];
    for (const [i, source] of copied.entries()) ready.push(await sendable(source, join(dir, String(i))));
    return { sources: ready, digests, cleanup };
  } catch (error) { await cleanup(); throw error; }
}
