import type { DatabaseSync } from "node:sqlite";
import { getLibrary, LIBRARY_INSIGHT_SCOPE, readFieldMarks, readInsightRevision, readInsightRow, readInsightStamps, readItemJson, type InsightRow, type Store } from "@stash/data";
import type { AutomaticField, ItemInsight, ItemSummary, StashItem } from "@stash/schema";
import { machineTitleOf } from "@/insights-server/titles";
import { canonical, registerProjection } from "./filters";

/**
 * The read boundary for automatic understanding. Stored items are never changed: a listing gets a projection of each
 * summary with blank fields filled from its insight (and a machine-made title replaced), plus an `insight` marker
 * saying which fields were filled. Lexical search keeps reading the canonical summary (filters.ts `canonical`).
 *
 * Cache: per database, per scope. Every write to item_insights or item_field_marks bumps one revision row (triggers),
 * so a read costs one indexed SELECT when nothing changed. On a change the scope is diffed by (updated_at, status):
 * only changed rows are re-read, deleted ones dropped, and field marks re-read (a small table).
 */

export interface Projection {
  readonly row: InsightRow;
  /** The title the machine made for this item (from immutable provenance), or null when its source never makes one. */
  readonly machineTitle: string | null;
  /** Fields the owner explicitly cleared: never refilled. */
  readonly marks: ReadonlySet<string>;
}
interface Entry { row: InsightRow; machineTitle: string | null; stamp: string }
interface ScopeIndex { rev: number; gen: number; rows: Map<string, Entry>; marks: Map<string, Set<string>> }
interface DbIndex { scopes: Map<string, ScopeIndex> }

const caches = new WeakMap<DatabaseSync, DbIndex>();
const NO_MARKS: ReadonlySet<string> = new Set();

function machineTitleFor(db: DatabaseSync, scope: string, itemId: string): string | null {
  try {
    if (scope === LIBRARY_INSIGHT_SCOPE) { const item = getLibrary().item(itemId); return item ? machineTitleOf(item.provenance) : null; }
    const json = readItemJson(db, scope, itemId);
    if (json === null) return null;
    const provenance = (JSON.parse(json) as { provenance?: StashItem["provenance"] }).provenance;
    return provenance ? machineTitleOf(provenance) : null;
  } catch { return null; }
}

function refresh(db: DatabaseSync, scope: string, rev: number, ix: ScopeIndex): void {
  const seen = new Set<string>();
  let changed = false;
  for (const { itemId: id, stamp } of readInsightStamps(db, scope)) {
    seen.add(id);
    const had = ix.rows.get(id);
    if (had?.stamp === stamp) continue;
    const row = readInsightRow(db, scope, id);
    if (!row) continue;
    ix.rows.set(id, { row, stamp, machineTitle: had ? had.machineTitle : machineTitleFor(db, scope, id) });
    changed = true;
  }
  for (const id of ix.rows.keys()) if (!seen.has(id)) { ix.rows.delete(id); changed = true; }
  const marks = readFieldMarks(db, scope);
  if (!sameMarks(marks, ix.marks)) { ix.marks = marks; changed = true; }
  if (changed) ix.gen++;
  ix.rev = rev;
}
const sameMarks = (a: Map<string, Set<string>>, b: Map<string, Set<string>>) =>
  a.size === b.size && [...a].every(([k, v]) => { const w = b.get(k); return !!w && w.size === v.size && [...v].every((x) => w.has(x)); });

function scopeIndex(db: DatabaseSync, scope: string): ScopeIndex | null {
  const rev = readInsightRevision(db);
  if (rev < 0) return null;
  let cache = caches.get(db);
  if (!cache) caches.set(db, (cache = { scopes: new Map() }));
  let ix = cache.scopes.get(scope);
  if (!ix) cache.scopes.set(scope, (ix = { rev: -1, gen: 0, rows: new Map(), marks: new Map() }));
  if (ix.rev !== rev) refresh(db, scope, rev, ix);
  return ix;
}

const hex = (h: string) => `#${h.replace(/^#/, "").toUpperCase()}`;

/** Which fields a read fills, and with what. Pure: the same projection and stored fields give the same answer. */
export function fillFields(stored: { title: string; tags: readonly string[]; colors: readonly string[]; summary: string | null }, p: Projection) {
  const cap = p.row.caption, px = p.row.pixels, automatic: AutomaticField[] = [];
  let { title, summary } = stored, tags = [...stored.tags], colors = [...stored.colors];
  if (cap?.title && p.machineTitle !== null && stored.title === p.machineTitle && !p.marks.has("title")) { title = cap.title; automatic.push("title"); }
  if (cap && cap.tags.length > 0 && stored.tags.length === 0 && !p.marks.has("tags")) { tags = [...cap.tags]; automatic.push("tags"); }
  if (px && px.palette.length > 0 && stored.colors.length === 0 && !p.marks.has("colors")) { colors = px.palette.map((c) => hex(c.hex)); automatic.push("colors"); }
  if (cap?.caption && !stored.summary && !p.marks.has("summary")) { summary = cap.caption; automatic.push("summary"); }
  return { title, tags, colors, summary, automatic, suggestedTitle: cap?.title ?? null };
}

