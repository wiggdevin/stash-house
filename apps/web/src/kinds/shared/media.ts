/**
 * Media helpers for kind renderers (owner: B). Every URL comes from mediaUrl(); raw svg is never served.
 * No hooks here, so server and client code can both import it.
 */
import { mediaUrl, type MediaRef } from "@stash/schema";

function refPath(ref: MediaRef): string {
  return ref.root === "remote" ? ref.url : ref.path;
}

/** True when the ref points at an svg file (by extension, ignoring a query string). */
export function isSvg(ref: MediaRef): boolean {
  return /\.svg$/i.test(refPath(ref).split("?")[0] ?? "");
}

/**
 * URL to show for a ref. An svg returns its poster (the `.svg.png` render) or null, never the svg itself.
 */
export function displayUrl(ref: MediaRef | null | undefined, poster?: MediaRef | null): string | null {
  if (!ref) return poster ? displayUrl(poster) : null;
  if (isSvg(ref)) return poster && !isSvg(poster) ? mediaUrl(poster) : null;
  return mediaUrl(ref);
}

/** Only http(s) links from data become hrefs. Anything else (javascript:, data:, file:) returns null. */
export function safeHref(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
}

/** Host name without "www." for a URL from data, or null. */
export function domainOf(url: string | null | undefined): string | null {
  const href = safeHref(url);
  if (!href) return null;
  return new URL(href).hostname.replace(/^www\./, "");
}

/** Aspect ratio (w/h) or a 4:5 fallback, as the grid uses. */
export function ratioOf(width: number | null | undefined, height: number | null | undefined, fallback = 4 / 5): number {
  return width && height ? width / height : fallback;
}

/** "1:05" from seconds. */
export function formatTime(s: number | null | undefined): string {
  if (s == null || !Number.isFinite(s)) return "–";
  const total = Math.max(0, Math.round(s));
  const m = Math.floor(total / 60);
  const sec = total % 60;
  return `${m}:${sec.toString().padStart(2, "0")}`;
}
