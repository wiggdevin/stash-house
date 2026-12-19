import { RECENT_SEARCHES_MAX, RecentSearchSchema } from "@stash/schema";
import type { z } from "zod";
import type { Store } from "./store";

type RecentSearch = z.infer<typeof RecentSearchSchema>;
const normalize = (q: string) => q.replace(/\s+/g, " ").trim().slice(0, 200);

export function listRecentSearches(store: Store): RecentSearch[] {
  return (store.prepare("SELECT q, at FROM recent_searches WHERE workspace_id = :workspace AND user_id = :actor ORDER BY at DESC, rowid DESC LIMIT ?").all(RECENT_SEARCHES_MAX) as RecentSearch[])
    .map((r) => ({ q: r.q, at: r.at }));
}

function deleteSearch(store: Store, text: string): void {
  const key = text.toLowerCase();
  const rows = store.prepare("SELECT rowid AS id, q FROM recent_searches WHERE workspace_id = :workspace AND user_id = :actor").all() as { id: number; q: string }[];
  const del = store.prepare("DELETE FROM recent_searches WHERE workspace_id = :workspace AND user_id = :actor AND rowid = ?");
  for (const r of rows) if (r.q.toLowerCase() === key) del.run(r.id);
}

export function addRecentSearch(store: Store, q: string, at: Date = new Date()): RecentSearch[] {
  const text = normalize(q);
  if (!text) return listRecentSearches(store);
  store.transaction(() => {
    deleteSearch(store, text);
    store.prepare("INSERT INTO recent_searches (workspace_id, user_id, q, at) VALUES (:workspace, :actor, ?, ?)").run(text, at.toISOString());
    store.prepare("DELETE FROM recent_searches WHERE workspace_id = :workspace AND user_id = :actor AND rowid NOT IN (SELECT rowid FROM recent_searches WHERE workspace_id = :workspace AND user_id = :actor ORDER BY at DESC, rowid DESC LIMIT ?)")
      .run(RECENT_SEARCHES_MAX);
  });
  return listRecentSearches(store);
}

export function clearRecentSearches(store: Store, q?: string): void {
  if (q === undefined) store.prepare("DELETE FROM recent_searches WHERE workspace_id = :workspace AND user_id = :actor").run();
  else store.transaction(() => deleteSearch(store, normalize(q)));
}
