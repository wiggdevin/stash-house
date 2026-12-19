import type { Candidate } from "../scan";

export interface StashResult { index: number; url: string; error?: string; needsAccess?: string }
type Row = { origin: string; items: Candidate[] };

export function blockedRows(items: readonly Candidate[], out: readonly StashResult[]): Row[] {
  const byOrigin = new Map<string, Candidate[]>();
  for (const o of out) {
    const c = o.error && o.needsAccess ? items[o.index] : undefined;
    if (c && c.url === o.url) (byOrigin.get(o.needsAccess!) ?? (byOrigin.set(o.needsAccess!, []), byOrigin.get(o.needsAccess!)!)).push(c);
  }
  return [...byOrigin, ].map(([origin, items]) => ({ origin, items }));
}

export function retryRows(prev: readonly Row[], origin: string, items: readonly Candidate[], out: readonly StashResult[]): Row[] {
  const rows = prev.filter((r) => r.origin !== origin).map((r) => ({ origin: r.origin, items: [...r.items] }));
  for (const b of blockedRows(items, out)) {
    const row = rows.find((r) => r.origin === b.origin);
    if (row) row.items.push(...b.items.filter((c) => !row.items.includes(c)));
    else rows.push(b);
  }
  return rows;
}
