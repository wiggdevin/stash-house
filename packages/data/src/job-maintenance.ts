/** Restart-only maintenance, independent of the initiating request's workspace or active membership. */
import { GenJobSchema } from "@stash/schema";
import { runInTransaction, type IdentityStore } from "./store";

function readJob(json: string) {
  try {
    const parsed = GenJobSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function recoverOutstandingGeneration(store: IdentityStore, activeIds: ReadonlySet<string> = new Set(), followAccepted = false) {
  return runInTransaction(store.db, () => {
    const rows = store.db.prepare("SELECT workspace_id,requester_id,id,status,json FROM generation_jobs WHERE status IN ('initiated','in_progress')").all();
    const recovered = [];
    const now = new Date().toISOString();
    let unreadable = 0;
    for (const row of rows) {
      if (activeIds.has(String(row.id))) continue;
      const job = readJob(String(row.json));
      // An unreadable legacy row is skipped, as listOpenJobs does, so it cannot block every other job.
      // It keeps its open status and any spend reservation; only the count is logged, never the row.
      if (!job) { unreadable++; continue; }
      if (followAccepted && job.providerJobId) {
        recovered.push({workspaceId:String(row.workspace_id),userId:String(row.requester_id),job});
        continue;
      }
      const failed = GenJobSchema.parse({...job,status:"failure",outcome:"unknown",errorCode:"internal",updatedAt:now});
      if (row.status === "initiated" && !job.providerJobId) {
        store.db.prepare("DELETE FROM generation_spend WHERE workspace_id=? AND requester_id=? AND job_id=?")
          .run(row.workspace_id!,row.requester_id!,row.id!);
      }
      store.db.prepare("UPDATE generation_jobs SET status='failure',json=?,updated_at=? WHERE workspace_id=? AND requester_id=? AND id=?")
        .run(JSON.stringify(failed),now,row.workspace_id!,row.requester_id!,row.id!);
      recovered.push({workspaceId:String(row.workspace_id),userId:String(row.requester_id),job:failed});
    }
    if (unreadable > 0) console.warn(`generation recovery skipped ${unreadable} unreadable open job row(s)`);
    return recovered;
  });
}
export function recoverOutstandingRenders(store: IdentityStore): number {
  return runInTransaction(store.db, () => Number(store.db.prepare(
    "UPDATE render_jobs SET status='failed',error='the server restarted during the render',updated_at=? WHERE status IN ('queued','running')",
  ).run(new Date().toISOString()).changes));
}

const RECOVERED = Symbol.for("stash.data.jobs-recovered");
type Globals = typeof globalThis & {[RECOVERED]?: WeakSet<IdentityStore>};
/** Before the first scoped Google request is served, recover both repositories once per DB handle. */
export function recoverJobsBeforeServing(store: IdentityStore): void {
  const global = globalThis as Globals;
  const seen = global[RECOVERED] ??= new WeakSet();
  if (seen.has(store)) return;
  runInTransaction(store.db, () => {
    recoverOutstandingGeneration(store);
    recoverOutstandingRenders(store);
  });
  seen.add(store);
}
