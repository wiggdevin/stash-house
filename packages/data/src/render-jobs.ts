import { RenderJobSchema, type RenderJob } from "@stash/schema";
import type { Store } from "./store";
import { nowIso, uid } from "./util";

interface Row { id: string; make_id: string; status: string; progress: number; error: string | null; created_at: string; updated_at: string }
const toJob = (r: Row): RenderJob => RenderJobSchema.parse({ id: r.id, makeId: r.make_id, status: r.status, progress: r.progress, error: r.error, createdAt: r.created_at, updatedAt: r.updated_at });
const cleanError = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 500) || "render failed";
const ONE = "SELECT * FROM render_jobs WHERE workspace_id = :workspace AND requester_id = :actor";
const UPD = "WHERE workspace_id = :workspace AND requester_id = :actor AND id = ? AND status IN ('queued', 'running')";
const readOne = (store: Store, sql: string, ...args: string[]): RenderJob | null => { const r = store.prepare(sql).get(...args) as Row | undefined; return r ? toJob(r) : null; };

export function createRenderJob(store: Store, makeId: string): RenderJob {
  const at = nowIso(), id = uid("r");
  store.prepare("INSERT INTO render_jobs (workspace_id, requester_id, id, make_id, status, progress, error, created_at, updated_at) VALUES (:workspace, :actor, ?, ?, 'queued', 0, NULL, ?, ?)").run(id, makeId, at, at);
  return getRenderJob(store, id)!;
}
export const getRenderJob = (store: Store, id: string): RenderJob | null => readOne(store, `${ONE} AND id = ?`, id);
export const latestRenderJob = (store: Store, makeId: string): RenderJob | null => readOne(store, `${ONE} AND make_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`, makeId);
export const activeRenderJob = (store: Store): RenderJob | null => readOne(store, `${ONE} AND status IN ('queued', 'running') ORDER BY created_at LIMIT 1`);
export function setRenderProgress(store: Store, id: string, progress: number): void {
  store.prepare(`UPDATE render_jobs SET status = 'running', progress = MAX(progress, ?), updated_at = ? ${UPD}`).run(Math.max(0, Math.min(1, Number.isFinite(progress) ? progress : 0)), nowIso(), id);
}
export function finishRenderJob(store: Store, id: string): RenderJob | null {
  store.prepare(`UPDATE render_jobs SET status = 'done', progress = 1, error = NULL, updated_at = ? ${UPD}`).run(nowIso(), id);
  return getRenderJob(store, id);
}
export function failRenderJob(store: Store, id: string, error: string): RenderJob | null {
  store.prepare(`UPDATE render_jobs SET status = 'failed', error = ?, updated_at = ? ${UPD}`).run(cleanError(error), nowIso(), id);
  return getRenderJob(store, id);
}
export const hasActiveRenderForMake = (store: Store, makeId: string): boolean =>
  Boolean(store.prepare("SELECT 1 FROM render_jobs WHERE workspace_id=:workspace AND make_id=? AND status IN ('queued','running') LIMIT 1").get(makeId));
