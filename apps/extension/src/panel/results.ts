import type { Candidate } from "../scan";

export interface StashResult { index: number; url: string; error?: string; needsAccess?: string; }

export function blockedRows(items: readonly Candidate[], out: readonly StashResult[]): { origin: string; items: Candidate[] }[] {
  const rows: { origin: string; items: Candidate[] }[] = [];
  for (const o of out) {
    const c = o.error && o.needsAccess ? items[o.index] : undefined;
    if (!c || c.url !== o.url) continue;
    const row = rows.find((b) => b.origin === o.needsAccess);
    if (row) row.items.push(c);
    else rows.push({ origin: o.needsAccess!, items: [c] });
  }
  return rows;
}

export function retryRows(prev: readonly { origin: string; items: Candidate[] }[], origin: string, items: readonly Candidate[], out: readonly StashResult[]) {
  const rows = prev.filter((r) => r.origin !== origin).map((r) => ({ origin: r.origin, items: [...r.items] }));
  for (const b of blockedRows(items, out)) {
    const row = rows.find((r) => r.origin === b.origin);
    if (row) row.items.push(...b.items.filter((c) => !row.items.includes(c)));
    else rows.push(b);
  }
  return rows;
}
