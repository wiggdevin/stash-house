import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { StoreScope } from "@stash/schema";
import { getStore as scopedStore } from "@stash/data";
/**
 * Remix sources (owner: Agent-A): an item id (+ optional part) to a local image file the provider may read. Only
 * library media (the read-only data home) and store media resolve, through resolveMediaPath (no traversal, no
 * symlink escape). Remote refs are refused: nothing is fetched on a source's behalf.
 */
import { dataHome, MediaPathError, resolveMediaPath, resolveAuthorizedStoreMedia, type Store } from "@stash/data";
import type { GenSource, MediaRef, Rights, StashItem } from "@stash/schema";
import { findItem } from "@/library/server/catalog";
import { AgentHttpError } from "./errors";

const IMAGE_MIMES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/webp"]);
/** view_items only: sips turns these (including GIF first frame) into a JPEG on the server, so nothing in another format leaves it. */
export const VIEW_IMAGE_MIMES: ReadonlySet<string> = new Set([...IMAGE_MIMES, "image/avif", "image/gif"]);
export const VIDEO_MIMES: ReadonlySet<string> = new Set(["image/gif", "video/mp4", "video/webm", "video/quicktime"]);
const PART_RE = /^([A-Za-z]+)(?:\[(\d+)\])?$/;

export interface ResolvedSource {
  itemId: string;
  part: string | null;
  title: string;
  rights: Rights;
  file: string;
  mime: string;
}

/** The image ref for an item or one of its parts: assets[n] (poster for video), else the image payload or cover. */
function refFor(item: StashItem, part: string | null): MediaRef | null {
  if (part) {
    const m = PART_RE.exec(part);
    if (!m) return null;
    if (m[1] === "assets" && m[2] !== undefined) {
      const a = item.assets[Number(m[2])];
      if (!a) return null;
      return a.kind === "image" ? a.media : (a.poster ?? null);
    }
    if (m[1] === "cover") return item.cover?.media ?? null;
    return null;
  }
  const payload = item.payload as Record<string, unknown>;
  if (item.kind === "image" && payload.media && typeof payload.media === "object") return payload.media as MediaRef;
  return item.cover?.media ?? null;
}

/** The local video or GIF behind an item or asset. Only view_items samples motion. */
export function resolveVideoMedia(
  item: StashItem,
  part: string | null,
  store: Store,
): { kind: "local"; file: string; mime: string } | { kind: "remote" } | null {
  let ref: MediaRef | null = null;
  if (part) {
    const m = PART_RE.exec(part);
    if (m?.[1] === "assets" && m[2] !== undefined) {
      const a = item.assets[Number(m[2])];
      if (a && ["video", "gif", "image"].includes(a.kind)) ref = a.media;
    }
  } else if (["video", "motion", "gif", "image"].includes(item.kind)) {
    const payload = item.payload as { media?: MediaRef | null };
    ref = payload.media ?? null;
  }
  if (!ref) return null;
  if (ref.root === "remote") return (part ? item.assets[Number(PART_RE.exec(part)?.[2])]?.kind : item.kind) === "image" ? null : { kind: "remote" };
  try {
    const resolved = ref.root === "library" ? resolveMediaPath(dataHome(), ref.path) : resolveAuthorizedStoreMedia(store, ref.path);
    if (!VIDEO_MIMES.has(resolved.mime)) return null;
    return { kind: "local", file: resolved.path, mime: resolved.mime };
  } catch {
    return null;
  }
}

export function resolveSource(storeScope: StoreScope, src: GenSource): ResolvedSource {
  const part = src.part ?? null;
  const item = findItem(src.itemId, scopedStore(storeScope));
  if (!item) throw new AgentHttpError(404, `source ${src.itemId} not found`, "source_not_found");
  return resolveItemImage(item, part, scopedStore(storeScope));
}

/** The local image file behind an item (or part). view_items and generation share it, so one rule decides both. */
export function resolveItemImage(item: StashItem, part: string | null, store: Store, mimes: ReadonlySet<string> = IMAGE_MIMES): ResolvedSource {
  const src = { itemId: item.id };
  const ref = refFor(item, part);
  if (!ref) throw new AgentHttpError(422, `source ${src.itemId}${part ? ` part ${part}` : ""} has no image`, "source_not_image");
  if (ref.root === "remote") throw new AgentHttpError(422, `source ${src.itemId} is remote media; only library or store files can be sent`, "source_not_image");
  let resolved: { path: string; mime: string };
  try {
    resolved = ref.root === "library" ? resolveMediaPath(dataHome(),ref.path) : resolveAuthorizedStoreMedia(store,ref.path);
  } catch (e) {
    if (e instanceof MediaPathError && e.status === 415) throw new AgentHttpError(422, `source ${src.itemId} is not an image`, "source_not_image");
    throw new AgentHttpError(404, `source ${src.itemId} file not found`, "source_not_found");
  }
  if (!mimes.has(resolved.mime)) {
    const kinds = mimes === IMAGE_MIMES ? "png, jpeg or webp" : [...mimes].map((m) => m.slice("image/".length)).join(", ");
    throw new AgentHttpError(422, `source ${src.itemId} is not a ${kinds} image`, "source_not_image");
  }
  return { itemId: item.id, part, title: item.title, rights: item.rights, file: resolved.path, mime: resolved.mime };
}

async function digestFile(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

/** A quote binds each source's resolved file, bytes and rights in request order. */
export function sourceApproval(sources: readonly ResolvedSource[], digests: readonly string[]): string {
  return JSON.stringify(sources.map((s, i) => [s.file, digests[i], s.rights]));
}

export async function sourceDigests(sources: readonly ResolvedSource[]): Promise<string[]> {
  return Promise.all(sources.map((s) => digestFile(s.file)));
}

/** The provider sees the verified bytes even if the source item is edited while submission waits for the canvas. */
export async function snapshotSources(sources: readonly ResolvedSource[]) {
  const dir = await mkdtemp(join(tmpdir(), "stash-gen-sources-"));
  const cleanup = () => rm(dir, { recursive: true, force: true }).catch(() => {
    console.warn("[generate] could not remove source snapshot");
  });
  try {
    const copied: ResolvedSource[] = [];
    for (const [i, source] of sources.entries()) {
      const folder = join(dir, String(i));
      await mkdir(folder);
      const file = join(folder, basename(source.file));
      await copyFile(source.file, file);
      copied.push({ ...source, file });
    }
    return { sources: copied, digests: await sourceDigests(copied), cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
