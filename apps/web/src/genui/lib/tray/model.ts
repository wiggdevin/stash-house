/**
 * The arrival tray's data: recent extension saves, newest first, grouped by day, each with its rights mark and how it
 * was saved. Pure (no fetch, no React), so it is tested on its own.
 */
import type { MediaRef, StashItem } from "@stash/schema";

export interface TrayEntry {
  id: string;
  title: string;
  cover: MediaRef | null;
  createdAt: string | null;
  /** True until someone reviews the rights (every extension save starts unreviewed). */
  unreviewed: boolean;
  /** The page's host name, or "" (shown as text, never as a link target from here). */
  site: string;
  /** "Hover", "Full page", …: how the Saver made it. */
  how: string;
}

const HOW: Record<string, string> = {
  menu: "Right-click",
  panel: "Saver panel",
  hover: "Hover",
  "capture-visible": "Visible area",
  "capture-full": "Full page",
  "capture-region": "Region",
};

export function trayEntry(item: StashItem): TrayEntry {
  const meta: { method?: unknown; pageUrl?: unknown } = item.provenance.sourceMeta ?? {};
  let site = "";
  const page = typeof meta.pageUrl === "string" ? meta.pageUrl : item.provenance.sourceUrl;
  try {
    if (page) site = new URL(page).hostname.replace(/^www\./, "");
  } catch {
    site = "";
  }
  return {
    id: item.id,
    title: item.title,
    cover: item.cover?.media ?? null,
    createdAt: item.createdAt,
    unreviewed: item.rights.basis === "unreviewed",
    site,
    how: typeof meta.method === "string" ? (HOW[meta.method] ?? "") : "",
  };
}

const dayKey = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;

/** Newest first, in day groups labelled Today, Yesterday or the date. Entries with no time go last, under "Earlier". */
export function groupByDay(entries: readonly TrayEntry[], now = new Date(), locale?: string): { label: string; entries: TrayEntry[] }[] {
  const time = (e: TrayEntry) => (e.createdAt ? Date.parse(e.createdAt) : NaN);
  const sorted = [...entries].sort((a, b) => (Number.isNaN(time(b)) ? -1 : Number.isNaN(time(a)) ? 1 : time(b) - time(a)));
  const today = dayKey(now);
  const yesterday = dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1));
  const fmt = new Intl.DateTimeFormat(locale, { weekday: "short", month: "short", day: "numeric" });
  const groups: { label: string; entries: TrayEntry[] }[] = [];
  for (const e of sorted) {
    const t = time(e);
    const label = Number.isNaN(t) ? "Earlier" : dayKey(new Date(t)) === today ? "Today" : dayKey(new Date(t)) === yesterday ? "Yesterday" : fmt.format(new Date(t));
    const last = groups.at(-1);
    if (last?.label === label) last.entries.push(e);
    else groups.push({ label, entries: [e] });
  }
  return groups;
}
