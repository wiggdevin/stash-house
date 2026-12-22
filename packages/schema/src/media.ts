import { appPath } from "./app-path";
import type { StoreScope } from "./auth";
import type { MediaRef } from "./primitives";

export const encodeMediaPath = (path: string): string =>
  path.split("/").filter((s) => s.length > 0).map(encodeURIComponent).join("/");

export function mediaUrl(ref: MediaRef, scope?: Pick<StoreScope, "workspaceId">, mode?: "open" | "google"): string {
  if (ref.root === "remote") return ref.url;
  const path = `/media/${ref.root}/${encodeMediaPath(ref.path)}`;
  return mode !== undefined
    ? mode === "google" && scope && /^[A-Za-z0-9_-]{1,128}$/.test(scope.workspaceId) ? `/w/${scope.workspaceId}${path}` : path
    : appPath(path, scope && process.env.STASH_AUTH_MODE === "google" ? scope : undefined);
}

export const joinLibraryPath = (folder: string, file: string): string =>
  `${folder.replace(/\/+$/, "")}/${file.replace(/^\.?\/+/, "")}`;

/**
 * Preview widths a `/media/...` URL may ask for with `?w=`. A fixed list, so the server's derived cache stays bounded
 * (one file per picture and width) and nobody can make it convert at an arbitrary size. 160 covers Inbox rows and small
 * strips at 2x; 1920 a very wide tile (about 950 CSS px) at 2x.
 */
export const MEDIA_PREVIEW_WIDTHS = [160, 320, 640, 960, 1280, 1920] as const;
export type MediaPreviewWidth = (typeof MEDIA_PREVIEW_WIDTHS)[number];
export const isMediaPreviewWidth = (n: number): n is MediaPreviewWidth => (MEDIA_PREVIEW_WIDTHS as readonly number[]).includes(n);
/**
 * The preview output's version (format, quality, sizing). Write-once upload previews carry it (`&v=`), and only then
 * may a browser keep them for good, so a change of output is seen at once. Bump it when the output changes.
 */
export const MEDIA_PREVIEW_FORMAT = 1;

/** Extensions the server may turn into a preview. GIF, SVG, video and anything else always come as the original. */
const PREVIEWABLE = /\.(?:jpe?g|png|webp|avif)$/i, GIF = /\.gif$/i;
const LOCAL_MEDIA = /^(?:\/w\/[A-Za-z0-9_-]{1,128})?\/media\/(?:library|store)\/[^?#]+$/;
/** A stored upload: written once under a random name, so its preview never changes. */
const UPLOAD_MEDIA = /^(?:\/w\/[A-Za-z0-9_-]{1,128})?\/media\/store\/uploads\/u_[0-9a-f]{32}\.[a-z0-9]+$/;

/**
 * True for an app media URL (`/media/...`, optionally under `/w/<workspace>`) whose file type can have a preview. With
 * `still`, a GIF can too: its preview is a still of the first frame (for a tile that plays the GIF itself later).
 */
export const previewableMediaUrl = (url: string, still = false): boolean => LOCAL_MEDIA.test(url) && (PREVIEWABLE.test(url) || (still && GIF.test(url)));

/** `?w=`, `&still=1` for a GIF's first-frame still, and for a stored upload the output version. */
const previewQuery = (url: string, width: MediaPreviewWidth, still = false): string =>
  `?w=${width}${still && GIF.test(url) ? "&still=1" : ""}${UPLOAD_MEDIA.test(url) ? `&v=${MEDIA_PREVIEW_FORMAT}` : ""}`;

/** The preview URL of a local media URL at one of the fixed widths; any other URL comes back unchanged. */
export const mediaPreviewUrl = (url: string, width: MediaPreviewWidth): string =>
  (previewableMediaUrl(url) ? url + previewQuery(url, width) : url);

/**
 * `src` and `srcSet` for a cover shown small. `intrinsicWidth` (the original's pixel width, when known) keeps the set
 * honest: the server never enlarges, so a width at or past the original is listed once, at the original's width.
 * `fallback` is the `src` for browsers that ignore `srcset`. `still` asks for a GIF's first frame (even a small GIF's:
 * the point is not playing it yet). Returns null when the URL cannot have a preview.
 */
export function mediaPreviewSet(url: string, intrinsicWidth?: number | null, fallback: MediaPreviewWidth = 640, still = false): { src: string; srcSet: string } | null {
  if (!previewableMediaUrl(url, still)) return null;
  const gifStill = still && GIF.test(url);
  const known = typeof intrinsicWidth === "number" && Number.isFinite(intrinsicWidth) && intrinsicWidth > 0 ? Math.round(intrinsicWidth) : null;
  if (known !== null && known <= MEDIA_PREVIEW_WIDTHS[0] && !gifStill) return null;
  const set: string[] = [];
  let src: string | null = null;
  for (const w of MEDIA_PREVIEW_WIDTHS) {
    const last = known !== null && w >= known;
    set.push(`${url}${previewQuery(url, w, still)} ${last ? known : w}w`);
    if (w === fallback || (last && src === null)) src ??= url + previewQuery(url, w, still);
    if (last) break;
  }
  return { src: src ?? url + previewQuery(url, fallback, still), srcSet: set.join(", ") };
}
