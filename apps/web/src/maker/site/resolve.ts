/**
 * Library media and fonts for a site build (Maker-D). Only local files resolve (library data home or store media),
 * through resolveMediaPath: no traversal, no symlink escape, no remote fetch. Text from items is data.
 */
import { dataHome, MediaPathError, resolveMediaPath, resolveAuthorizedStoreMedia, type Store } from "@stash/data";
import type { MediaRef as SiteMediaRef, MediaSlot, ResolvedMedia, SiteFontSource } from "@stash/maker/site";
import { FontFamilyPayloadSchema, type MediaRef, type StashItem } from "@stash/schema";

const SITE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif", "video/mp4", "video/webm"]);
const PART_RE = /^([A-Za-z]+)(?:\[(\d+)\])?$/;

function localFile(ref: MediaRef | null | undefined,store:Store): { path: string; mime: string; size: number } | null {
  if (!ref || ref.root === "remote") return null;
  try {
    return ref.root === "library" ? resolveMediaPath(dataHome(),ref.path) : resolveAuthorizedStoreMedia(store,ref.path);
  } catch (e) {
    if (e instanceof MediaPathError) return null;
    throw e;
  }
}

/** The media ref behind an item or one of its parts: assets[n], cover, else the payload media or the cover. */
export function siteMediaRefOf(item: StashItem, part: string | null): MediaRef | null {
  if (part) {
    const m = PART_RE.exec(part);
    if (!m) return null;
    if (m[1] === "assets" && m[2] !== undefined) {
      const a = item.assets[Number(m[2])];
      if (!a) return null;
      return a.kind === "image" || a.kind === "video" || a.kind === "gif" ? a.media : (a.poster ?? null);
    }
    if (m[1] === "cover") return item.cover?.media ?? null;
    return null;
  }
  const payload = item.payload as Record<string, unknown>;
  if ((item.kind === "image" || item.kind === "video") && payload.media && typeof payload.media === "object") return payload.media as MediaRef;
  return item.cover?.media ?? null;
}

/**
 * The local file for a `stash:` ref. In an image slot (img src, video poster) a video answers its poster: the asset's
 * poster for assets[n], else the item cover; with no image to show, null.
 */
export function resolveSiteMedia(ref: SiteMediaRef, find: (id: string) => StashItem | null,store:Store, slot: MediaSlot = "any", strictImage = false): ResolvedMedia | null {
  const item = find(ref.itemId);
  if (!item) return null;
  if (strictImage) {
    if (item.kind !== "image") return null;
    const asset = ref.part && /^assets\[(\d+)\]$/.exec(ref.part);
    if (ref.part && ref.part !== "cover" && !asset) return null;
    if (asset && item.assets[Number(asset[1])]?.kind !== "image") return null;
    const file = localFile(siteMediaRefOf(item,ref.part),store);
    return file && SITE_MIMES.has(file.mime) && file.mime.startsWith("image/") ? {file:file.path,bytes:file.size} : null;
  }
  let file = localFile(siteMediaRefOf(item, ref.part),store);
  if (slot === "image" && file?.mime.startsWith("video/")) {
    const m = ref.part ? PART_RE.exec(ref.part) : null;
    const poster = m?.[1] === "assets" && m[2] !== undefined ? (item.assets[Number(m[2])]?.poster ?? item.cover?.media) : item.cover?.media;
    file = localFile(poster,store);
    if (!file?.mime.startsWith("image/")) return null;
  }
  if (!file || !SITE_MIMES.has(file.mime)) return null;
  return { file: file.path, bytes: file.size };
}

/** Font families with their local files, in the order given (unknown or non-font items are skipped with a warning). */
export function resolveSiteFonts(ids: readonly string[], find: (id: string) => StashItem | null,store:Store): { fonts: SiteFontSource[]; warnings: string[] } {
  const fonts: SiteFontSource[] = [];
  const warnings: string[] = [];
  for (const id of ids.slice(0, 3)) {
    const item = find(id);
    const payload = item?.kind === "font-family" ? FontFamilyPayloadSchema.safeParse(item.payload) : null;
    if (!item || !payload?.success) {
      warnings.push(`font ${id} is not a font family in the library`);
      continue;
    }
    const files: SiteFontSource["files"] = [];
    for (const f of payload.data.files) {
      const found = localFile(f.media,store);
      if (found?.mime.startsWith("font/")) files.push({ file: found.path, format: f.format, style: f.style, variable: f.variable });
    }
    fonts.push({ itemId: item.id, family: payload.data.cssFamily ?? payload.data.family, files });
  }
  return { fonts, warnings };
}
