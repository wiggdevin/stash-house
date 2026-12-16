/**
 * Stash results back to panel rows (review W8). The worker numbers each result with the index of the item it was
 * submitted as, so two rows with one URL (an image and a video, say) never swap results. No DOM here (node --test).
 */
import type { Candidate } from "../scan";

export interface StashResult {
  index: number;
  url: string;
  error?: string;
  needsAccess?: string;
}

/** The rows Chrome would not let the Saver read, grouped by the site to allow. */
export function blockedRows(items: readonly Candidate[], out: readonly StashResult[]): { origin: string; items: Candidate[] }[] {
  const rows: { origin: string; items: Candidate[] }[] = [];
  for (const o of out) {
    if (!o.error || !o.needsAccess) continue;
    const c = items[o.index];
    if (!c || c.url !== o.url) continue;
    const row = rows.find((b) => b.origin === o.needsAccess);
    if (row) row.items.push(c);
    else rows.push({ origin: o.needsAccess, items: [c] });
  }
  return rows;
}

/**
 * The rows after the retry of one site's row (`origin`, after "Always allow"): the other sites' rows stay as they
 * were, and the retried items' own row is rebuilt from the retry's results.
 */
export function retryRows(
  prev: readonly { origin: string; items: Candidate[] }[],
  origin: string,
  items: readonly Candidate[],
  out: readonly StashResult[],
): { origin: string; items: Candidate[] }[] {
  const rows = prev.filter((r) => r.origin !== origin).map((r) => ({ origin: r.origin, items: [...r.items] }));
  for (const b of blockedRows(items, out)) {
    const row = rows.find((r) => r.origin === b.origin);
    if (row) row.items.push(...b.items.filter((c) => !row.items.includes(c)));
    else rows.push(b);
  }
  return rows;
}
