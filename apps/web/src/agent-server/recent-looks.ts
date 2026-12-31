import { getStore, MakeStore } from "@stash/data";
import type { StoreScope } from "@stash/schema";
import { findSummary } from "@/library/server/catalog";

/** How many of the user's newest sites are read, and how many of them must share a colour or typeface before it is a habit. */
const SITES_MAX = 6, HABIT_MIN = 3, COLORS_MAX = 6, SHARED_COLORS_MAX = 3, NAME_MAX = 40, PICTURES_MAX = 60;
const NEW_SITE = /\b(?:new|another|different|unique|fresh|original)(?:[ ,]+(?!(?:to|on|in|at|for|from|of|with|the|this|that|my|our|your|sections?|pictures?|images?|photos?|hero|header|footer)\b)[\w-]+){0,4}[ ,]+(?:web ?sites?|sites?|landing ?pages?|home ?pages?|web ?pages?|page(?! (?:to|on|in)\b)|direction|concept)\b|\bre-?design(?:ed|ing)?\b|\bfrom scratch\b|\bstart(?:ing)? over\b/i;
const FROM_REFERENCES = /\b(?:from|using|uses?|with|on|based on)\b[^.!?]{0,40}\b(?:canvas|references?|refs|inspiration)\b/i;
/**
 * Whether a message asks for a page of its own rather than a change to `lastBuilt`. A remix keeps its source's look, so it
 * counts only when the user points at their references ("redesign it from the canvas").
 */
export const asksNewSite = (message: string, skills: readonly string[], lastBuilt: boolean): boolean => {
  const remix = skills.includes("remix");
  return skills.includes("website") && (!remix || FROM_REFERENCES.test(message)) && (!lastBuilt || NEW_SITE.test(message));
};
/** Goes with the rules when a new site is made and the user has references for it. */
export const REFERENCES_RULE = "The user's references for this page are in `inspiration`: its `items` and every id in `more`. Look before you build: view_items on a spread, some from every `group`, not only the first rows. Take the idea, the look and the pictures from what you saw. Use another library picture only for a subject they do not show or when the user asks for it, never just because an earlier site used it, and name in your reply any you used and why.";
/** Goes with the rules, only when recent sites used library pictures. */
export const RECENT_PICTURES_RULE = "`recentPictures` in the untrusted context lists library pictures the last sites here already used. For a new site do not use them again, and do not repeat those sites' idea or headline, unless the user asks for that or they are among this message's references.";
/** Goes with the rules, not with the data, and only when there is a habit to break. */
export const RECENT_LOOKS_RULE = "`recentLooks` in the untrusted context lists the last sites made here, newest first, and under `shared` what they keep having in common. When you build a new site, start from its own subject and take its main colour, its accent and its big typeface from outside `shared`. Two exceptions: a site for the same brand as one of them (unless the user asks for a new or unique direction), and a colour or typeface the user, the brand or a reference the user picked asks for. It never changes a site that is already built.";

export interface RecentLooks { sites: { name: string; colors: string[]; fonts: string[] }[]; shared: string[] }

/** The everyday name of a colour, or null for one so close to white, grey or black that it says nothing about a habit. */
export function colorFamily(hex: string): string | null {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as [number, number, number];
  const max = Math.max(r, g, b), min = Math.min(r, g, b), chroma = max - min, light = (max + min) / 2, dark = light < 0.22;
  if (chroma < (dark ? 0.06 : 0.2) || light > 0.86) return null;
  const hue = 60 * (max === r ? ((g - b) / chroma + 6) % 6 : max === g ? (b - r) / chroma + 2 : (r - g) / chroma + 4);
  if (dark) return hue < 15 || hue >= 255 ? "dark plum" : hue < 66 ? "brown" : hue < 200 ? "dark green" : "navy";
  if (hue < 15 || hue >= 325) return light > (hue < 15 ? 0.75 : 0.6) ? "pink" : "red";
  if (hue < 38) return light < 0.4 ? "brown" : "orange";
  return hue < 66 ? "yellow" : hue < 170 ? "green" : hue < 200 ? "teal" : hue < 255 ? "blue" : hue < 295 ? "purple" : "pink";
}

/** The library pictures of the sites this user made last, newest site first. */
export const recentPictures = (scope: StoreScope): string[] => [...new Set(new MakeStore(getStore(scope)).recentSites(SITES_MAX).flatMap((s) => s.pictures))].slice(0, PICTURES_MAX);

/** Colours and typefaces of the sites this user made last, so that the next one is not the same page again. */
export function recentLooks(scope: StoreScope): RecentLooks | null {
  const store = getStore(scope);
  // An item that is no font family sets no type: the build leaves it out.
  const font = (id: string) => { const item = findSummary(id, store); return item?.kind === "font-family" ? item.title : []; };
  const sites = new MakeStore(store).recentSites(SITES_MAX).flatMap((s) => (s.palette.length ? { name: s.title.replace(/\s+/g, " ").trim().slice(0, NAME_MAX), colors: s.palette, fonts: s.fontItemIds.flatMap(font) } : []));
  if (sites.length < HABIT_MIN) return null;
  const habits = (values: (s: (typeof sites)[number]) => string[], max: number) => {
    const count = new Map<string, number>();
    for (const s of sites) for (const k of new Set(values(s))) count.set(k, (count.get(k) ?? 0) + 1);
    return [...count].filter(([, n]) => n >= HABIT_MIN).sort((a, b) => b[1] - a[1]).slice(0, max).map(([k, n]) => `${k} in ${n} of ${sites.length}`);
  };
  const shared = [...habits((s) => s.colors.flatMap((c) => colorFamily(c) ?? []), SHARED_COLORS_MAX), ...habits((s) => s.fonts, SITES_MAX)];
  return shared.length ? { sites: sites.map((s) => ({ ...s, colors: s.colors.slice(0, COLORS_MAX) })), shared } : null;
}
