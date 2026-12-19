import { readFileSync } from "node:fs";
import { dataHome, MediaPathError, resolveAuthorizedStoreMedia, resolveMediaPath, type Store } from "@stash/data";
import { captionFontFile } from "@stash/maker";
import type { OverlayFont } from "@stash/maker/clip";
import { mediaUrl, type ClipSource, type MediaRef, type StashItem } from "@stash/schema";

const VIDEO_MIMES = new Set(["video/mp4", "video/webm", "video/quicktime"]);
const IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);
const PART_RE = /^assets\[(\d+)\]$/;
const FONT_FORMAT: Record<string, OverlayFont["format"]> = { woff2: "woff2", woff: "woff", ttf: "truetype", otf: "opentype" };

interface ClipMedia { ref: MediaRef; kind: "image" | "video"; poster: MediaRef | null; durationS: number | null; width: number | null; height: number | null }
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const ref = (v: unknown) => (v && typeof v === "object" && "root" in v ? (v as MediaRef) : null);

function clipMediaFor(item: StashItem, part: string | null): ClipMedia | string {
  if (part) {
    const m = PART_RE.exec(part);
    if (!m) return `part ${part} cannot go in a clip`;
    const a = item.assets[Number(m[1])];
    if (!a) return `part ${part} not found`;
    if (a.kind !== "image" && a.kind !== "video") return `part ${part} is a ${a.kind}, not an image or video`;
    return { ref: a.media, kind: a.kind, poster: a.poster, durationS: a.durationS, width: a.width, height: a.height };
  }
  const p = item.payload as Record<string, unknown>;
  if (item.kind === "video" || (item.kind === "motion" && ref(p.media)))
    return { ref: ref(p.media)!, kind: "video", poster: ref(p.poster), durationS: num(p.durationS), width: num(p.width), height: num(p.height) };
  if (item.kind === "image") return { ref: ref(p.media)!, kind: "image", poster: null, durationS: null, width: num(p.width), height: num(p.height) };
  if (item.kind === "gif") return "GIFs cannot go in a clip yet; use a video or image";
  if (item.cover) return { ref: item.cover.media, kind: "image", poster: null, durationS: null, width: item.cover.width, height: item.cover.height };
  return `a ${item.kind} item has no image or video`;
}

export interface ResolvedClipSource { source: ClipSource; file: string }

export function resolveClipSource(itemId: string, part: string | null, lookup: (id: string) => StashItem | null, store: Store): ResolvedClipSource | string {
  const item = lookup(itemId);
  if (!item) return "item not found";
  const media = clipMediaFor(item, part);
  if (typeof media === "string") return media;
  if (media.ref.root === "remote") return "remote media cannot go in a clip; save the file to the library first";
  let resolved: { path: string; mime: string };
  try { resolved = media.ref.root === "library" ? resolveMediaPath(dataHome(), media.ref.path) : resolveAuthorizedStoreMedia(store, media.ref.path); }
  catch (e) { return e instanceof MediaPathError && e.status === 415 ? "file type not supported" : "file not found"; }
  if (!(media.kind === "video" ? VIDEO_MIMES : IMAGE_MIMES).has(resolved.mime))
    return media.kind === "video" ? "only mp4, webm or mov video can go in a clip" : "only png, jpeg or webp images can go in a clip";
  const poster = media.kind === "image" ? media.ref : media.poster && media.poster.root !== "remote" ? media.poster : null;
  return {
    file: resolved.path,
    source: { itemId: item.id, part, title: item.title, kind: media.kind, url: mediaUrl(media.ref), poster: poster ? mediaUrl(poster) : null, durationS: media.durationS, width: media.width, height: media.height, commercialUse: item.rights.commercialUse },
  };
}

export function loadOverlayFont(itemId: string, lookup: (id: string) => StashItem | null, store: Store): OverlayFont | null {
  const item = lookup(itemId);
  if (!item || item.kind !== "font-family") return null;
  const pick = captionFontFile(item.payload.files);
  if (!pick || pick.media.root === "remote") return null;
  try {
    const r = pick.media.root === "library" ? resolveMediaPath(dataHome(), pick.media.path) : resolveAuthorizedStoreMedia(store, pick.media.path);
    if (!r.mime.startsWith("font/") || r.size > 8 * 1024 * 1024) return null;
    const format = FONT_FORMAT[pick.format];
    return format ? { bytes: readFileSync(r.path), format } : null;
  } catch { return null; }
}
