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

const IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);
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

export function resolveSource(storeScope: StoreScope, src: GenSource): ResolvedSource {
  const part = src.part ?? null;
  const item = findItem(src.itemId, scopedStore(storeScope));
  if (!item) throw new AgentHttpError(404, `source ${src.itemId} not found`, "source_not_found");
  return resolveItemImage(item, part,scopedStore(storeScope));
}

/** The local image file behind an item (or part). view_items and generation share it, so one rule decides both. */
export function resolveItemImage(item: StashItem, part: string | null,store:Store): ResolvedSource {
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
  if (!IMAGE_MIMES.has(resolved.mime)) throw new AgentHttpError(422, `source ${src.itemId} is not a png, jpeg or webp image`, "source_not_image");
  return { itemId: item.id, part, title: item.title, rights: item.rights, file: resolved.path, mime: resolved.mime };
}
