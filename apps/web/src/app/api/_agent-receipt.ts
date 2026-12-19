import { AGENT_RUN_HEADER } from "@/agent-server/errors";
import { liveRun, recordRunChange } from "@/agent-server/state";
import { requestStoreScope } from "@/lib/api-kit";

export function agentRunIdOf(req: Request): string | null {
  const raw = req.headers.get(AGENT_RUN_HEADER)?.trim();
  return raw && raw.length <= 120 ? raw : null;
}

/**
 * Adds a change to the receipt of the live run named by the request's run header. A request can only add to a run of
 * its own workspace and user, so one actor's run header never puts changes into another actor's receipt. Returns
 * whether the change was kept (false: no live run, another actor's run, or the run's change limit).
 */
export function recordAgentChange(req: Request, change: Record<string, unknown>, label?: string): boolean {
  const runId = agentRunIdOf(req);
  const run = runId ? liveRun(runId) : undefined;
  if (!runId || !run) return false;
  let scope: { workspaceId: string; userId: string };
  try { scope = requestStoreScope(req); } catch { return false; }
  if (run.storeScope.workspaceId !== scope.workspaceId || run.storeScope.userId !== scope.userId) return false;
  const before = run.changes?.length ?? 0;
  recordRunChange(runId, change, label);
  return (run.changes?.length ?? 0) > before;
}
