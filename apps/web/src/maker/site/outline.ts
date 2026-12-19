"use client";
import { useQuery } from "@tanstack/react-query";
import { STASH_ID_PATTERN } from "@stash/schema";

export interface SiteSelection { stashId: string; tag: string; text: string | null; editable: boolean; href: string | null; alt: string | null; }
const NO_TEXT = /^(img|video|source|br|hr|picture)$/, LISTED = /^(h[1-6]|p|a|li|span|button|figcaption|blockquote|strong|em|b|i|small|img)$/;
const TAG_LABEL: Record<string, string> = { h1: "Heading 1", h2: "Heading 2", h3: "Heading 3", h4: "Heading 4", h5: "Heading 5", h6: "Heading 6", p: "Paragraph", a: "Link", li: "List item", img: "Image", button: "Button", figcaption: "Caption", blockquote: "Quote" };
export const tagLabel = (tag: string) => TAG_LABEL[tag] ?? `<${tag}>`;

export function outlineOf(html: string): SiteSelection[] {
  const doc = new DOMParser().parseFromString(html, "text/html"), out: SiteSelection[] = [];
  for (const el of doc.querySelectorAll("[data-stash-id]")) {
    const stashId = el.getAttribute("data-stash-id") ?? "", tag = el.tagName.toLowerCase();
    if (!STASH_ID_PATTERN.test(stashId) || !LISTED.test(tag)) continue;
    const leaf = el.children.length === 0, full = el.textContent ?? "", text = leaf ? full.slice(0, 5000) : null;
    if ((tag !== "img" && (!leaf || !text?.trim())) || (tag === "img" && el.classList.contains("sc-stage__poster"))) continue;
    out.push({ stashId, tag, text, editable: leaf && !NO_TEXT.test(tag) && full.length <= 5000, href: tag === "a" ? el.getAttribute("href") : null, alt: tag === "img" ? el.getAttribute("alt") : null });
  }
  return out.slice(0, 400);
}

export const usePageOutline = (url: string | null) => useQuery({
  queryKey: ["site-outline", url], enabled: url !== null, staleTime: Infinity,
  queryFn: async () => { const res = await fetch(url!); if (!res.ok) throw new Error(`HTTP ${res.status}`); return outlineOf(await res.text()); },
});
