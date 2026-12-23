import { mediaUrl, type MediaRef } from "@stash/schema";

export const isSvg = (ref: MediaRef) => /\.svg$/i.test((ref.root === "remote" ? ref.url : ref.path).split("?")[0] ?? "");

export function displayUrl(ref: MediaRef | null | undefined, poster?: MediaRef | null): string | null {
  if (!ref) return poster ? displayUrl(poster) : null;
  return isSvg(ref) ? (poster && !isSvg(poster) ? mediaUrl(poster) : null) : mediaUrl(ref);
}

export function safeHref(url: string | null | undefined): string | null {
  if (!url) return null;
  try { const u = new URL(url); return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null; }
  catch { return null; }
}
