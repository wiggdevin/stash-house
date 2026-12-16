"use client";
/**
 * The editable elements of one built page (Maker-D), read from the preview HTML with DOMParser (which runs no
 * script). This is the keyboard path to every element the click-to-select preview offers.
 */
import { useQuery } from "@tanstack/react-query";
import { STASH_ID_PATTERN } from "@stash/schema";

export interface SiteSelection {
  stashId: string;
  tag: string;
  text: string | null;
  editable: boolean;
  href: string | null;
  alt: string | null;
}

const NO_TEXT = /^(img|video|source|br|hr|picture)$/;
const LISTED = /^(h[1-6]|p|a|li|span|button|figcaption|blockquote|strong|em|b|i|small|img)$/;

export function outlineOf(html: string): SiteSelection[] {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const out: SiteSelection[] = [];
  for (const el of doc.querySelectorAll("[data-stash-id]")) {
    const stashId = el.getAttribute("data-stash-id") ?? "";
    const tag = el.tagName.toLowerCase();
    if (!STASH_ID_PATTERN.test(stashId) || !LISTED.test(tag)) continue;
    const leaf = el.children.length === 0;
    const full = el.textContent ?? "";
    const text = leaf ? full.slice(0, 5000) : null;
    if (tag !== "img" && (!leaf || !text?.trim())) continue;
    // A scroll stage's poster is the still under its video, not an element the person placed: no row for it.
    if (tag === "img" && el.classList.contains("sc-stage__poster")) continue;
    out.push({ stashId, tag, text, editable: leaf && !NO_TEXT.test(tag) && full.length <= 5000, href: tag === "a" ? el.getAttribute("href") : null, alt: tag === "img" ? el.getAttribute("alt") : null });
  }
  return out.slice(0, 400);
}

export function usePageOutline(url: string | null) {
  return useQuery({
    queryKey: ["site-outline", url],
    enabled: url !== null,
    staleTime: Infinity,
    queryFn: async () => {
      const res = await fetch(url!);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return outlineOf(await res.text());
    },
  });
}

const TAG_LABEL: Record<string, string> = { h1: "Heading 1", h2: "Heading 2", h3: "Heading 3", h4: "Heading 4", h5: "Heading 5", h6: "Heading 6", p: "Paragraph", a: "Link", li: "List item", img: "Image", button: "Button", figcaption: "Caption", blockquote: "Quote" };
export const tagLabel = (tag: string) => TAG_LABEL[tag] ?? `<${tag}>`;
