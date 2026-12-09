/**
 * Clip sources (Maker-E): an item id (+ part) to the local video or image file a segment plays, and the fonts text
 * overlays use. Only library media (read-only data home) and store media resolve, through resolveMediaPath (no
 * traversal, no symlink escape, known types only). Remote refs are refused: nothing is fetched for a clip.
 */
import { readFileSync } from "node:fs";
import { dataHome, MediaPathError, resolveMediaPath, resolveAuthorizedStoreMedia, type Store } from "@stash/data";
import { mediaUrl, type ClipSource, type MediaRef, type StashItem } from "@stash/schema";
import type { OverlayFont } from "@stash/maker/clip";

const VIDEO_MIMES = new Set(["video/mp4", "video/webm", "video/quicktime"]);
const IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);
const PART_RE = /^assets\[(\d+)\]$/;

interface ClipMedia {
  ref: MediaRef;
  kind: "image" | "video";
  poster: MediaRef | null;
  durationS: number | null;
  width: number | null;
  height: number | null;
}

type P = Record<string, unknown>;
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const ref = (v: unknown) => (v && typeof v === "object" && "root" in v ? (v as MediaRef) : null);

/** The playable media of an item or one of its assets. Null with a reason when it has none. */
export function clipMediaFor(item: StashItem, part: string | null): ClipMedia | string {
  if (part) {
    const m = PART_RE.exec(part);
    if (!m) return `part ${part} cannot go in a clip`;
    const a = item.assets[Number(m[1])];
    if (!a) return `part ${part} not found`;
    if (a.kind !== "image" && a.kind !== "video") return `part ${part} is a ${a.kind}, not an image or video`;
    return { ref: a.media, kind: a.kind, poster: a.poster, durationS: a.durationS, width: a.width, height: a.height };
  }
  const p = item.payload as P;
  if (item.kind === "video" || (item.kind === "motion" && ref(p.media))) {
    return { ref: ref(p.media)!, kind: "video", poster: ref(p.poster), durationS: num(p.durationS), width: num(p.width), height: num(p.height) };
  }
  if (item.kind === "image") return { ref: ref(p.media)!, kind: "image", poster: null, durationS: null, width: num(p.width), height: num(p.height) };
  if (item.kind === "gif") return "GIFs cannot go in a clip yet; use a video or image";
  if (item.cover) return { ref: item.cover.media, kind: "image", poster: null, durationS: null, width: item.cover.width, height: item.cover.height };
  return `a ${item.kind} item has no image or video`;
}

export interface ResolvedClipSource {
  source: ClipSource;
  /** Absolute real path of the file. */
  file: string;
}

/** Resolve one segment source; a string is the reason it cannot be used. */
export function resolveClipSource(itemId: string, part: string | null, lookup: (id: string) => StashItem | null,store:Store): ResolvedClipSource | string {
  const item = lookup(itemId);
  if (!item) return "item not found";
  const media = clipMediaFor(item, part);
  if (typeof media === "string") return media;
  if (media.ref.root === "remote") return "remote media cannot go in a clip; save the file to the library first";
  let resolved: { path: string; mime: string };
  try {
    resolved = media.ref.root === "library" ? resolveMediaPath(dataHome(),media.ref.path) : resolveAuthorizedStoreMedia(store,media.ref.path);
  } catch (e) {
    return e instanceof MediaPathError && e.status === 415 ? "file type not supported" : "file not found";
  }
  const ok = media.kind === "video" ? VIDEO_MIMES.has(resolved.mime) : IMAGE_MIMES.has(resolved.mime);
  if (!ok) return media.kind === "video" ? "only mp4, webm or mov video can go in a clip" : "only png, jpeg or webp images can go in a clip";
  const poster = media.kind === "image" ? media.ref : media.poster && media.poster.root !== "remote" ? media.poster : null;
  return {
    file: resolved.path,
    source: {
      itemId: item.id,
      part,
      title: item.title,
      kind: media.kind,
      url: mediaUrl(media.ref),
      poster: poster ? mediaUrl(poster) : null,
      durationS: media.durationS,
      width: media.width,
      height: media.height,
      commercialUse: item.rights.commercialUse,
    },
  };
}

const FONT_FORMAT: Record<string, OverlayFont["format"]> = { woff2: "woff2", woff: "woff", ttf: "truetype", otf: "opentype" };
const FONT_MAX_BYTES = 8 * 1024 * 1024;

/** The regular (non-italic first) file of a font-family item, read from local media. Null when it has none. */
export function loadOverlayFont(itemId: string, lookup: (id: string) => StashItem | null,store:Store): OverlayFont | null {
  const item = lookup(itemId);
  if (!item || item.kind !== "font-family") return null;
  const files = (item.payload as { files?: { media: MediaRef; style: string; format: string }[] }).files ?? [];
  const pick = files.find((f) => f.style === "normal" && f.media.root !== "remote") ?? files.find((f) => f.media.root !== "remote");
  if (!pick || pick.media.root === "remote") return null;
  try {
    const r = pick.media.root === "library" ? resolveMediaPath(dataHome(),pick.media.path) : resolveAuthorizedStoreMedia(store,pick.media.path);
    if (!r.mime.startsWith("font/") || r.size > FONT_MAX_BYTES) return null;
    const format = FONT_FORMAT[pick.format];
    return format ? { bytes: readFileSync(r.path), format } : null;
  } catch {
    return null;
  }
}