export interface InsightView {
  /** The insight known for a summary (canonical or projected), or null. */
  of(s: ItemSummary): Projection | null;
  /** The read projection of one summary: the same object when no insight is known. */
  enrich(s: ItemSummary): ItemSummary;
  enrichAll(rows: readonly ItemSummary[]): ItemSummary[];
  /** Changes whenever the shared library's insights change (caches of library-wide features key on it). */
  readonly libraryStamp: string;
  /** Changes whenever this workspace's insights or marks change. */
  readonly ownStamp: string;
}

const projected = new WeakMap<ItemSummary, { key: string; out: ItemSummary }>();

/** A view for one request. Cheap: one revision read per scope, then map lookups. */
export function insightView(store: Store): InsightView {
  return store.withInsights((db) => {
    const own = scopeIndex(db, store.scope.workspaceId), lib = scopeIndex(db, LIBRARY_INSIGHT_SCOPE);
    // By origin only: a library item reads the shared library scope, anything else (own items, crops) this
    // workspace's. A workspace row never answers for a library item, so nothing workspace-specific reaches the
    // library pool that every workspace shares.
    const find = (id: string, origin: string | undefined): { ix: ScopeIndex; e: Entry; tag: string } | null => {
      const ix = origin === "library" ? lib : own, e = ix?.rows.get(id);
      return e ? { ix: ix!, e, tag: origin === "library" ? "l" : "w" } : null;
    };
    const of = (s: ItemSummary): Projection | null => {
      const f = find(s.id, s.origin);
      return f ? { row: f.e.row, machineTitle: f.e.machineTitle, marks: f.ix.marks.get(s.id) ?? NO_MARKS } : null;
    };
    const enrich = (given: ItemSummary): ItemSummary => {
      const s = canonical(given), f = find(s.id, s.origin);
      if (!f) return s;
      const key = `${f.tag}:${f.ix.gen}`, hit = projected.get(s);
      if (hit?.key === key) return hit.out;
      const p: Projection = { row: f.e.row, machineTitle: f.e.machineTitle, marks: f.ix.marks.get(s.id) ?? NO_MARKS };
      const v = fillFields(s, p);
      const out: ItemSummary = { ...s, title: v.title, tags: v.tags, colors: v.colors, summary: v.summary, insight: { status: p.row.status, automatic: v.automatic, suggestedTitle: v.suggestedTitle } };
      registerProjection(out, s);
      projected.set(s, { key, out });
      return out;
    };
    return { of, enrich, enrichAll: (rows) => rows.map(enrich), libraryStamp: lib ? String(lib.gen) : "none", ownStamp: own ? String(own.gen) : "none" };
  });
}

/** Every insight row in this workspace and the shared library, for ranking over the whole catalogue. */
export function insightRows(store: Store): { own: ReadonlyMap<string, InsightRow>; library: ReadonlyMap<string, InsightRow> } {
  return store.withInsights((db) => {
    const pick = (ix: ScopeIndex | null) => new Map([...(ix?.rows ?? new Map<string, Entry>())].map(([id, e]) => [id, e.row]));
    return { own: pick(scopeIndex(db, store.scope.workspaceId)), library: pick(scopeIndex(db, LIBRARY_INSIGHT_SCOPE)) };
  });
}

/** Detail for GET /api/items/[id]: display values beside the untouched canonical item. null when nothing is known. */
export function itemInsight(item: StashItem, store: Store, view = insightView(store)): ItemInsight | null {
  const p = view.of({ id: item.id, origin: item.provenance.origin } as ItemSummary);
  if (!p) return null;
  const v = fillFields(item, p), payload = item.payload as { width?: unknown; height?: unknown };
  const px = p.row.pixels, sized = typeof payload.width === "number" && typeof payload.height === "number";
  const automatic = [...v.automatic];
  if (px && !sized) automatic.push("dimensions");
  return {
    status: p.row.status, automatic, suggestedTitle: v.suggestedTitle,
    title: v.title, tags: v.tags, colors: v.colors, summary: v.summary,
    width: sized ? (payload.width as number) : (px?.width ?? null), height: sized ? (payload.height as number) : (px?.height ?? null),
    caption: p.row.caption?.caption ?? null,
  };
}
