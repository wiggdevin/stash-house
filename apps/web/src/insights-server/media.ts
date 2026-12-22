import { statSync } from "node:fs";
import { dataHome, deleteInsight, enqueueInsight, hasItemInsightsSchema, readInsightRow, resolveMediaPath, workspaceMediaPath, type Store } from "@stash/data";
import { INSIGHT_VERSION } from "./env";
import type { MediaRef, StashItem } from "@stash/schema";

/**
 * The picture insights analyse for an item, and a key that changes when that picture changes (path, size, mtime).
 * Remote media is never fetched: it yields a key so the row can say "unsupported".
 */
export type InsightSource = { kind: "local"; file: string; mediaKey: string } | { kind: "remote"; mediaKey: string } | { kind: "missing"; mediaKey: string };

export function insightRef(item: StashItem): MediaRef | null {
  const p = item.payload as Record<string, unknown>;
  const ref = (v: unknown) => (v && typeof v === "object" && "root" in v ? (v as MediaRef) : null);
  if (item.kind === "image") return ref(p.media) ?? item.cover?.media ?? null;
  return ref(p.poster) ?? item.cover?.media ?? (["video", "gif", "motion"].includes(item.kind) ? ref(p.media) : null);
}

/** `workspaceId` null for library items. */
export function insightSource(item: StashItem, workspaceId: string | null): InsightSource | null {
  const ref = insightRef(item);
  if (!ref) return null;
  if (ref.root === "remote") return { kind: "remote", mediaKey: `remote:${ref.url}` };
  if (ref.root === "store" && !workspaceId) return null;
  try {
    const file = ref.root === "library" ? resolveMediaPath(dataHome(), ref.path).path : resolveMediaPath(workspaceMediaPath({ workspaceId: workspaceId! }), ref.path).path;
    const st = statSync(file);
    return { kind: "local", file, mediaKey: `${ref.root}:${ref.path}:${st.size}:${Math.floor(st.mtimeMs)}` };
  } catch {
    return { kind: "missing", mediaKey: `${ref.root}:${ref.path}:missing` };
  }
}

/**
 * After an owner edit: when the item already has an insight row and its picture changed, reset the row now, so a
 * listing never shows the old picture's caption, tags or colours until the next discovery pass; when it has no
 * picture any more (a recipe's last one removed), remove the row. Items with no row are left to discovery (no row is
 * made while the worker may be off).
 */
export function requeueIfMediaChanged(store: Store, item: StashItem): boolean {
  return store.withInsights((db) => {
    if (!hasItemInsightsSchema(db)) return false;
    const row = readInsightRow(db, store.scope.workspaceId, item.id);
    if (!row) return false;
    const src = insightSource(item, store.scope.workspaceId);
    if (!src) return deleteInsight(db, store.scope.workspaceId, item.id);
    return src.mediaKey !== row.mediaKey && enqueueInsight(db, store.scope.workspaceId, item.id, src.mediaKey, INSIGHT_VERSION);
  });
}
