import { readFileSync } from "node:fs";
import { dataHome, getStore, latestRenderJob, MakeStore, MediaPathError, resolveAuthorizedStoreMedia, resolveMediaPath, type Store } from "@stash/data";
import { captionFontFile } from "@stash/maker";
import type { OverlayFont } from "@stash/maker/clip";
import { clipSourceKey, ClipTimelineSchema, MakeIdSchema, mediaUrl, type ClipSource, type ClipStateResponse, type ClipTimeline, type Make, type MediaRef, type StashItem, type StoreScope } from "@stash/schema";
import { AgentHttpError } from "@/agent-server/errors";
import { findItem } from "@/library/server/catalog";

const VIDEO_MIMES = new Set(["video/mp4", "video/webm", "video/quicktime"]), IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);
const FONT_FORMAT: Record<string, OverlayFont["format"]> = { woff2: "woff2", woff: "woff", ttf: "truetype", otf: "opentype" };
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const asRef = (v: unknown) => (v && typeof v === "object" && "root" in v ? (v as MediaRef) : null);
const resolveRef = (r: Exclude<MediaRef, { root: "remote" }>, store: Store) => (r.root === "library" ? resolveMediaPath(dataHome(), r.path) : resolveAuthorizedStoreMedia(store, r.path));
interface ResolvedClipSource { source: ClipSource; file: string }

function resolveClipSource(itemId: string, part: string | null, store: Store): ResolvedClipSource | string {
  const item = findItem(itemId, store);
  if (!item) return "item not found";
  let media: { ref: MediaRef; kind: "image" | "video"; poster: MediaRef | null; durationS: number | null; width: number | null; height: number | null };
  if (part) {
    const m = /^assets\[(\d+)\]$/.exec(part), a = m ? item.assets[Number(m[1])] : undefined;
    if (!m) return `part ${part} cannot go in a clip`;
    if (!a) return `part ${part} not found`;
    if (a.kind !== "image" && a.kind !== "video") return `part ${part} is a ${a.kind}, not an image or video`;
    media = { ref: a.media, kind: a.kind, poster: a.poster, durationS: a.durationS, width: a.width, height: a.height };
  } else {
    const p = item.payload as Record<string, unknown>;
    if (item.kind === "video" || (item.kind === "motion" && asRef(p.media))) media = { ref: asRef(p.media)!, kind: "video", poster: asRef(p.poster), durationS: num(p.durationS), width: num(p.width), height: num(p.height) };
    else if (item.kind === "image") media = { ref: asRef(p.media)!, kind: "image", poster: null, durationS: null, width: num(p.width), height: num(p.height) };
    else if (item.kind === "gif") return "GIFs cannot go in a clip yet; use a video or image";
    else if (item.cover) media = { ref: item.cover.media, kind: "image", poster: null, durationS: null, width: item.cover.width, height: item.cover.height };
    else return `a ${item.kind} item has no image or video`;
  }
  if (media.ref.root === "remote") return "remote media cannot go in a clip; save the file to the library first";
  let resolved: { path: string; mime: string };
  try { resolved = resolveRef(media.ref, store); } catch (e) { return e instanceof MediaPathError && e.status === 415 ? "file type not supported" : "file not found"; }
  if (!(media.kind === "video" ? VIDEO_MIMES : IMAGE_MIMES).has(resolved.mime))
    return media.kind === "video" ? "only mp4, webm or mov video can go in a clip" : "only png, jpeg or webp images can go in a clip";
  const poster = media.kind === "image" ? media.ref : media.poster && media.poster.root !== "remote" ? media.poster : null;
  return { file: resolved.path, source: { itemId: item.id, part, title: item.title, kind: media.kind, url: mediaUrl(media.ref), poster: poster ? mediaUrl(poster) : null, durationS: media.durationS, width: media.width, height: media.height, commercialUse: item.rights.commercialUse } };
}

export function loadOverlayFont(itemId: string, store: Store): OverlayFont | null {
  const item = findItem(itemId, store), pick = item?.kind === "font-family" ? captionFontFile(item.payload.files) : undefined;
  if (!pick || pick.media.root === "remote") return null;
  try {
    const r = resolveRef(pick.media, store), format = FONT_FORMAT[pick.format];
    return r.mime.startsWith("font/") && r.size <= 8 * 1024 * 1024 && format ? { bytes: readFileSync(r.path), format } : null;
  } catch { return null; }
}

export const makeStore = (storeScope: StoreScope) => new MakeStore(getStore(storeScope));
export function loadMakeOf(storeScope: StoreScope, makeId: string, kind: Make["makeType"], label: string): Make {
  const make = MakeIdSchema.safeParse(makeId).success ? makeStore(storeScope).get(makeId) : null;
  if (!make) throw new AgentHttpError(404, "make not found");
  if (make.makeType !== kind) throw new AgentHttpError(422, `this make is a ${make.makeType}, not a ${label}`);
  return make;
}
export const loadClipMake = (storeScope: StoreScope, makeId: string): Make => loadMakeOf(storeScope, makeId, "clip", "clip");
export const timelineOf = (make: Make): ClipTimeline | null => { const p = make.spec?.timeline === undefined ? null : ClipTimelineSchema.safeParse(make.spec.timeline); return p?.success ? p.data : null; };
export const newestMp4 = (make: Make): ClipStateResponse["output"] => { const out = [...make.outputs].reverse().find((o) => o.kind === "mp4"); return out ? { ...out, url: mediaUrl(out.media) } : null; };

export function resolveSources(storeScope: StoreScope, t: ClipTimeline | null) {
  const out: { sources: ClipStateResponse["sources"]; problems: ClipStateResponse["problems"]; files: (ResolvedClipSource | undefined)[] } = { sources: {}, problems: [], files: [] };
  const seen = new Map<string, ResolvedClipSource | string>(), store = getStore(storeScope);
  for (const s of t?.segments ?? []) {
    const part = s.part ?? null, key = clipSourceKey(s);
    if (!seen.has(key)) seen.set(key, resolveClipSource(s.itemId, part, store));
    const r = seen.get(key)!;
    if (typeof r === "string") {
      if (!out.problems.some((p) => p.itemId === s.itemId && p.part === part)) out.problems.push({ itemId: s.itemId, part, reason: r });
      out.files.push(undefined);
    } else { out.sources[key] = r.source; out.files.push(r); }
  }
  return out;
}

export function clipState(storeScope: StoreScope, make: Make): ClipStateResponse {
  const timeline = timelineOf(make), { sources, problems } = resolveSources(storeScope, timeline);
  return { make: { id: make.id, title: make.title, rev: make.rev, canvasId: make.canvasId, frameId: make.frameId, makeType: make.makeType }, timeline, sources, problems, job: latestRenderJob(getStore(storeScope), make.id), output: newestMp4(make) };
}
