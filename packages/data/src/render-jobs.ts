/**
 * Clip render jobs (`render_jobs` table): status and progress of ffmpeg renders. Owner: Maker-E.
 * A job is queued, then running (with 0..1 progress), then done or failed. Jobs left queued or running by a process
 * that died are failed once by `failStaleRenderJobs` when the web server first serves a render route.
 */
import { RenderJobSchema, type RenderJob } from "@stash/schema";
import type { Store } from "./store";

interface Row {
  id: string;
  make_id: string;
  status: string;
  progress: number;
  error: string | null;
  created_at: string;
  updated_at: string;
}

const toJob = (r: Row): RenderJob =>
  RenderJobSchema.parse({ id: r.id, makeId: r.make_id, status: r.status, progress: r.progress, error: r.error, createdAt: r.created_at, updatedAt: r.updated_at });

const now = () => new Date().toISOString();
const newId = () => `r_${crypto.randomUUID().replaceAll("-", "")}`;
/** Error text is shown to the user: one line, bounded. */
const cleanError = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 500) || "render failed";

export function createRenderJob(store: Store, makeId: string): RenderJob {
  const at = now();
  const id = newId();
  store
    .prepare("INSERT INTO render_jobs (workspace_id, requester_id, id, make_id, status, progress, error, created_at, updated_at) VALUES (:workspace, :actor, ?, ?, 'queued', 0, NULL, ?, ?)")
    .run(id, makeId, at, at);
  return getRenderJob(store, id)!;
}

export function getRenderJob(store: Store, id: string): RenderJob | null {
  const r = store.prepare("SELECT * FROM render_jobs WHERE workspace_id = :workspace AND requester_id = :actor AND id = ?").get(id) as Row | undefined;
  return r ? toJob(r) : null;
}

/** Newest job for a make (any status), or null. */
export function latestRenderJob(store: Store, makeId: string): RenderJob | null {
  const r = store.prepare("SELECT * FROM render_jobs WHERE workspace_id = :workspace AND requester_id = :actor AND make_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(makeId) as Row | undefined;
  return r ? toJob(r) : null;
}

/** Any queued or running job on this store. */
export function activeRenderJob(store: Store): RenderJob | null {
  const r = store.prepare("SELECT * FROM render_jobs WHERE workspace_id = :workspace AND requester_id = :actor AND status IN ('queued', 'running') ORDER BY created_at LIMIT 1").get() as Row | undefined;
  return r ? toJob(r) : null;
}

/** Marks the job running with a progress fraction. Progress never goes backwards; finished jobs are left alone. */
export function setRenderProgress(store: Store, id: string, progress: number): void {
  const p = Math.max(0, Math.min(1, Number.isFinite(progress) ? progress : 0));
  store
    .prepare("UPDATE render_jobs SET status = 'running', progress = MAX(progress, ?), updated_at = ? WHERE workspace_id = :workspace AND requester_id = :actor AND id = ? AND status IN ('queued', 'running')")
    .run(p, now(), id);
}

export function finishRenderJob(store: Store, id: string): RenderJob | null {
  store.prepare("UPDATE render_jobs SET status = 'done', progress = 1, error = NULL, updated_at = ? WHERE workspace_id = :workspace AND requester_id = :actor AND id = ? AND status IN ('queued', 'running')").run(now(), id);
  return getRenderJob(store, id);
}

export function failRenderJob(store: Store, id: string, error: string): RenderJob | null {
  store.prepare("UPDATE render_jobs SET status = 'failed', error = ?, updated_at = ? WHERE workspace_id = :workspace AND requester_id = :actor AND id = ? AND status IN ('queued', 'running')").run(cleanError(error), now(), id);
  return getRenderJob(store, id);
}

/** Fails every queued or running job (their process is gone). Returns how many changed. */
export function failStaleRenderJobs(store: Store, reason = "the server restarted during the render"): number {
  return Number(
    store.prepare("UPDATE render_jobs SET status = 'failed', error = ?, updated_at = ? WHERE workspace_id = :workspace AND requester_id = :actor AND status IN ('queued', 'running')").run(cleanError(reason), now()).changes,
  );
}


/** Shared activity bit, not another requester's private render details. */
export function hasActiveRenderForMake(store: Store, makeId: string): boolean {
  return Boolean(store.prepare("SELECT 1 FROM render_jobs WHERE workspace_id=:workspace AND make_id=? AND status IN ('queued','running') LIMIT 1").get(makeId));
}
