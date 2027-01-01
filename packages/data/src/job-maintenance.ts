import { GenJobSchema } from "@stash/schema";
import { runInTransaction, type IdentityStore } from "./store";
import { nowIso } from "./util";

const readJob = (json: string) => { try { const p = GenJobSchema.safeParse(JSON.parse(json)); return p.success ? p.data : null; } catch { return null; } };

function hasSavedGenerationItem(store: IdentityStore, workspaceId: string, itemId: string, jobId: string): boolean {
  const row = store.db.prepare("SELECT json FROM items WHERE workspace_id=? AND id=?").get(workspaceId, itemId) as { json?: string } | undefined;
  if (!row?.json) return false;
  try { return (JSON.parse(String(row.json)) as { provenance?: { generation?: { jobId?: unknown } } } | null)?.provenance?.generation?.jobId === jobId; }
  catch { return false; }
}

export function recoverOutstandingGeneration(store: IdentityStore, activeIds: ReadonlySet<string> = new Set(), followAccepted = false) {
  return runInTransaction(store.db, () => {
    const rows = store.db.prepare("SELECT workspace_id,requester_id,id,status,json FROM generation_jobs WHERE status IN ('initiated','in_progress')").all(), recovered = [], now = nowIso();
    let unreadable = 0;
    for (const row of rows) {
      if (activeIds.has(String(row.id))) continue;
      const job = readJob(String(row.json));
      if (!job) { unreadable++; continue; }
      const workspaceId = String(row.workspace_id);
      if (followAccepted && (job.providerJobId || hasSavedGenerationItem(store, workspaceId, job.itemId, job.id))) {
        recovered.push({ workspaceId, userId: String(row.requester_id), job });
        continue;
      }
      const failed = GenJobSchema.parse({ ...job, status: "failure", outcome: "unknown", errorCode: "internal", updatedAt: now });
      if (row.status === "initiated" && !job.providerJobId) store.db.prepare("DELETE FROM generation_spend WHERE workspace_id=? AND requester_id=? AND job_id=?").run(row.workspace_id!, row.requester_id!, row.id!);
      store.db.prepare("UPDATE generation_jobs SET status='failure',json=?,updated_at=? WHERE workspace_id=? AND requester_id=? AND id=?").run(JSON.stringify(failed), now, row.workspace_id!, row.requester_id!, row.id!);
      recovered.push({ workspaceId, userId: String(row.requester_id), job: failed });
    }
    if (unreadable > 0) console.warn(`generation recovery skipped ${unreadable} unreadable open job row(s)`);
    return recovered;
  });
}
export const recoverOutstandingRenders = (store: IdentityStore): number =>
  runInTransaction(store.db, () => Number(store.db.prepare("UPDATE render_jobs SET status='failed',error='the server restarted during the render',updated_at=? WHERE status IN ('queued','running')").run(nowIso()).changes));
const RECOVERED = Symbol.for("stash.data.jobs-recovered");
export function recoverJobsBeforeServing(store: IdentityStore): void {
  const seen = ((globalThis as typeof globalThis & { [RECOVERED]?: WeakSet<IdentityStore> })[RECOVERED] ??= new WeakSet());
  if (seen.has(store)) return;
  runInTransaction(store.db, () => { recoverOutstandingGeneration(store); recoverOutstandingRenders(store); });
  seen.add(store);
}
