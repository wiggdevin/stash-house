import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { dataHome, getStore as scopedStore, MediaPathError, resolveAuthorizedStoreMedia, resolveMediaPath, type Store } from "@stash/data";
import type { GenSource, MediaRef, Rights, StashItem, StoreScope } from "@stash/schema";
import { findItem } from "@/library/server/catalog";
import { AgentHttpError } from "./errors";

const IMAGE_MIMES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/webp"]);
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

function refFor(item: StashItem, part: string | null): MediaRef | null {
  if (part) {
    const m = PART_RE.exec(part);
    if (!m) return null;
    if (m[1] === "assets" && m[2] !== undefined) {
      const a = item.assets[Number(m[2])];
      return !a ? null : a.kind === "image" ? a.media : (a.poster ?? null);
    }
    return m[1] === "cover" ? (item.cover?.media ?? null) : null;
  }
  const payload = item.payload as Record<string, unknown>;
  return item.kind === "image" && payload.media && typeof payload.media === "object" ? (payload.media as MediaRef) : (item.cover?.media ?? null);
}

export function resolveVideoMedia(item: StashItem, part: string | null, store: Store): { kind: "local"; file: string; mime: string } | { kind: "remote" } | null {
  let ref: MediaRef | null = null;
  if (part) {
    const m = PART_RE.exec(part);
    if (m?.[1] === "assets" && m[2] !== undefined) {
      const a = item.assets[Number(m[2])];
      if (a && ["video", "gif", "image"].includes(a.kind)) ref = a.media;
    }
  } else if (["video", "motion", "gif", "image"].includes(item.kind)) {
    ref = (item.payload as { media?: MediaRef | null }).media ?? null;
  }
  if (!ref) return null;
  if (ref.root === "remote") return (part ? item.assets[Number(PART_RE.exec(part)?.[2])]?.kind : item.kind) === "image" ? null : { kind: "remote" };
  try {
    const resolved = ref.root === "library" ? resolveMediaPath(dataHome(), ref.path) : resolveAuthorizedStoreMedia(store, ref.path);
    return VIDEO_MIMES.has(resolved.mime) ? { kind: "local", file: resolved.path, mime: resolved.mime } : null;
  } catch {
    return null;
  }
}

export function resolveSource(storeScope: StoreScope, src: GenSource): ResolvedSource {
  const store = scopedStore(storeScope);
  const item = findItem(src.itemId, store);
  if (!item) throw new AgentHttpError(404, `source ${src.itemId} not found`, "source_not_found");
  return resolveItemImage(item, src.part ?? null, store);
}

export function resolveItemImage(item: StashItem, part: string | null, store: Store, mimes: ReadonlySet<string> = IMAGE_MIMES): ResolvedSource {
  const ref = refFor(item, part);
  if (!ref) throw new AgentHttpError(422, `source ${item.id}${part ? ` part ${part}` : ""} has no image`, "source_not_image");
  if (ref.root === "remote") throw new AgentHttpError(422, `source ${item.id} is remote media; only library or store files can be sent`, "source_not_image");
  let resolved: { path: string; mime: string };
  try {
    resolved = ref.root === "library" ? resolveMediaPath(dataHome(), ref.path) : resolveAuthorizedStoreMedia(store, ref.path);
  } catch (e) {
    if (e instanceof MediaPathError && e.status === 415) throw new AgentHttpError(422, `source ${item.id} is not an image`, "source_not_image");
    throw new AgentHttpError(404, `source ${item.id} file not found`, "source_not_found");
  }
  if (!mimes.has(resolved.mime)) {
    const kinds = mimes === IMAGE_MIMES ? "png, jpeg or webp" : [...mimes].map((m) => m.slice("image/".length)).join(", ");
    throw new AgentHttpError(422, `source ${item.id} is not a ${kinds} image`, "source_not_image");
  }
  return { itemId: item.id, part, title: item.title, rights: item.rights, file: resolved.path, mime: resolved.mime };
}

async function digestFile(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

export const sourceApproval = (sources: readonly ResolvedSource[], digests: readonly string[]): string =>
  JSON.stringify(sources.map((s, i) => [s.file, digests[i], s.rights]));

export const sourceDigests = (sources: readonly ResolvedSource[]): Promise<string[]> =>
  Promise.all(sources.map((s) => digestFile(s.file)));

export async function snapshotSources(sources: readonly ResolvedSource[]) {
  const dir = await mkdtemp(join(tmpdir(), "stash-gen-sources-"));
  const cleanup = () => rm(dir, { recursive: true, force: true }).catch(() => console.warn("[generate] could not remove source snapshot"));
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
