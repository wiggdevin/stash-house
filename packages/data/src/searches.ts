/**
 * Recent searches (`recent_searches` table), newest first, at most RECENT_SEARCHES_MAX. A repeat (any letter case)
 * moves to the top and keeps the latest spelling.
 * Owner: Maker-B.
 */
import { RECENT_SEARCHES_MAX, RecentSearchSchema } from "@stash/schema";
import type { z } from "zod";
import type { Store } from "./store";

export type RecentSearch = z.infer<typeof RecentSearchSchema>;

export function listRecentSearches(store: Store): RecentSearch[] {
  const rows = store.prepare("SELECT q, at FROM recent_searches WHERE workspace_id = :workspace AND user_id = :actor ORDER BY at DESC, rowid DESC LIMIT ?").all(RECENT_SEARCHES_MAX) as {
    q: string;
    at: string;
  }[];
  return rows.map((r) => ({ q: r.q, at: r.at }));
}

const normalize = (q: string) => q.replace(/\s+/g, " ").trim().slice(0, 200);

/** Deletes every stored spelling of `text`. Case is folded in JS: SQLite's lower() folds ASCII only. */
function deleteSearch(store: Store, text: string): void {
  const key = text.toLowerCase();
  const rows = store.prepare("SELECT rowid AS id, q FROM recent_searches WHERE workspace_id = :workspace AND user_id = :actor").all() as { id: number; q: string }[];
  const del = store.prepare("DELETE FROM recent_searches WHERE workspace_id = :workspace AND user_id = :actor AND rowid = ?");
  for (const r of rows) if (r.q.toLowerCase() === key) del.run(r.id);
}

/** Records a search and returns the list. Blank input changes nothing. */
export function addRecentSearch(store: Store, q: string, at: Date = new Date()): RecentSearch[] {
  const text = normalize(q);
  if (!text) return listRecentSearches(store);
  store.transaction(() => {
    deleteSearch(store, text);
    store.prepare("INSERT INTO recent_searches (workspace_id, user_id, q, at) VALUES (:workspace, :actor, ?, ?)").run(text, at.toISOString());
    store
      .prepare("DELETE FROM recent_searches WHERE workspace_id = :workspace AND user_id = :actor AND rowid NOT IN (SELECT rowid FROM recent_searches WHERE workspace_id = :workspace AND user_id = :actor ORDER BY at DESC, rowid DESC LIMIT ?)")
      .run(RECENT_SEARCHES_MAX);
  });
  return listRecentSearches(store);
}

/** Removes one search (any letter case), or all of them when `q` is omitted. */
export function clearRecentSearches(store: Store, q?: string): void {
  if (q === undefined) store.prepare("DELETE FROM recent_searches WHERE workspace_id = :workspace AND user_id = :actor").run();
  else store.transaction(() => deleteSearch(store, normalize(q)));
}
