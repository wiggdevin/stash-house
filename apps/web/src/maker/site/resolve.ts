import { dataHome, MediaPathError, resolveAuthorizedStoreMedia, resolveMediaPath, type Store } from "@stash/data";
import type { MediaRef as SiteMediaRef, MediaSlot, ResolvedMedia, SiteFontSource } from "@stash/maker/site";
import { FontFamilyPayloadSchema, fontFileWeight, type MediaRef, type StashItem } from "@stash/schema";

const SITE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif", "video/mp4", "video/webm", "video/quicktime"]);
const PART_RE = /^([A-Za-z]+)(?:\[(\d+)\])?$/;

function localFile(ref: MediaRef | null | undefined, store: Store) {
  if (!ref || ref.root === "remote") return null;
  try { return ref.root === "library" ? resolveMediaPath(dataHome(), ref.path) : resolveAuthorizedStoreMedia(store, ref.path); }
  catch (e) { if (e instanceof MediaPathError) return null; throw e; }
}

function siteMediaRefOf(item: StashItem, part: string | null): MediaRef | null {
  if (part) {
    const m = PART_RE.exec(part);
    if (!m) return null;
    if (m[1] === "assets" && m[2] !== undefined) { const a = item.assets[Number(m[2])]; return !a ? null : a.kind === "image" || a.kind === "video" || a.kind === "gif" ? a.media : (a.poster ?? null); }
    return m[1] === "cover" ? (item.cover?.media ?? null) : null;
  }
  const payload = item.payload as Record<string, unknown>;
  return (item.kind === "image" || item.kind === "video" || item.kind === "motion") && payload.media && typeof payload.media === "object" ? (payload.media as MediaRef) : (item.cover?.media ?? null);
}

export function resolveSiteMedia(ref: SiteMediaRef, find: (id: string) => StashItem | null, store: Store, slot: MediaSlot = "any", strictImage = false): ResolvedMedia | null {
  const item = find(ref.itemId);
  if (!item) return null;
  if (strictImage) {
    const asset = ref.part && /^assets\[(\d+)\]$/.exec(ref.part);
    if (item.kind !== "image" || (ref.part && ref.part !== "cover" && !asset) || (asset && item.assets[Number(asset[1])]?.kind !== "image")) return null;
    const file = localFile(siteMediaRefOf(item, ref.part), store);
    return file && SITE_MIMES.has(file.mime) && file.mime.startsWith("image/") ? { file: file.path, bytes: file.size } : null;
  }
  let file = localFile(siteMediaRefOf(item, ref.part), store);
  if (slot === "image" && file?.mime.startsWith("video/")) {
    const m = ref.part ? PART_RE.exec(ref.part) : null;
    file = localFile(m?.[1] === "assets" && m[2] !== undefined ? (item.assets[Number(m[2])]?.poster ?? item.cover?.media) : item.cover?.media, store);
    if (!file?.mime.startsWith("image/")) return null;
  }
  return file && SITE_MIMES.has(file.mime) ? { file: file.path, bytes: file.size } : null;
}

export function resolveSiteFonts(ids: readonly string[], find: (id: string) => StashItem | null, store: Store): { fonts: SiteFontSource[]; warnings: string[] } {
  const fonts: SiteFontSource[] = [], warnings: string[] = [];
  for (const id of ids.slice(0, 3)) {
    const item = find(id), payload = item?.kind === "font-family" ? FontFamilyPayloadSchema.safeParse(item.payload) : null;
    if (!item || !payload?.success) { warnings.push(`font ${id} is not a font family in the library`); continue; }
    const files: SiteFontSource["files"] = [];
    for (const f of payload.data.files) {
      const found = localFile(f.media, store);
      if (found?.mime.startsWith("font/")) files.push({ file: found.path, format: f.format, style: f.style, variable: f.variable, weight: fontFileWeight(f, payload.data.axes) });
    }
    fonts.push({ itemId: item.id, family: payload.data.cssFamily ?? payload.data.family, files });
  }
  return { fonts, warnings };
}
